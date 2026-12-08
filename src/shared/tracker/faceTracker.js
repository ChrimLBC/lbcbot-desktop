/**
 * The face tracker (HANDOFF-vtuber step 4, VT-8): MediaPipe's Face Landmarker run on a <video> (a camera's, or a recorded face's), each new video
 * frame made into the frame an overlay's avatar follows (util/tracker/faceFrame's maths; util/avatar/trackFrame's format), as VSeeFace, VTube
 * Studio and Warudo run theirs: one face, its 52 blendshapes and its head's matrix, calibrated, filtered, sent.
 *
 * <p>MediaPipe's Tasks Vision is handed in, never imported: neither it nor its model enters the frontend's bundle. The desktop app (VT-9) ships
 * @mediapipe/tasks-vision, its wasm and the model in its own files and runs this where its camera is; tools/tracker-check.js runs it in a page of
 * its own on a recorded face.
 *
 *   const t = await makeFaceTracker({ vision, wasm, model, delegate: 'GPU', moods })   (vision: the @mediapipe/tasks-vision module; wasm: its wasm
 *                                     folder's URL; model: face_landmarker.task's URL (a string or URL), or its bytes (a Uint8Array or an
 *                                     ArrayBuffer: a page on file:// can't fetch);
 *                                     moods: faceFrame's MOOD_MODES, 'none' by default)
 *   t.read(source, nowMs)  the frame for the source's frame now (trackFrame's), or null: no new frame, or no face in it (t.face false; with arms
 *                          on, only when no arm is seen either).
 *                          source: a <video> (nowMs: performance.now() unless given), or a camera's VideoFrame (a MediaStreamTrackProcessor's:
 *                          it reads whether the page is drawn or not; nowMs: its own capture time unless given). The caller still owns the
 *                          VideoFrame: close it whatever read returns, or the camera stalls. One tracker reads one kind of source (a new
 *                          camera's frames are fine: their clock is rebased); for the other kind, make a new tracker.
 *   t.setMoods(mode)      the camera's moods from now (faceFrame's MOOD_MODES)
 *   t.landmarks           the last face's 478 points as MediaPipe gave them (x, y from 0 to 1 across the picture), or null: for a preview
 *   t.calibrate()         the face now taken as neutral, returned to save (JSON), or null with no face in view; t.setCalibration(saved) uses a saved one
 *   t.timing()            { frames, medianMs, p95Ms }: the Landmarker's time per frame, the last 300
 *   t.close()
 *
 * <p>The arms and hands (VT-10), each optional: `pose` (pose_landmarker_lite.task's or _full's URL or bytes) runs MediaPipe's Pose Landmarker on
 * the same frame, and `hands` (hand_landmarker.task's) its Hand Landmarker, two hands, matched to the pose's arms (so only with `pose`); read()'s
 * frame then carries each side seen (util/tracker/armFrame, trackFrame's version 2). `delegate` is the face's; `poseDelegate`/`handsDelegate`
 * each model's own (the face's unless given).
 *   t.pose                Pose's 33 points of the last frame (x, y 0..1, visibility), or null: for a preview; t.hands  each hand's 21, or null
 *   t.armsSeen()          { arms: { l, r }, hands: { l, r } }: which sides the last frame saw (hands: the index into t.hands, or -1)
 *   t.covered             whether a hand was over the face in the last frame (its face then steadied: faceFrame's COVER_TURN_DEG_S)
 * With arms on, a frame with no face but an arm or hand seen is still sent (VT-25a: a hand over the face mustn't stop the arms): its face the last
 * one, held, and `fl` 1, so an overlay holds its face and eases it to its idle as it would with no frame, while the arms go on.
 *   t.calibrate()         also takes the arms' rest (its `arms`), each arm's only while it hangs (VT-25e: armFrame's REST_HANG_DEG); t.timing()
 *                         also { pose, hands, total }, each model's time
 *   t.armsNotHanging()    { l, r }: the arms the last Calibrate, or the saved one given, had not hanging (each rests hanging instead): for a hint
 */
import { makeFaceFrames, lipGapOf, makeFaceSteady, faceBoxOf, coveredBy } from './faceFrame.js';
import { makeArmFrames } from './armFrame.js';
import { packTrack } from '../avatar/trackFrame.js';

/** The Landmarker's options: one face, its blendshapes and its head's matrix, on a video's frames. */
export const landmarkerOptions = (model, delegate = 'GPU') => ({
    baseOptions: {
        ...(typeof model === 'string' || (typeof URL !== 'undefined' && model instanceof URL) ? { modelAssetPath: String(model) }
            : { modelAssetBuffer: model instanceof ArrayBuffer ? new Uint8Array(model) : model }),
        delegate,
    },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
});

