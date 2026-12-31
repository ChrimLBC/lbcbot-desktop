/*
 * The VTuber page (HANDOFF-vtuber step 4 part 2, VT-9): the camera, the face tracker on it, and its controls. Main (main/vtuber.js) takes
 * each frame from here and sends it to OBS, only while an overlay whose avatar follows the face is showing there.
 *
 * <p>The tracker is the web app's own (src/shared, copied by tools/sync-tracker.sh from LBCBot-frontend's util/tracker and util/avatar):
 * MediaPipe's Face Landmarker, its wasm and its model all read from the app's files, never downloaded. It runs on the camera's frames as
 * they come (a MediaStreamTrackProcessor's VideoFrames), whether or not the page is in view: the picture is only drawn while it is.
 *
 * <p>Nothing runs until Start, and Stop lets it all go (the camera, the tracker and its memory). The camera never leaves this page:
 * only the frame's numbers go to main, and main sends them only to OBS.
 *
 * <p>The arms and hands (VT-10): "Arms" adds MediaPipe's Pose Landmarker and "Hands" its Hand Landmarker on the same frames, each read from
 * the app's files as the face's model is. Switched while it runs, a new tracker is made with them beside the one running, which carries on
 * until the new one takes over (the camera isn't stopped).
 *
 * <p>Another tracker (VT-36, vtuberOther.js) can have the face, the head or the arms. With nothing left for the webcam to do, it's let go (fitWebcam).
 */
import { initOther } from './vtuberOther.js';
import { makeFaceTracker } from '../shared/tracker/faceTracker.js';
import { initCaptureCard } from './vtuberCaptureCard.js';
import { readingOf, cameraClock, medianOf, delayOf } from './vtuberReading.js';

const api = window.lbcbot.vtuber;
const $ = (id) => document.getElementById(id);

const VISION = '../../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs';
const WASM = new URL('../../node_modules/@mediapipe/tasks-vision/wasm', location.href).href;
const MODEL = '../assets/vtuber/face_landmarker.task';
/**
 * Pose Landmarker lite: full read the same people's arms no better and costs more a frame, most on the CPU (the web app's
 * tools/tracker-arms-check.js measures both).
 */
const POSE_MODEL = '../assets/vtuber/pose_landmarker_lite.task';
const HAND_MODEL = '../assets/vtuber/hand_landmarker.task';
/** No face this long and the page says so (a blink or a hand across the face isn't a lost face). */
const LOST_MS = 500;
/** How often the page asks main how long its frames take to reach OBS (ms), while it's in view. */
const DELAY_EVERY_MS = 1000;
const MOODS = ['happy', 'angry', 'sad', 'relaxed', 'surprised'];
const FLASH_MS = 1400;
/** The face reader failing this many frames in a row (a lost GPU after a sleep) stops the page and says so, rather than "No face" forever. */
const READ_FAILS = 30;
/** A Calibrate the tracker can't take yet (Arms or Hands just switched: the one reading them still loading, or no face read yet) waits for
 *  the next face this long, from the press or from that tracker taking over. */
const CAL_WAIT_MS = 2000;
/** Calibrate counts this many seconds down on the preview before it reads your face (VT-25e: read on the press, it read you reaching for
 *  the button). */
const CAL_COUNT_S = 3;

const state = {
    ready: false, // init has read the settings and stopped main
    settings: null,
    status: null,
    platform: '',
    /** Which Start this is: a Stop, or a failed start, moves it on, and whatever the one before was still doing lets go. */
    run: 0,
    /** Which camera pick this is: an older one still opening lets go. */
    pick: 0,
    phase: 'off', // 'off' | 'starting' | 'on'
    why: '', // why it didn't start ('' none)
    blocked: false, // the system's camera switch is off
    stream: null,
    /** A camera opened by a Start still loading its tracker: a Stop meanwhile turns it off at once, not once the tracker is in. */
    opening: null,
    reader: null,
    tracker: null,
    contours: null,
    /** Pose's lines from the shoulders to the hips (no face, no legs) and a hand's, for the preview. */
    poseLines: [],
    armLines: [],
    handLines: [],
    /** How many of each the preview's last picture drew (for the checks). */
    drawn: null,
    /** Which tracker swap this is (an Arms or Hands switch while it runs): an older one still loading lets go. */
    swap: 0,
    /** The swap still loading (0 none): a Calibrate waits for the tracker it brings. */
    loading: 0,
    /** A Calibrate waiting for the next face: taken on it until then (performance.now()), 0 none. */
    calDue: 0,
    /** Calibrate's countdown: when it ends (performance.now()), 0 none; and its timer. */
    calCount: 0,
    calTimer: 0,
    delegate: '',
    lastFaceAt: -Infinity,
    face: false,
    cameras: [],
    stats: { frames: 0, faces: 0, sent: 0, lat: [], rec: [], late: [] },
    /** The camera's time of each frame on this page's clock (vtuberReading.js's cameraClock), this run's. */
    clock: cameraClock(0),
    /** "Camera to avatar: at least … ms" (null: not known), and when main was last asked for its part of it. */
    delay: null,
    delayAt: -Infinity,
    delayGone: 0,
    /** The face's blendshape names as main last had them (the record's), '' none yet this run. */
    namesSent: '',
    /** The last "Save the last 2 minutes": { ok, name, file } or null; and the frame counter's last painted number. */
    saved: null,
    savingNow: false,
    counted: -1,
};

