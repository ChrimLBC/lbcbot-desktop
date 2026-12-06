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
 */
import { makeFaceTracker } from '../shared/tracker/faceTracker.js';

const api = window.lbcbot.vtuber;
const $ = (id) => document.getElementById(id);

const VISION = '../../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs';
const WASM = new URL('../../node_modules/@mediapipe/tasks-vision/wasm', location.href).href;
const MODEL = '../assets/vtuber/face_landmarker.task';
/** No face this long and the page says so (a blink or a hand across the face isn't a lost face). */
const LOST_MS = 500;
const MOODS = ['happy', 'angry', 'sad', 'relaxed', 'surprised'];
const FLASH_MS = 1400;
/** The face reader failing this many frames in a row (a lost GPU after a sleep) stops the page and says so, rather than "No face" forever. */
const READ_FAILS = 30;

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
    delegate: '',
    lastFaceAt: -Infinity,
    face: false,
    cameras: [],
    stats: { frames: 0, faces: 0, sent: 0, lat: [] },
};

/* ---- Reading the app's own files (file://: no fetch) ------------------------------------------------------------------------------ */

const readBytes = (url) => new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url);
    x.responseType = 'arraybuffer';
    x.onload = () => (x.response && x.response.byteLength ? resolve(new Uint8Array(x.response)) : reject(new Error(`empty ${url}`)));
    x.onerror = () => reject(new Error(`unreadable ${url}`));
    x.send();
});