/** Pose Landmarker's options: one person, no mask, on a video's frames. */
export const poseOptions = (model, delegate = 'GPU') => ({ baseOptions: landmarkerOptions(model, delegate).baseOptions, runningMode: 'VIDEO', numPoses: 1, outputSegmentationMasks: false });
/** Hand Landmarker's options: two hands, on a video's frames. */
export const handOptions = (model, delegate = 'GPU') => ({ baseOptions: landmarkerOptions(model, delegate).baseOptions, runningMode: 'VIDEO', numHands: 2 });

const RING = 300;
/** A ring of a model's times per frame: { add(ms), stats() → { frames, medianMs, p95Ms } }. */
const timesRing = () => {
    const times = new Float64Array(RING);
    let n = 0;
    return {
        add(ms) { times[n % RING] = ms; n += 1; },
        stats() {
            const k = Math.min(n, RING), list = Array.from(times.subarray(0, k)).sort((a, b) => a - b);
            const at = (q) => (k ? list[Math.min(k - 1, Math.floor(q * k))] : 0);
            return { frames: n, medianMs: Math.round(at(0.5) * 10) / 10, p95Ms: Math.round(at(0.95) * 10) / 10 };
        },
    };
};

export const makeFaceTracker = async ({ vision, wasm, model, delegate = 'GPU', filter = true, moods = 'none', pose: poseModel = null, hands: handModel = null,
    poseDelegate = delegate, handsDelegate = delegate }) => {
    const fileset = await vision.FilesetResolver.forVisionTasks(wasm);
    const landmarker = await vision.FaceLandmarker.createFromOptions(fileset, landmarkerOptions(model, delegate));
    // (One that won't start closes those made before it: a caller trying the CPU next mustn't leave a GPU context behind each time.)
    let poser = null, hander = null;
    try {
        poser = poseModel ? await vision.PoseLandmarker.createFromOptions(fileset, poseOptions(poseModel, poseDelegate)) : null;
        hander = poser && handModel ? await vision.HandLandmarker.createFromOptions(fileset, handOptions(handModel, handsDelegate)) : null;
    } catch (e) {
        for (const m of [poser, landmarker]) { try { if (m) m.close(); } catch { /* closed */ } }
        throw e;
    }
    const frames = makeFaceFrames({ filter, moods }), arms = poser ? makeArmFrames({ filter }) : null, armOut = {}, steady = makeFaceSteady();
    // (The face's box as last seen, for a hand over it: kept while the face is gone, as a hand that hides it is still where it was.)
    let box = null, covered = false;
    const boxNow = [0, 0, 0, 0];
    const shapes = {}, faceT = timesRing(), poseT = timesRing(), handT = timesRing(), allT = timesRing();
    let lastVideoTime = -1, lastAt = -1, matrix = null, face = false, closed = false, frameBase = 0, landmarks = null, poseR = null, handR = null, aspect = 1, lip = null;
    const t = {
        get face() { return face; },
        get covered() { return covered; },
        /** The last face read, as MediaPipe gave it: { shapes (name → score), matrix (16, column-major) }, or null. */
        get raw() { return matrix ? { shapes: { ...shapes }, matrix: matrix.slice(), lip } : null; },
        get landmarks() { return face ? landmarks : null; },
        get pose() { return (poseR && poseR.landmarks && poseR.landmarks[0]) || null; },
        get hands() { return handR && handR.landmarks && handR.landmarks.length ? handR.landmarks : null; },
        /** The same in metres, the camera's axes (MediaPipe's world points: what armFrame reads), or null: for checks. */
        get poseWorld() { return (poseR && poseR.worldLandmarks && poseR.worldLandmarks[0]) || null; },
        get handsWorld() { return handR && handR.worldLandmarks && handR.worldLandmarks.length ? handR.worldLandmarks : null; },
        /** Each hand's handedness as Hand Landmarker read it ([label, score], the picture's, so a camera's unmirrored frames have them swapped), or null: for checks. */
        get handedness() { const h = handR && (handR.handedness || handR.handednesses); return h && h.length ? h.map((c) => (c && c[0] ? [c[0].categoryName, c[0].score] : null)) : null; },
        armsSeen() { return arms ? arms.seen() : { arms: { l: false, r: false }, hands: { l: -1, r: -1 } }; },
        armsNotHanging() { return arms ? arms.notHanging() : { l: false, r: false }; },
        read(video, nowMs) {
            // (A VideoFrame has its own capture time, in µs, and is always whole: it's the clock too, so frames read in a burst are as far apart
            // as they were taken; a <video>, its currentTime and readyState, on the page's clock.)
            const isFrame = !!video && typeof video.timestamp === 'number' && !('readyState' in video);
            const frameTime = isFrame ? video.timestamp : video && video.currentTime;
            if (closed || !video || ('readyState' in video && video.readyState < 2) || frameTime === lastVideoTime) return null;
            lastVideoTime = frameTime;
            // (A camera's frames are timed from the computer's start: up more than 24.8 days, that's past the 2^31 ms Pose and Hand Landmarker
            // take (each frame then the same clamped time, and an error). The clock starts at the first frame instead.)
            if (isFrame && nowMs == null && lastAt < 0) frameBase = 1 - video.timestamp / 1000;
            let now = nowMs != null ? nowMs : isFrame ? video.timestamp / 1000 + frameBase : performance.now();
            if (isFrame && nowMs == null && now <= lastAt) {
                // (A camera opened again counts its time from its own start: the clock carries on a frame after the last, and the filters start
                // again, as for a face lost.)
                frameBase = lastAt + 33 - video.timestamp / 1000;
                now = lastAt + 33;
                if (face) frames.lost();
                steady.forget();
                if (arms) arms.lost();
            }
            // (Its timestamps only go forward: MediaPipe's video mode tracks from one frame to the next.)
            const at = now > lastAt ? now : lastAt + 1;
            lastAt = at;
            const t0 = performance.now();
            const r = landmarker.detectForVideo(video, at);
            const t1 = performance.now();
            faceT.add(t1 - t0);
            if (poser) {
                poseR = poser.detectForVideo(video, at);
                const t2 = performance.now();
                poseT.add(t2 - t1);
                if (hander) { handR = hander.detectForVideo(video, at); handT.add(performance.now() - t2); }
            }
            const w = isFrame ? video.displayWidth || video.codedWidth : video.videoWidth, h = isFrame ? video.displayHeight || video.codedHeight : video.videoHeight;
            aspect = w > 0 && h > 0 ? w / h : 1;
            allT.add(performance.now() - t0);
            const cats = r && r.faceBlendshapes && r.faceBlendshapes[0] && r.faceBlendshapes[0].categories;
            const m = r && r.facialTransformationMatrixes && r.facialTransformationMatrixes[0];
            landmarks = (r && r.faceLandmarks && r.faceLandmarks[0]) || null;
            if (landmarks && faceBoxOf(landmarks, boxNow)) box = boxNow;
            covered = !!poser && coveredBy(box, handR && handR.landmarks, poseR && poseR.landmarks && poseR.landmarks[0]);
            if (!cats || !m || !m.data) {
                // (No face: its filters start again where it is when it's back, caught up to from the face held (makeFaceSteady). With arms on, an
                // arm or hand still seen is sent with the face held and `fl`: the overlay holds the face, then eases it to its idle, as it would
                // with no frame at all, while the arms go on. With none seen, nothing is sent: the overlay holds, then eases everything.)
                if (face) { frames.lost(); steady.lost(); }
                face = false;
                const heldFace = arms ? steady.held(at / 1000) : null;
                if (!heldFace) { if (arms) arms.lost(); return null; }
                const out = packTrack(Object.assign(heldFace, arms.frame(poseR, handR, at / 1000, aspect, armOut), { fl: 1 }));
                return out.v === 1 ? null : out;
            }
            face = true;
            for (let i = 0; i < cats.length; i += 1) shapes[cats[i].categoryName] = cats[i].score;
            matrix = Array.from(m.data);
            // (The lips' own gap too: jawOpen reads a mouth opened by the jaw, not one opened by the lips (faceFrame's LIP_SHUT).)
            lip = lipGapOf(landmarks, aspect);
            // (A hand over the face: the face read is steadied, and caught up to once it's clear or back: makeFaceSteady.)
            const sent = steady.step(frames.frame(shapes, matrix, at / 1000, lip), at / 1000, covered);
            // (A side unseen is left out by packTrack.)
            return packTrack(arms ? Object.assign(sent, arms.frame(poseR, handR, at / 1000, aspect, armOut)) : sent);
        },
        calibrate() {
            if (!face || !matrix) return null;
            const cal = frames.calibrate(shapes, matrix, lip);
            return arms ? { ...cal, arms: arms.calibrate(poseR, aspect) } : cal;
        },
        setCalibration(saved) {
            if (arms) arms.setCalibration(saved && saved.arms);
            return frames.setCalibration(saved);
        },
        setMoods(mode) { return frames.setMoods(mode); },
        timing() {
            return { ...faceT.stats(), ...(poser ? { pose: poseT.stats(), total: allT.stats() } : {}), ...(hander ? { hands: handT.stats() } : {}) };
        },
        // (Each model its own close: one that throws leaves none of the others' graphs open.)
        close() { closed = true; for (const m of [landmarker, poser, hander]) { try { if (m) m.close(); } catch { /* closed */ } } },
    };
    return t;
};