/** The other tracker's half of the page (vtuberOther.js), once the page is wired. */
let other = null;

/* ---- Reading the app's own files (file://: no fetch) ------------------------------------------------------------------------------ */

const readBytes = (url) => new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url);
    x.responseType = 'arraybuffer';
    x.onload = () => (x.response && x.response.byteLength ? resolve(new Uint8Array(x.response)) : reject(new Error(`empty ${url}`)));
    x.onerror = () => reject(new Error(`unreadable ${url}`));
    x.send();
});

/** What the tracker reads besides the face, from the settings: the arms (Pose), and the hands with them. */
const trackOptions = () => {
    const s = state.settings || {};
    const arms = s.arms !== false && (!other || other.webcamArms()); // (another tracker's arms: the webcam's needn't be read)
    return { moods: s.smile ? 'smile' : 'none', arms, hands: arms && !!s.hands };
};
/** (What only a new tracker can change: the smile's a running one's setMoods.) */
const readsOf = (o) => `${o.arms}/${o.hands}`;

/** The tracker, on the GPU where it can run there, else the CPU (as VSeeFace and VTube Studio fall back). */
async function makeTracker({ moods, arms, hands }) {
    const vision = await import(VISION);
    const [model, pose, hand] = await Promise.all([readBytes(MODEL), arms ? readBytes(POSE_MODEL) : null, hands ? readBytes(HAND_MODEL) : null]);
    state.contours = vision.FaceLandmarker.FACE_LANDMARKS_CONTOURS || [];
    state.poseLines = ((vision.PoseLandmarker && vision.PoseLandmarker.POSE_CONNECTIONS) || []).filter((c) => c.start >= 11 && c.end >= 11 && c.start <= 24 && c.end <= 24);
    state.armLines = state.poseLines.filter((c) => c.start <= 16 || c.start >= 23).filter((c) => c.end <= 16 || c.end >= 23);
    state.handLines = (vision.HandLandmarker && vision.HandLandmarker.HAND_CONNECTIONS) || [];
    for (const delegate of ['GPU', 'CPU']) {
        try {
            const t = await makeFaceTracker({ vision, wasm: WASM, model, delegate, moods, pose, hands: hand });
            state.delegate = delegate;
            t.reads = { arms: !!pose, hands: !!hand, gpu: delegate === 'GPU' };
            return t;
        } catch (e) {
            if (delegate === 'CPU') throw e;
        }
    }
    return null;
}

/* ---- The camera ------------------------------------------------------------------------------------------------------------------- */

