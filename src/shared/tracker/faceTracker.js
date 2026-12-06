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
 *   t.read(source, nowMs)  the frame for the source's frame now (trackFrame's, version 1), or null: no new frame, or no face in it (t.face false).
 *                          source: a <video> (nowMs: performance.now() unless given), or a camera's VideoFrame (a MediaStreamTrackProcessor's:
 *                          it reads whether the page is drawn or not; nowMs: its own capture time unless given). The caller still owns the
 *                          VideoFrame: close it whatever read returns, or the camera stalls. One tracker reads one kind of source (a new
 *                          camera's frames are fine: their clock is rebased); for the other kind, make a new tracker.
 *   t.setMoods(mode)      the camera's moods from now (faceFrame's MOOD_MODES)
 *   t.landmarks           the last face's 478 points as MediaPipe gave them (x, y from 0 to 1 across the picture), or null: for a preview
 *   t.calibrate()         the face now taken as neutral, returned to save (JSON), or null with no face in view; t.setCalibration(saved) uses a saved one
 *   t.timing()            { frames, medianMs, p95Ms }: the Landmarker's time per frame, the last 300
 *   t.close()
 */
import { makeFaceFrames } from './faceFrame.js';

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

const RING = 300;

export const makeFaceTracker = async ({ vision, wasm, model, delegate = 'GPU', filter = true, moods = 'none' }) => {
    const fileset = await vision.FilesetResolver.forVisionTasks(wasm);
    const landmarker = await vision.FaceLandmarker.createFromOptions(fileset, landmarkerOptions(model, delegate));
    const frames = makeFaceFrames({ filter, moods });
    const shapes = {}, times = new Float64Array(RING);
    let lastVideoTime = -1, lastAt = -1, n = 0, matrix = null, face = false, closed = false, frameBase = 0, landmarks = null;
    const t = {
        get face() { return face; },
        /** The last face read, as MediaPipe gave it: { shapes (name → score), matrix (16, column-major) }, or null. */
        get raw() { return matrix ? { shapes: { ...shapes }, matrix: matrix.slice() } : null; },
        get landmarks() { return face ? landmarks : null; },
        read(video, nowMs) {
            // (A VideoFrame has its own capture time, in µs, and is always whole: it's the clock too, so frames read in a burst are as far apart
            // as they were taken; a <video>, its currentTime and readyState, on the page's clock.)
            const isFrame = !!video && typeof video.timestamp === 'number' && !('readyState' in video);
            const frameTime = isFrame ? video.timestamp : video && video.currentTime;
            if (closed || !video || ('readyState' in video && video.readyState < 2) || frameTime === lastVideoTime) return null;
            lastVideoTime = frameTime;
            let now = nowMs != null ? nowMs : isFrame ? video.timestamp / 1000 + frameBase : performance.now();
            if (isFrame && nowMs == null && now <= lastAt) {
                // (A camera opened again counts its time from its own start: the clock carries on a frame after the last, and the filters start
                // again, as for a face lost.)
                frameBase = lastAt + 33 - video.timestamp / 1000;
                now = lastAt + 33;
                if (face) frames.lost();
            }
            // (Its timestamps only go forward: MediaPipe's video mode tracks from one frame to the next.)
            const at = now > lastAt ? now : lastAt + 1;
            lastAt = at;
            const t0 = performance.now();
            const r = landmarker.detectForVideo(video, at);
            times[n % RING] = performance.now() - t0;
            n += 1;
            const cats = r && r.faceBlendshapes && r.faceBlendshapes[0] && r.faceBlendshapes[0].categories;
            const m = r && r.facialTransformationMatrixes && r.facialTransformationMatrixes[0];
            landmarks = (r && r.faceLandmarks && r.faceLandmarks[0]) || null;
            if (!cats || !m || !m.data) {
                // (No face: nothing sent, and the filters start again where the face is when it's back. The overlay holds, then eases to its idle.)
                if (face) frames.lost();
                face = false;
                return null;
            }
            face = true;
            for (let i = 0; i < cats.length; i += 1) shapes[cats[i].categoryName] = cats[i].score;
            matrix = Array.from(m.data);
            return frames.frame(shapes, matrix, at / 1000);
        },
        calibrate() { return face && matrix ? frames.calibrate(shapes, matrix) : null; },
        setCalibration(saved) { return frames.setCalibration(saved); },
        setMoods(mode) { return frames.setMoods(mode); },
        timing() {
            const k = Math.min(n, RING), list = Array.from(times.subarray(0, k)).sort((a, b) => a - b);
            const at = (q) => (k ? list[Math.min(k - 1, Math.floor(q * k))] : 0);
            return { frames: n, medianMs: Math.round(at(0.5) * 10) / 10, p95Ms: Math.round(at(0.95) * 10) / 10 };
        },
        close() { closed = true; landmarker.close(); },
    };
    return t;
};