/** The tracker, on the GPU where it can run there, else the CPU (as VSeeFace and VTube Studio fall back). */
async function makeTracker(moods) {
    const vision = await import(VISION);
    const model = await readBytes(MODEL);
    state.contours = vision.FaceLandmarker.FACE_LANDMARKS_CONTOURS || [];
    for (const delegate of ['GPU', 'CPU']) {
        try {
            const t = await makeFaceTracker({ vision, wasm: WASM, model, delegate, moods });
            state.delegate = delegate;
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

async function start() {
    const run = ++state.run;
    Object.assign(state, { phase: 'starting', why: '', blocked: false, lastFaceAt: -Infinity, face: false });
    state.stats = { frames: 0, faces: 0, sent: 0, lat: [] };
    paint();
    // Main first: on a Mac it asks the system for the camera, once.
    const r = await api.start().catch(() => null);
    if (run !== state.run) return;
    if (!r || !r.ok) {
        fail(run, r && r.blocked ? { why: "LBCBot isn't allowed to use the camera.", blocked: true } : { why: "The camera didn't start." });
        return;
    }
    let stream;
    try {
        stream = await openCamera(state.settings && state.settings.cameraId);
    } catch (e) {
        fail(run, cameraWhy(e));
        return;
    }
    if (run !== state.run) { stopStream(stream); return; }
    state.opening = stream;
    let tracker;
    try {
        tracker = await makeTracker(state.settings && state.settings.smile ? 'smile' : 'none');
    } catch (e) {
        stopStream(stream);
        fail(run, { why: "The face reader didn't start." });
        return;
    }
    if (run !== state.run) { tracker.close(); stopStream(stream); return; }
    state.opening = null;
    if (state.settings && state.settings.calibration) tracker.setCalibration(state.settings.calibration);
    state.tracker = tracker;
    state.phase = 'on';
    useStream(stream);
    listCameras();
}

/** Read frames from this camera (the last one, if any, let go). */
function useStream(stream) {
    const old = { stream: state.stream, reader: state.reader };
    const track = stream.getVideoTracks()[0];
    // eslint-disable-next-line no-undef
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    Object.assign(state, { stream, reader });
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
    Object.assign(state, { stream: null, opening: null, reader: null, tracker: null, face: false });
    const pic = $('vt-pic');
    pic.getContext('2d').clearRect(0, 0, pic.width, pic.height);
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
    const ended = () => { if (run === state.run && reader === state.reader) fail(run, { why: 'The camera stopped.' }); };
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
            const f = state.tracker.read(vf);
            const now = performance.now();
            state.stats.frames += 1;
            const points = state.tracker.landmarks;
            if (points) { state.lastFaceAt = now; state.stats.faces += 1; }
            if (f && sending()) {
                api.frame(f);
                state.stats.sent += 1;
                // (From the camera's frame in hand to its numbers handed to main: the tracker's read, mostly.)
                state.stats.lat.push(performance.now() - inHand);
                if (state.stats.lat.length > 300) state.stats.lat.shift();
            }
            if (onScreen()) draw(vf, points);
            const face = now - state.lastFaceAt < LOST_MS;
            if (face !== state.face) { state.face = face; paint(); }
            fails = 0;
        } catch {
            // (One bad frame is skipped; the next is read. Every one failing is a reader that stopped working.)
            fails += 1;
        } finally {
            vf.close();
        }
        if (fails >= READ_FAILS) { fail(run, { why: "The face reader stopped. Start again." }); return; }
    }
}

/** The camera's picture with the face's outlines on it (mirrored by the page's CSS, as a mirror is). */
function draw(vf, points) {
    const pic = $('vt-pic');
    const w = vf.displayWidth, h = vf.displayHeight;
    if (pic.width !== w || pic.height !== h) { pic.width = w; pic.height = h; }
    const ctx = pic.getContext('2d');
    ctx.drawImage(vf, 0, 0, w, h);
    if (!points) return;
    ctx.lineWidth = Math.max(1.5, w / 360);
    ctx.strokeStyle = 'rgba(25, 195, 214, 0.9)';
    ctx.beginPath();
    for (const c of state.contours) {
        const a = points[c.start], b = points[c.end];
        if (!a || !b) continue;
        ctx.moveTo(a.x * w, a.y * h);
        ctx.lineTo(b.x * w, b.y * h);
    }
    ctx.stroke();
}

/* ---- Calibrate, moods, shortcuts -------------------------------------------------------------------------------------------------- */

const flash = (node) => {
    node.classList.add('is-ok');
    clearTimeout(node.flashTimer);
    node.flashTimer = setTimeout(() => node.classList.remove('is-ok'), FLASH_MS);
};

async function calibrate() {
    const c = state.tracker && state.tracker.calibrate();
    if (!c) return;
    flash($('vt-calibrate'));
    state.settings = await api.update({ calibration: c });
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
    if (accel) for (const m of MOODS) if (m !== mood && keys[m] === accel) patch[m] = '';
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

    // Calibrate needs a face in view; it keeps its place while it can't.
    $('vt-calibrate').classList.toggle('is-away', !(on && state.face));
    $('vt-calibrate').disabled = !(on && state.face);

    const go = $('vt-go');
    go.classList.toggle('primary', !running);
    go.classList.toggle('is-running', running);
    $('vt-go-label').textContent = running ? 'Stop' : 'Start';
    go.title = running ? 'Stop the camera' : 'Start the camera';

    const line = obsLine();
    $('vt-obs-dot').className = `dot dot--${line.dot}`;
    $('vt-obs-text').textContent = line.text;
    $('vt-obs-text').title = line.text;
    $('vt-obs').classList.toggle('is-empty', !line.text);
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
}

/* ---- Wiring ------------------------------------------------------------------------------------------------------------------------ */

function wire() {
    // (Not before init has told main to stop: a Start in that moment would be undone by it.)
    $('vt-go').addEventListener('click', () => { if (state.ready) (state.phase === 'off' ? start() : stop()); });
    $('vt-calibrate').addEventListener('click', calibrate);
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
        state.settings = await api.update({ cameraId: id });
        if (state.phase !== 'on' || pick !== state.pick) return;
        const run = state.run;
        let stream;
        try {
            stream = await openCamera(id);
        } catch (err) {
            if (pick === state.pick) fail(run, cameraWhy(err));
            return;
        }
        // (Another camera picked meanwhile, or stopped: this one lets go.)
        if (run !== state.run || pick !== state.pick) { stopStream(stream); return; }
        useStream(stream);
    });
    $('vt-smile').addEventListener('change', async (e) => {
        const smile = e.target.checked;
        if (state.tracker) state.tracker.setMoods(smile ? 'smile' : 'none');
        state.settings = await api.update({ smile });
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
}

/** For the page's own checks (tools/vtuber-check.js): what it has done, in numbers. */
window.vtuberStats = () => {
    const lat = [...state.stats.lat].sort((a, b) => a - b), k = lat.length;
    const at = (q) => (k ? Math.round(lat[Math.min(k - 1, Math.floor(q * k))] * 10) / 10 : 0);
    return {
        phase: state.phase, face: state.face, delegate: state.delegate, frames: state.stats.frames, faces: state.stats.faces, sent: state.stats.sent,
        frameToSentMs: { median: at(0.5), p95: at(0.95) }, landmarker: state.tracker ? state.tracker.timing() : null,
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
    state.ready = true;
    paint();
    listCameras();
})();