async function openCamera(id) {
    const video = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } };
    const ask = (v) => navigator.mediaDevices.getUserMedia({ video: v, audio: false });
    if (id) {
        try {
            return await ask({ ...video, deviceId: { exact: id } });
        } catch (e) {
            // (The saved camera is unplugged: the usual one instead.)
            if (!e || (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError')) throw e;
        }
    }
    return ask(video);
}

const stopStream = (stream) => { if (stream) stream.getTracks().forEach((t) => t.stop()); };

/** Why the camera didn't open, in words; blocked: the system's switch (a link to it is shown). */
function cameraWhy(e) {
    const name = e && e.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') return { why: "LBCBot isn't allowed to use the camera.", blocked: true };
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return { why: 'No camera found.' };
    if (name === 'NotReadableError' || name === 'AbortError') return { why: 'Another app is using the camera.' };
    return { why: "The camera didn't start." };
}

async function listCameras() {
    let list = [];
    try {
        list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    } catch { /* none to list */ }
    state.cameras = list.map((d, i) => ({ id: d.deviceId, name: d.label || `Camera ${i + 1}` }));
    paint();
}

/* ---- Start, Stop ------------------------------------------------------------------------------------------------------------------ */

/** `cameraId`: this camera for this run only (the Capture card's Front camera), the saved one kept; otherwise the saved one. */
async function start(cameraId = null) {
    const run = ++state.run;
    Object.assign(state, { phase: 'starting', why: '', blocked: false, lastFaceAt: -Infinity, face: false, namesSent: '', saved: null, counted: -1,
        clock: cameraClock(performance.now()), delay: null, delayAt: -Infinity });
    state.stats = { frames: 0, faces: 0, sent: 0, lat: [], rec: [], late: [] };
    paint();
    // Main first: on a Mac it asks the system for the camera, once.
    const r = await api.start().catch(() => null);
    if (run !== state.run) return;
    if (!r || !r.ok) {
        fail(run, r && r.blocked ? { why: "LBCBot isn't allowed to use the camera.", blocked: true } : { why: "The camera didn't start." });
        return;
    }
    if (!other.needsWebcam()) { state.phase = 'on'; paint(); }
    else if (r.noCamera) lose(run, { why: "LBCBot isn't allowed to use the camera.", blocked: r.blocked });
    else await startWebcam(run, cameraId);
}

/** The webcam and its tracker, for this run (main has started, and asked the system for the camera). */
async function startWebcam(run, cameraId) {
    let stream;
    try {
        stream = await openCamera(cameraId || (state.settings && state.settings.cameraId));
    } catch (e) {
        lose(run, cameraWhy(e));
        return;
    }
    if (run !== state.run) { stopStream(stream); return; }
    state.opening = stream;
    let tracker;
    const opts = trackOptions(), reads = readsOf(opts);
    try {
        tracker = await makeTracker(opts);
    } catch (e) {
        stopStream(stream);
        lose(run, { why: "The face reader didn't start." });
        return;
    }
    if (run !== state.run) { try { tracker.close(); } catch { /* closed */ } stopStream(stream); return; }
    state.opening = null;
    if (state.settings && state.settings.calibration) tracker.setCalibration(state.settings.calibration);
    state.tracker = tracker;
    state.phase = 'on';
    useStream(stream);
    listCameras();
    // (The smile switched while it started: this one takes it. Arms or Hands switched: the tracker with them takes over once it's loaded.)
    tracker.setMoods(trackOptions().moods);
    if (readsOf(trackOptions()) !== reads) retrack();
    if (!other.needsWebcam()) fitWebcam(); // (the other tracker given all of it meanwhile)
}

/** What's left for the webcam to do may have changed while it runs: it's let go when that's nothing, opened when it's something again. */
async function fitWebcam() {
    if (state.phase !== 'on') return;
    if (!other.needsWebcam()) {
        if (state.stream) { state.run += 1; release(); }
        Object.assign(state, { why: '', blocked: false }); // (what kept the webcam off no longer matters)
        paint();
        return;
    }
    if (state.stream) { if (state.loading || !state.tracker || readsOf(state.tracker.reads) !== readsOf(trackOptions())) retrack(); return; }
    const run = ++state.run;
    Object.assign(state, { phase: 'starting', why: '', blocked: false });
    paint();
    // (Main again: on a Mac the system is asked for the camera only now.)
    const r = await api.start().catch(() => null);
    if (run !== state.run) return;
    if (!r || !r.ok) { fail(run, { why: "LBCBot isn't allowed to use the camera.", blocked: !!(r && r.blocked) }); return; }
    if (!other.needsWebcam()) { state.phase = 'on'; paint(); return; } // (the other tracker given all of it meanwhile)
    if (r.noCamera) { lose(run, { why: "LBCBot isn't allowed to use the camera.", blocked: r.blocked }); return; }
    await startWebcam(run, null);
}

/** Read frames from this camera (the last one, if any, let go). */
function useStream(stream) {
    const old = { stream: state.stream, reader: state.reader };
    const track = stream.getVideoTracks()[0];
    // eslint-disable-next-line no-undef
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    Object.assign(state, { stream, reader });
    state.clock.again(); // (another camera, another clock)
    state.stats.late = [];
    state.delay = null;
    if (old.reader) old.reader.cancel().catch(() => {});
    stopStream(old.stream);
    paint();
    pump(state.run, reader);
}

function release() {
    if (state.reader) state.reader.cancel().catch(() => {});
    stopStream(state.stream);
    stopStream(state.opening);
    if (state.tracker) { try { state.tracker.close(); } catch { /* closed */ } }
    endCount();
    Object.assign(state, { stream: null, opening: null, reader: null, tracker: null, face: false, loading: 0, calDue: 0 });
    const pic = $('vt-pic');
    pic.getContext('2d').clearRect(0, 0, pic.width, pic.height);
}

/** The webcam can't be had, or has stopped: what another tracker moves goes on without it. Everything stops when that's nothing. */
function lose(run, { why, blocked = false }) {
    if (run !== state.run) return;
    if (!other.goesOn()) { fail(run, { why, blocked }); return; }
    state.run += 1;
    release();
    Object.assign(state, { phase: 'on', why: `${why} The other tracker goes on without it.`, blocked });
    paint();
}

function fail(run, { why, blocked = false }) {
    if (run !== state.run) return;
    state.run += 1;
    release();
    endListen(); // (a shortcut being recorded on a chip that's now hidden would take the next key pressed anywhere)
    Object.assign(state, { phase: 'off', why, blocked });
    api.stop().catch(() => {});
    paint();
}

function stop() {
    state.run += 1;
    release();
    endListen();
    Object.assign(state, { phase: 'off', why: '', blocked: false });
    paint();
    api.stop().catch(() => {});
}

/* ---- The frames ------------------------------------------------------------------------------------------------------------------- */

const onScreen = () => $('pane-vtuber').classList.contains('is-active') && document.visibilityState === 'visible';
/** Main sends only while a following source shows: nothing is handed over otherwise. */
const sending = () => !!(state.status && state.status.shown && state.status.shown.length);

async function pump(run, reader) {
    let fails = 0;
    // (Ended while it's still this run's camera: unplugged, taken away or lost. Let go of on purpose, it's another run or reader by then.)
    const ended = () => { if (run === state.run && reader === state.reader) lose(run, { why: 'The camera stopped.' }); };
    for (;;) {
        let got;
        try {
            got = await reader.read();
        } catch {
            ended();
            return;
        }
        const inHand = performance.now();
        const vf = got.value;
        if (got.done || run !== state.run || reader !== state.reader || !state.tracker) {
            if (vf) vf.close();
            if (got.done) ended();
            return;
        }
        try {
            // (Every frame, read or not: the quickest of them is what the rest go by.)
            const { ct, late } = state.clock.read(vf.timestamp / 1000, inHand);
            const f = state.tracker.read(vf);
            if (f) f.ct = ct;
            const now = performance.now();
            state.stats.frames += 1;
            // (Every frame read goes to main with its reading, sent or not: main keeps the last 2 minutes for "Save the last 2 minutes".
            // The reading on its own: whatever it meets, the frame still goes.)
            let reading = null;
            try { reading = readingOf(state.tracker, vf, inHand, now - inHand, f, readCtx()); } catch { /* the frame alone */ }
            api.frame(f, reading);
            state.stats.rec.push(performance.now() - now);
            if (state.stats.rec.length > 300) state.stats.rec.shift();
            const points = state.tracker.landmarks;
            if (points) { state.lastFaceAt = now; state.stats.faces += 1; }
            if (state.calDue && !state.loading) {
                if (now > state.calDue) state.calDue = 0;
                else if (points) calibrate().catch(() => { /* the press stays waiting till its time's up */ });
            }
            if (f && sending()) {
                state.stats.sent += 1;
                // (From the camera's frame in hand to its numbers handed to main: the tracker's read, mostly.)
                state.stats.lat.push(performance.now() - inHand);
                if (state.stats.lat.length > 300) state.stats.lat.shift();
                state.stats.late.push(late);
                if (state.stats.late.length > 300) state.stats.late.shift();
            }
            if (onScreen()) { draw(vf, points, state.tracker.pose, state.tracker.hands); count(); askDelay(now); }
            const face = now - state.lastFaceAt < LOST_MS;
            if (face !== state.face) { state.face = face; paint(); }
            fails = 0;
        } catch {
            // (One bad frame is skipped; the next is read. Every one failing is a reader that stopped working.)
            fails += 1;
            try { api.frame(null, readingOf(null, vf, inHand, performance.now() - inHand, null, readCtx())); } catch { /* not kept */ }
        } finally {
            vf.close();
        }
        if (fails >= READ_FAILS) { lose(run, { why: "The face reader stopped. Start again." }); return; }
    }
}

/** Lines between points (x, y 0..1 across the picture) on `ctx`, each pair `lines`' { start, end }; with `seen`, only where both are seen at
 *  least that well (a pose's points say; a face's and a hand's carry a visibility of 0 that means nothing). */
function strokeLines(ctx, points, lines, w, h, seen = 0) {
    let n = 0;
    for (const c of lines) {
        const a = points[c.start], b = points[c.end];
        if (!a || !b || (seen && !(a.visibility >= seen && b.visibility >= seen))) continue;
        ctx.moveTo(a.x * w, a.y * h);
        ctx.lineTo(b.x * w, b.y * h);
        n += 1;
    }
    return n;
}

/** The camera's picture with the face's outlines, the arms and the hands on it (mirrored by the page's CSS, as a mirror is). */
function draw(vf, points, pose, hands) {
    const pic = $('vt-pic');
    const w = vf.displayWidth, h = vf.displayHeight;
    if (pic.width !== w || pic.height !== h) { pic.width = w; pic.height = h; }
    const ctx = pic.getContext('2d');
    ctx.drawImage(vf, 0, 0, w, h);
    const line = Math.max(1.5, w / 360);
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(25, 195, 214, 0.9)';
    const drawn = (state.drawn = { face: 0, pose: 0, hands: 0 });
    if (points) {
        ctx.lineWidth = line;
        ctx.beginPath();
        drawn.face = strokeLines(ctx, points, state.contours, w, h);
        ctx.stroke();
    }
    if (pose) {
        ctx.lineWidth = line * 2;
        ctx.beginPath();
        // (Pose's own wrist-to-fingers lines only while the hands' aren't drawn: the two at one hand would be a tangle.)
        drawn.pose = strokeLines(ctx, pose, hands && hands.length ? state.armLines : state.poseLines, w, h, 0.5);
        ctx.stroke();
    }
    if (hands) {
        ctx.lineWidth = line;
        ctx.beginPath();
        for (const hand of hands) drawn.hands += strokeLines(ctx, hand, state.handLines, w, h);
        ctx.stroke();
    }
}

/* ---- The record ("Save the last 2 minutes") ----------------------------------------------------------------------------------------- */

/** What a reading needs from the page (vtuberReading.js's readingOf): the frame's number, the smile, the names last sent. */
const readCtx = () => ({ n: state.stats.frames, smile: trackOptions().moods === 'smile', memo: state });

/** The frame counter in the preview's corner: the number a saved record gives this frame. */
function count() {
    const n = state.stats.frames;
    if (n === state.counted) return;
    state.counted = n;
    $('vt-count').textContent = String(n);
}

/** How long the avatar takes, at the least: main's part asked for once a second, only while the page is in view and frames go out. */
async function askDelay(now) {
    if (!sending() || now - state.delayAt < DELAY_EVERY_MS) return;
    state.delayAt = now;
    // (Not asked again within two seconds, as when the camera hangs or the page was out of view: the last figure goes.)
    clearTimeout(state.delayGone);
    state.delayGone = setTimeout(() => { state.delay = null; paint(); }, 2 * DELAY_EVERY_MS);
    const run = state.run, timing = await api.timing().catch(() => null);
    // (An answer over two seconds late would put back a figure that has gone, with nothing left to take it away.)
    if (run !== state.run || performance.now() - now > 2 * DELAY_EVERY_MS) return;
    const ms = state.stats.late.length ? delayOf(medianOf(state.stats.late), timing) : null;
    if (ms !== state.delay) { state.delay = ms; paint(); }
}

/** "Save the last 2 minutes" (its button or shortcut): main writes it; the preview says where, and a click shows it in its folder. */
async function saveRecord() {
    if (state.phase !== 'on' || state.savingNow) return;
    state.savingNow = true;
    paint();
    let r = null;
    try { r = await api.saveRecord(); } catch { r = null; }
    state.savingNow = false;
    if (r && r.ok) { showSaved(r); flash($('vt-save')); } else { state.saved = { ok: false }; paint(); }
}

function showSaved(r) {
    state.saved = { ok: true, name: r.name, file: r.file, seconds: r.seconds };
    paint();
}

/* ---- Calibrate, moods, shortcuts -------------------------------------------------------------------------------------------------- */

const flash = (node) => {
    node.classList.add('is-ok');
    clearTimeout(node.flashTimer);
    node.flashTimer = setTimeout(() => node.classList.remove('is-ok'), FLASH_MS);
};

/** Arms or Hands switched: saved, and while it runs a tracker with them takes over from the running one once it's loaded. */
async function setReads(patch) {
    try {
        state.settings = await api.update(patch);
    } catch {
        paint(); // (not saved: the switch shows what is)
        return;
    }
    paint();
    if (!other.needsWebcam() || !state.stream) { fitWebcam(); return; } // (with another tracker on, the arms may have been the webcam's last work)
    retrack();
}

async function retrack() {
    if (state.phase !== 'on') return;
    const run = state.run, swap = ++state.swap;
    state.loading = swap;
    // (A Calibrate waiting gets its time again from when this one is in, or the running one carries on.)
    const done = () => { if (state.loading === swap) { state.loading = 0; if (state.calDue) state.calDue = performance.now() + CAL_WAIT_MS; } };
    let t;
    try {
        t = await makeTracker(trackOptions());
    } catch {
        done(); // (the one running carries on)
        return;
    }
    try {
        if (run !== state.run || swap !== state.swap || state.phase !== 'on') { try { t.close(); } catch { /* closed */ } return; }
        try {
            if (state.settings && state.settings.calibration) t.setCalibration(state.settings.calibration); // (the face's alone: main drops a saved arm rest)
            t.setMoods(trackOptions().moods); // (the smile as it is now: switched while this one loaded, it's this one's too)
        } catch {
            try { t.close(); } catch { /* closed */ }
            return; // (the one running carries on)
        }
        const old = state.tracker;
        state.tracker = t;
        if (old) { try { old.close(); } catch { /* closed */ } }
    } finally {
        done(); // (never left loading: a Calibrate would wait on it for good)
    }
}

/** Calibrate pressed: counted down in place on the preview ("Look at the screen"), then taken; pressed again while it counts, or Stop, calls it off. */
function calPress() {
    if (state.calCount) {
        endCount();
        paint();
        return;
    }
    if (state.phase !== 'on' || !state.face) return;
    state.calCount = performance.now() + CAL_COUNT_S * 1000;
    tickCount();
}

function tickCount() {
    clearTimeout(state.calTimer);
    if (!state.calCount) return;
    const left = state.calCount - performance.now();
    if (left <= 0) {
        endCount();
        paint();
        calibrate().catch(() => { /* not taken: the button didn't flash */ });
        return;
    }
    $('vt-countdown-n').textContent = String(Math.ceil(left / 1000));
    paint();
    // (Next when the shown second changes.)
    state.calTimer = setTimeout(tickCount, left - (Math.ceil(left / 1000) - 1) * 1000 + 5);
}

function endCount() {
    clearTimeout(state.calTimer);
    state.calCount = 0;
    state.calTimer = 0;
}

async function calibrate() {
    // (Arms or Hands just switched: the tracker that reads them takes it, on its first face. Pressed with no face in view, the next face.)
    const c = !state.loading && state.tracker && state.tracker.calibrate();
    if (!c) {
        if (state.phase === 'on' && (!state.calDue || performance.now() > state.calDue)) state.calDue = performance.now() + CAL_WAIT_MS;
        return;
    }
    state.calDue = 0;
    // (The face only: the arms keep the usual hanging rest, as VTube Studio's and Warudo's Calibrate (VT-25e). Arms at rest are mostly out
    // of the picture or in the lap, and a raised one taken as rest held the avatar's arm down while it was up. The tracker read them too,
    // so it's given the face back alone.)
    if (c.arms) { delete c.arms; state.tracker.setCalibration(c); }
    flash($('vt-calibrate'));
    paint();
    // (Taken at once, so a tracker still loading (Arms or Hands switched) starts with it too.)
    state.settings = { ...(state.settings || {}), calibration: c };
    try {
        state.settings = await api.update({ calibration: c });
    } catch {
        /* not saved: the running tracker has it till the next Start */
    }
}

const MAC = () => state.platform === 'darwin';

/** A shortcut as the keyboard shows it: ⌃⇧1 on a Mac, Ctrl+Shift+1 elsewhere. */
function prettyKeys(accel) {
    if (!accel) return '';
    const mac = MAC();
    const names = mac
        ? { Control: '⌃', Ctrl: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Command: '⌘', Cmd: '⌘', Super: '⌘', Meta: '⌘' }
        : { Control: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Super: 'Win', Meta: 'Win', Command: 'Win' };
    const parts = accel.split('+').map((p) => names[p] || (/^num\d$/.test(p) ? `Num${p.slice(3)}` : p));
    return parts.join(mac ? '' : '+');
}

/** The key Electron names, from where it is on the keyboard (not what it types, which Shift changes). */
function keyOf(e) {
    const c = e.code || '';
    if (/^Digit\d$/.test(c)) return c.slice(5);
    if (/^Key[A-Z]$/.test(c)) return c.slice(3);
    if (/^F(?:[1-9]|1\d|2[0-4])$/.test(c)) return c;
    if (/^Numpad\d$/.test(c)) return `num${c.slice(6)}`;
    const named = {
        Space: 'Space', Tab: 'Tab', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End',
        PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
        Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`', Backslash: '\\',
    };
    return named[c] || '';
}

let listening = null; // { mood, chip }

function listen(mood, chip) {
    if (listening) endListen();
    listening = { mood, chip };
    chip.classList.add('is-listening');
    chip.textContent = 'Press keys';
    // (The held shortcuts let go meanwhile, so the keys pressed come here rather than toggling a mood.)
    api.holdKeys(false).catch(() => {});
}

function endListen() {
    if (!listening) return;
    listening.chip.classList.remove('is-listening');
    listening = null;
    api.holdKeys(true).catch(() => {});
    paint();
}

async function saveKeys(mood, accel) {
    const patch = { [mood]: accel };
    // (One shortcut, one mood: taking another's moves it here.)
    const keys = (state.settings && state.settings.hotkeys) || {};
    if (accel) for (const m of [...MOODS, 'record']) if (m !== mood && keys[m] === accel) patch[m] = '';
    state.settings = await api.update({ hotkeys: patch });
    paint();
}

function onKey(e) {
    if (!listening) return;
    e.preventDefault();
    e.stopPropagation();
    const { mood, chip } = listening;
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push(MAC() ? 'Command' : 'Super');
    if (e.key === 'Escape' && !mods.length) { endListen(); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && !mods.length) { endListen(); saveKeys(mood, ''); return; }
    const key = keyOf(e);
    if (!key) { chip.textContent = mods.length ? `${prettyKeys(`${mods.join('+')}+X`).slice(0, -1)}…` : 'Press keys'; return; }
    if (!mods.some((m) => m !== 'Shift')) { chip.textContent = MAC() ? 'Add ⌃ ⌥ or ⌘' : 'Add Ctrl or Alt'; return; }
    endListen();
    saveKeys(mood, [...mods, key].join('+'));
}

/* ---- Painting ---------------------------------------------------------------------------------------------------------------------- */

function setPill(node, text, kind) {
    node.hidden = !text;
    node.textContent = text;
    node.className = `pill vt-view__state pill--${kind}`;
}

/** Where the frames are going, or why not: { dot, text, settings (the OBS link), look (the Look again button) }. */
function obsLine() {
    const s = state.status || {};
    const running = state.phase !== 'off';
    if (s.obs !== 'on') return { dot: 'off', text: s.obs === 'none' ? 'Connect OBS to move your avatar there.' : "OBS isn't connected.", settings: true };
    if (!running) return { dot: 'on', text: 'OBS is connected.' };
    if (s.following === null || s.following === undefined) {
        return state.phase === 'starting' ? { dot: 'off', text: '' } : { dot: 'bad', text: "Couldn't read your overlays.", look: true };
    }
    if (!s.following) return { dot: 'off', text: 'Switch on "Follow my face" on an avatar in one of your overlays.', look: true };
    if (!s.shown || !s.shown.length) return { dot: 'off', text: 'Show the overlay with your avatar in OBS.', look: true };
    const names = [...new Set(s.shown.flatMap((o) => o.sources))];
    return { dot: 'on', text: `Sending to ${names.join(', ')}` };
}

function paint() {
    const on = state.phase === 'on', running = state.phase !== 'off';
    document.body.dataset.vtuber = state.phase;

    // The picture, or what stands in for it.
    $('vt-empty').hidden = running && !state.why;
    $('vt-why').textContent = state.phase === 'starting' ? '' : state.why;
    $('vt-why').classList.toggle('is-bad', !!state.why);
    $('vt-camera-settings').hidden = !(state.blocked && (state.platform === 'darwin' || state.platform === 'win32'));
    if (state.phase === 'starting') setPill($('vt-state'), 'Starting', 'off');
    else if (on) setPill($('vt-state'), state.face ? 'Tracking' : 'No face', state.face ? 'on' : 'warn');
    else setPill($('vt-state'), '', 'off');

    // Another tracker's say (VT-36): in the picture's corner when the face isn't the webcam's, and in the picture's place when the webcam is off.
    if (on && other && other.pill()) setPill($('vt-state'), ...other.pill());
    if (on && !state.stream) { $('vt-empty').hidden = false; $('vt-why').textContent = state.why || (other ? other.why() : ''); }

    // The camera: a list only when there's a choice.
    const sel = $('vt-camera');
    const chosen = (state.settings && state.settings.cameraId) || '';
    const many = state.cameras.length > 1;
    sel.hidden = !many;
    if (many) {
        const want = state.cameras.map((c) => `${c.id}\u0000${c.name}`).join('\u0001');
        if (sel.dataset.list !== want) {
            sel.replaceChildren(...state.cameras.map((c) => new Option(c.name, c.id)));
            sel.dataset.list = want;
        }
        const id = state.cameras.some((c) => c.id === chosen) ? chosen : state.cameras[0].id;
        if (sel.value !== id) sel.value = id;
    }
    $('vt-camera-name').textContent = !many && state.cameras.length ? state.cameras[0].name : '';

    // Calibrate needs a face in view; it keeps its place while it can't. Counting down, it's pressed (a press calls it off) and the count is
    // over the preview's middle.
    const counting = on && !!state.calCount;
    $('vt-calibrate').classList.toggle('is-away', !(on && (state.face || counting)));
    $('vt-calibrate').disabled = !(on && (state.face || counting));
    $('vt-calibrate').setAttribute('aria-pressed', String(counting));
    $('vt-countdown').hidden = !counting;

    // Save the last 2 minutes: while it runs (it keeps its place while it can't); the frame counter beside it in the preview, and where the
    // last save went.
    const save = $('vt-save');
    save.classList.toggle('is-away', !on);
    save.disabled = !on || state.savingNow;
    const rkey = (state.settings && state.settings.hotkeys && state.settings.hotkeys.record) || '';
    const rtaken = state.status && state.status.hotkeys && state.status.hotkeys.record === 'taken';
    save.title = `Save the last 2 minutes${rkey ? ` (${prettyKeys(rkey)}${rtaken ? ': another app uses this shortcut' : ''})` : ''}`;
    $('vt-count').hidden = !on;
    if (!on) state.counted = -1;
    const saved = $('vt-saved');
    saved.hidden = !state.saved;
    if (state.saved) {
        saved.classList.toggle('is-bad', !state.saved.ok);
        $('vt-saved-name').textContent = state.saved.ok ? state.saved.name : "Couldn't save";
        saved.title = state.saved.ok ? `${state.saved.file}\nClick to show it in its folder` : "The last 2 minutes couldn't be saved";
        saved.disabled = !state.saved.ok;
    }

    const go = $('vt-go');
    go.classList.toggle('primary', !running);
    go.classList.toggle('is-running', running);
    $('vt-go-label').textContent = running ? 'Stop' : 'Start';
    go.title = `${running ? 'Stop' : 'Start'} ${other && !other.needsWebcam() ? 'moving your avatar' : 'the camera'}`;

    const line = obsLine();
    $('vt-obs-dot').className = `dot dot--${line.dot}`;
    $('vt-obs-text').textContent = line.text;
    $('vt-obs-text').title = line.text;
    $('vt-obs').classList.toggle('is-empty', !line.text);
    const delay = $('vt-delay');
    delay.hidden = !(on && sending() && state.delay !== null);
    delay.textContent = delay.hidden ? '' : `Camera to avatar: at least ${state.delay} ms`;
    $('vt-obs-go').hidden = !line.settings;
    $('vt-refresh').hidden = !line.look;

    // The moods: while it runs (their shortcuts are only held then).
    $('vt-moods').hidden = !running;
    const s = state.status || {};
    const keys = (state.settings && state.settings.hotkeys) || {};
    document.querySelectorAll('.vt-mood').forEach((node) => {
        const m = node.dataset.mood;
        node.querySelector('.vt-mood__btn').setAttribute('aria-pressed', String(s.mood === m));
        node.querySelector('.vt-mood__btn').disabled = !on;
        const chip = node.querySelector('.vt-key');
        if (listening && listening.chip === chip) return;
        const taken = s.hotkeys && s.hotkeys[m] === 'taken';
        chip.textContent = keys[m] ? prettyKeys(keys[m]) : 'No shortcut';
        chip.classList.toggle('is-bad', !!taken);
        chip.classList.toggle('is-off', !keys[m]);
        chip.title = taken ? 'Another app already uses this shortcut. Click to change it' : 'Click to change the shortcut';
    });
    $('vt-smile').checked = !!(state.settings && state.settings.smile);
    // Arms and Hands: the hands only with the arms (they're matched to them); Hands keeps its place while it can't be on.
    const arms = !(state.settings && state.settings.arms === false);
    $('vt-arms').checked = arms;
    $('vt-hands').checked = arms && !!(state.settings && state.settings.hands);
    $('vt-hands-switch').classList.toggle('is-away', !arms);
    $('vt-hands').disabled = !arms;
    if (other) other.paint();
}

/* ---- Wiring ------------------------------------------------------------------------------------------------------------------------ */

function wire() {
    // (Not before init has told main to stop: a Start in that moment would be undone by it.)
    $('vt-go').addEventListener('click', () => { if (state.ready) (state.phase === 'off' ? start() : stop()); });
    $('vt-calibrate').addEventListener('click', calPress);
    $('vt-save').addEventListener('click', saveRecord);
    $('vt-saved').addEventListener('click', () => { if (state.saved && state.saved.ok) api.showRecord(); });
    api.onRecordSaved((r) => { if (r && r.file) { showSaved({ ok: true, ...r }); if (state.phase === 'on') flash($('vt-save')); } });
    $('vt-camera-settings').addEventListener('click', () => api.openCameraSettings());
    $('vt-obs-go').addEventListener('click', () => { if (typeof window.showPane === 'function') window.showPane('settings'); });
    $('vt-refresh').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try { state.status = (await api.refresh()) || state.status; } finally { btn.disabled = false; }
        paint();
    });
    $('vt-camera').addEventListener('change', async (e) => {
        const id = e.target.value;
        const pick = ++state.pick;
        if (state.calCount) { endCount(); paint(); } // (a Calibrate counting down is called off: it was for the other camera's picture)
        state.settings = await api.update({ cameraId: id });
        if (state.phase !== 'on' || pick !== state.pick) return;
        if (!state.stream) { if (other.needsWebcam()) fitWebcam(); return; } // (another tracker going without it: this one, if the webcam is wanted)
        const run = state.run;
        let stream;
        try {
            stream = await openCamera(id);
        } catch (err) {
            if (pick === state.pick) lose(run, cameraWhy(err));
            return;
        }
        // (Another camera picked meanwhile, or stopped: this one lets go.)
        if (run !== state.run || pick !== state.pick) { stopStream(stream); return; }
        useStream(stream);
    });
    $('vt-arms').addEventListener('change', (e) => setReads({ arms: e.target.checked }));
    $('vt-hands').addEventListener('change', (e) => setReads({ hands: e.target.checked }));
    $('vt-smile').addEventListener('change', async (e) => {
        const smile = e.target.checked;
        // (Taken at once, so a tracker still loading (Arms or Hands switched) starts with it too.)
        const was = state.settings;
        state.settings = { ...(state.settings || {}), smile };
        if (state.tracker) state.tracker.setMoods(smile ? 'smile' : 'none');
        try {
            state.settings = await api.update({ smile });
        } catch {
            // (Not saved: the smile back as it was, the switch and the tracker with it; anything else saved meanwhile kept.)
            state.settings = { ...(state.settings || {}), smile: !!(was && was.smile) };
            if (state.tracker) state.tracker.setMoods(trackOptions().moods);
        }
        paint();
    });
    document.querySelectorAll('.vt-mood').forEach((node) => {
        const m = node.dataset.mood;
        node.querySelector('.vt-mood__btn').addEventListener('click', async () => {
            await api.mood(m);
        });
        const chip = node.querySelector('.vt-key');
        chip.addEventListener('click', () => (listening && listening.chip === chip ? endListen() : listen(m, chip)));
        chip.addEventListener('blur', () => { if (listening && listening.chip === chip) endListen(); });
    });
    window.addEventListener('keydown', onKey, true);
    navigator.mediaDevices.addEventListener('devicechange', listCameras);
    api.onStatus((s) => { state.status = s; paint(); });
    other = initOther({ api, state, paint, fitWebcam });
}

/** For the page's own checks (tools/vtuber-check.js): what it has done, in numbers. */
window.vtuberStats = () => {
    const lat = [...state.stats.lat].sort((a, b) => a - b), k = lat.length;
    const at = (q) => (k ? Math.round(lat[Math.min(k - 1, Math.floor(q * k))] * 10) / 10 : 0);
    return {
        phase: state.phase, face: state.face, delegate: state.delegate, frames: state.stats.frames, faces: state.stats.faces, sent: state.stats.sent,
        frameToSentMs: { median: at(0.5), p95: at(0.95) }, lateMs: Math.round(medianOf(state.stats.late) * 10) / 10, delayMs: state.delay, landmarker: state.tracker ? state.tracker.timing() : null,
        reads: trackOptions(), seen: state.tracker && state.tracker.armsSeen ? state.tracker.armsSeen() : null, drawn: state.drawn,
        counter: $('vt-count').hidden ? null : $('vt-count').textContent, saved: state.saved,
        // (The record's share of a frame: its reading made and handed to main, ms.)
        recordMs: (() => { const r = [...state.stats.rec].sort((a, b) => a - b), n = r.length; const q = (x) => (n ? Math.round(r[Math.min(n - 1, Math.floor(x * n))] * 1000) / 1000 : 0); return { median: q(0.5), p95: q(0.95) }; })(),
    };
};

(async function init() {
    wire();
    const got = await api.get();
    if (got) Object.assign(state, { settings: got.settings, status: got.status, platform: got.platform });
    // (The page was loaded again while main still ran, or while a Start waited on the camera question: they start from the same place,
    // stopped. Always, as a Start still waiting reports not tracking yet.)
    const stopped = await api.stop();
    if (stopped) state.status = stopped;
    state.status = (await api.other.here().catch(() => null)) || state.status; // (another tracker's port opens, if its switch is on)
    state.ready = true;
    paint();
    listCameras();
    initCaptureCard({ on: () => state.phase !== 'off', start: (id) => start(id), stop: () => stop(), onScreen });
    if (got && got.testRun) testRun(got.testRun.seconds);
})();

/**
 * A test run (main's TEST_RUN: the app launched on a video file as its camera, for a record of a clip): the VTuber page opened and started as
 * its buttons do, `seconds` after the first frame the last 2 minutes saved, then stopped; main writes what happened and quits.
 */
async function testRun(seconds) {
    const done = (r) => api.testRunDone(r).catch(() => {});
    const nav = document.querySelector('.nav__item[data-pane="vtuber"]');
    if (nav) nav.click();
    await start();
    if (state.phase !== 'on') { done({ ok: false, why: state.why || "The camera didn't start." }); return; }
    const track = state.stream && state.stream.getVideoTracks()[0];
    const camera = (track && track.label) || '';
    const until = async (ok, ms) => { const end = performance.now() + ms; while (!ok() && performance.now() < end && state.phase === 'on') await new Promise((r) => setTimeout(r, 100)); return ok(); };
    if (!(await until(() => state.stats.frames > 0, 60_000))) { done({ ok: false, camera, why: 'No frames came from the video.' }); return; }
    const t0 = performance.now();
    await until(() => performance.now() - t0 >= seconds * 1000, seconds * 1000 + 1000);
    if (state.phase !== 'on') { done({ ok: false, camera, why: state.why || 'It stopped before the end.' }); return; }
    const r = await api.saveRecord().catch(() => null);
    if (r && r.ok) showSaved(r);
    done({ ok: !!(r && r.ok), camera, delegate: state.delegate, frames: r && r.frames, seconds: r && r.seconds, why: r && !r.ok ? r.why : null });
}
