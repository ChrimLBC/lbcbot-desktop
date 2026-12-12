/* global vtuberCaptureGate */

/**
 * The quick report's window (HANDOFF-vtuber-capture CAP-R, main/vtuberCaptureReport.js): hidden, opened after a session stops. Main
 * hands it one MessagePort, then one keyframe at a time; each is decoded alone (in software: the GPU is OBS's) and read by Pose lite and
 * Hands (MediaPipe, on the CPU, image mode); the answer goes back as booleans and numbers, never the picture. The page asks for the next
 * frame `gapMs` after each, so a report never takes much of a PC that may still be streaming.
 */

const VISION = '../../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs';
const WASM = new URL('../../node_modules/@mediapipe/tasks-vision/wasm', location.href).href;
const POSE_MODEL = '../assets/vtuber/pose_landmarker_lite.task';
const HAND_MODEL = '../assets/vtuber/hand_landmarker.task';
/** Read at this width (the trackers' own input is smaller still); the light and blur at LIGHT_W. */
const READ_W = 640, LIGHT_W = 320;
const P = { elbowL: 13, elbowR: 14, wristL: 15, wristR: 16 };

const G = vtuberCaptureGate;
let port = null, cfg = null, pose = null, hands = null;
const send = (m) => { if (port) port.postMessage(m); };
const say = (e) => String((e && (e.message || e.name)) || e).slice(0, 200);

window.addEventListener('message', (e) => {
    if (port || e.source !== window || e.data !== 'vtuber-capture-port' || !e.ports || e.ports.length !== 1) return;
    port = e.ports[0];
    port.onmessage = (m) => { onMain(m.data).catch((x) => send({ type: 'failed', why: say(x) })); };
});

const readBytes = (url) => new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url);
    x.responseType = 'arraybuffer';
    x.onload = () => (x.response && x.response.byteLength ? resolve(new Uint8Array(x.response)) : reject(new Error(`empty ${url}`)));
    x.onerror = () => reject(new Error(`unreadable ${url}`));
    x.send();
});

async function onMain(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'start' && !cfg) {
        cfg = { gapMs: Math.max(0, Math.min(2000, +m.gapMs || 0)), vis: +m.vis || 0.5 };
        const vision = await import(VISION);
        const files = await vision.FilesetResolver.forVisionTasks(WASM);
        const [p, h] = await Promise.all([readBytes(POSE_MODEL), readBytes(HAND_MODEL)]);
        pose = await vision.PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetBuffer: p, delegate: 'CPU' }, runningMode: 'IMAGE', numPoses: 1, outputSegmentationMasks: false });
        hands = await vision.HandLandmarker.createFromOptions(files, { baseOptions: { modelAssetBuffer: h, delegate: 'CPU' }, runningMode: 'IMAGE', numHands: 2 });
        send({ type: 'next' });
    } else if (m.type === 'frame' && cfg) {
        try {
            const s = await read(m);
            if (s) send({ type: 'sample', k: m.k, n: m.n, ...s });
        } catch { /* this frame unread: the next */ }
        setTimeout(() => send({ type: 'next' }), cfg.gapMs);
    }
}

/** A keyframe decoded alone: its VideoFrame (the caller closes it). */
function decodeKey(codec, data) {
    return new Promise((resolve, reject) => {
        let got = null;
        const dec = new VideoDecoder({ output: (f) => { if (got) f.close(); else got = f; }, error: reject });
        dec.configure({ codec, hardwareAcceleration: 'prefer-software', optimizeForLatency: true });
        dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data }));
        dec.flush().then(() => { dec.close(); if (got) resolve(got); else reject(new Error('no frame')); }, (e) => { if (got) got.close(); reject(e); });
    });
}

let lightCx = null;
async function read(m) {
    const frame = await decodeKey(String(m.codec), m.data);
    const w = frame.displayWidth, h = frame.displayHeight;
    let bmp;
    try {
        bmp = await createImageBitmap(frame, { resizeWidth: READ_W, resizeHeight: Math.max(2, Math.round((READ_W * h) / w)), resizeQuality: 'medium' });
    } finally {
        frame.close();
    }
    try {
        const pr = pose.detect(bmp);
        const hr = hands.detect(bmp);
        const lm = pr && pr.landmarks && pr.landmarks[0];
        const seen = (i) => {
            const p = lm && lm[i];
            return !!p && (p.visibility == null || p.visibility >= cfg.vis) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
        };
        const lh = Math.max(3, Math.round((LIGHT_W * bmp.height) / bmp.width));
        if (!lightCx || lightCx.canvas.height !== lh) lightCx = new OffscreenCanvas(LIGHT_W, lh).getContext('2d', { willReadFrequently: true });
        lightCx.drawImage(bmp, 0, 0, LIGHT_W, lh);
        const light = G.lightOf(G.lumaOf(lightCx.getImageData(0, 0, LIGHT_W, lh).data), LIGHT_W, lh);
        return {
            elbowL: seen(P.elbowL), elbowR: seen(P.elbowR), wristL: seen(P.wristL), wristR: seen(P.wristR),
            hands: Math.min(2, (hr && hr.landmarks && hr.landmarks.length) || 0),
            luma: light.luma, dark: light.dark, bright: light.bright, sharp: light.sharp,
        };
    } finally {
        bmp.close();
    }
}
