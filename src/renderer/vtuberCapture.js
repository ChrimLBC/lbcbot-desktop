'use strict';

/* global vtuberCaptureQueue, vtuberCaptureGate, vtuberCapturePace */

/**
 * The capture window (HANDOFF-vtuber-capture CAP-1, capture-plan.md §2.1): a hidden page main opens for one recording session. It opens
 * each camera main names, pumps each with its own MediaStreamTrackProcessor and encodes each with its own WebCodecs VideoEncoder (H.264
 * High, Annex-B, hardware preferred, a keyframe every second). Each frame's row (its times, its size, its chunk or why it was dropped)
 * goes to main through the MessagePort main handed over; main writes the files (main/vtuberCapture.js). This page names no path and
 * has no other way out.
 *
 * <p>Its own window, not the VTuber page's: that page's tracker holds its thread 24-45 ms a frame, which would hold up these pumps.
 *
 * <p>Times: `inHand` is the session clock (performance.timeOrigin + now(), the same in every window of the app: 0.02 ms apart in CAP-1's
 * probe) when the frame was in hand; `ts` is the camera's own (VideoFrame.timestamp, µs); `capture` is null, as Chromium's VideoFrame
 * carries no capture time here (metadata() is empty: CAP-1's probe).
 *
 * <p>Beside the stream (CAP-R): main can ask for fewer frames (`level`: every frame, every 2nd, every 4th or none, each left-out frame a
 * row marked "gave way"), and this page tells main four times a second how far behind its encoders are (`load`), the early sign that the
 * PC's video encoder or GPU is full. Each camera's motion gate (vtuberCaptureGate.js) marks its still stretches, and in stream mode keeps
 * one frame a second of them.
 */

const Q = vtuberCaptureQueue;
const G = vtuberCaptureGate;
const P = vtuberCapturePace;
const sessionNow = () => performance.timeOrigin + performance.now();
let port = null, cfg = null, stopping = false, keepEvery = 1, loadTimer = null;
const cams = [];
/** Cameras main gave up on before they opened (one at a time, a late one): never opened after. */
const dropped = new Set();
const LOAD_EVERY_MS = 250;
/** While a camera is still (gate on), a keyframe this many times less often: still frames are kept once a second, each would be one. */
const STILL_KEY_TIMES = 10;
const NO_ENCODER = 'no free hardware video encoder (OBS may be using them all)';

// (Each chunk's bytes go as a copy: a transfer list on a message to main's MessagePortMain hangs main in Electron 45 (CAP-1's probe).)
const send = (m) => { if (port) port.postMessage(m); };
const say = (e) => String((e && (e.message || e.name)) || e).slice(0, 200);

// The port main hands over, through the preload (contextIsolation keeps the preload's own objects out of this page).
window.addEventListener('message', (e) => {
    if (port || e.source !== window || e.data !== 'vtuber-capture-port' || !e.ports || e.ports.length !== 1) return;
    port = e.ports[0];
    port.onmessage = (m) => { onMain(m.data).catch((x) => send({ type: 'error', why: say(x) })); };
});

async function onMain(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'start' && !cfg && !stopping) {
        cfg = m;
        // (The give-way's level at the start: stream mode beside OBS starts low.)
        if ([0, 1, 2, 4].includes(m.every)) keepEvery = m.every;
        send({ type: 'hello', origin: performance.timeOrigin, now: performance.timeOrigin + performance.now() });
        loadTimer = setInterval(loadReport, LOAD_EVERY_MS);
        // (Stream mode beside OBS: one camera's encoder starting at a time, so their start-ups never land on OBS's together.)
        if (m.openGapMs > 0) {
            for (const c of m.cameras) {
                if (stopping) break;
                if (dropped.has(c.k)) continue;
                await openCam(c);
                await new Promise((r) => setTimeout(r, Math.min(5000, m.openGapMs)));
            }
        } else await Promise.all(m.cameras.map(openCam));
        send({ type: 'ready' });
    } else if (m.type === 'level') {
        // (Main's give-way: every frame (1), every 2nd, every 4th, or none (0).)
        if ([0, 1, 2, 4].includes(m.every)) keepEvery = m.every;
    } else if (m.type === 'stop') {
        await stopAll();
    } else if (m.type === 'drop') {
        // (Main gave up waiting for this camera: it records nothing more, and opens no more if it hasn't yet.)
        dropped.add(m.k);
        const cam = cams.find((c) => c.k === m.k);
        if (cam) endCam(cam, 'no answer in time');
    }
}

/* ---- A camera ----------------------------------------------------------------------------------------------------------------------- */

async function openCam(c) {
    const cam = { k: c.k, n: 0, track: null, encoder: null, reader: null, standin: null, lastKey: null, forceKey: true, cfgW: 0, cfgH: 0, fps: 30, hw: '', codec: '', dead: false, encAt: new Map(), encMax: 0 };
    cam.gate = G.makeGate({ on: cfg.gate === true });
    cam.q = Q.makeCamQueue({ cap: cfg.cap, emit: (row, data) => send({ type: 'row', ...row, data }) });
    cams.push(cam);
    try {
        let label, got, asked;
        if (c.standin) {
            cam.standin = makeStandIn(c.k, c.standin);
            cam.track = cam.standin.track;
            label = `stand-in ${c.k}`;
            asked = { width: cam.standin.info.width, height: cam.standin.info.height, frameRate: c.standin.fps };
            got = { ...asked };
        } else {
            asked = { width: 1920, height: 1080, frameRate: c.fps || 30 };
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { deviceId: { exact: c.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: c.fps || 30 } }, audio: false,
            });
            cam.track = stream.getVideoTracks()[0];
            if (stopping || cam.dead) { cam.track.stop(); return; }
            // 60 where the camera offers it at the same size (main's `fps` unset), else 30.
            const caps = cam.track.getCapabilities ? cam.track.getCapabilities() : {};
            if (!c.fps && caps.frameRate && caps.frameRate.max >= 59) {
                const before = cam.track.getSettings();
                await cam.track.applyConstraints({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } }).catch(() => {});
                const after = cam.track.getSettings();
                if (after.width < before.width) await cam.track.applyConstraints({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }).catch(() => {});
                else asked.frameRate = 60;
            }
            const s = cam.track.getSettings();
            label = cam.track.label;
            got = { width: s.width, height: s.height, frameRate: s.frameRate };
            cam.track.addEventListener('ended', () => { if (!stopping) endCam(cam, 'the camera went away'); });
        }
        cam.fps = Math.round(got.frameRate) || 30;
        cam.pace = P.makePace({ fps: cam.fps });
        await configure(cam, got.width, got.height);
        if (stopping || cam.dead || dropped.has(cam.k)) {
            try { if (cam.encoder && cam.encoder.state !== 'closed') cam.encoder.close(); } catch { /* closed */ }
            cam.dead = true; cam.track.stop(); if (cam.standin) cam.standin.stop(); return;
        }
        send({ type: 'opened', k: cam.k, label: String(label || '').slice(0, 200), asked, got, codec: cam.codec, hw: cam.hw, standin: cam.standin ? cam.standin.info : null });
        pump(cam);
        if (cam.standin) cam.standin.begin();
    } catch (e) {
        send({ type: 'failed', k: cam.k, why: say(e) });
        cam.dead = true;
        if (cam.track) cam.track.stop();
        if (cam.standin) cam.standin.stop();
    }
}

async function configure(cam, w, h) {
    const base = { codec: Q.codecFor(w, h, cam.fps), width: w, height: h, bitrate: cfg.bitrate, framerate: cam.fps, latencyMode: 'quality', avc: { format: 'annexb' } };
    let conf = { ...base, hardwareAcceleration: 'prefer-hardware' };
    if (!(await VideoEncoder.isConfigSupported(conf)).supported) {
        // (Software encoding only where main allows it (moves mode, a PC with no hardware encoder at all): never beside a stream, whose
        // CPU it would take. 'prefer-hardware' itself never falls back to software.)
        if (!cfg.software) throw new Error(NO_ENCODER);
        conf = { ...base, hardwareAcceleration: 'no-preference' };
        if (!(await VideoEncoder.isConfigSupported(conf)).supported) throw new Error(`H.264 High isn't supported at ${w}x${h}`);
    }
    let warmErr = null;
    cam.encoder = new VideoEncoder({
        output: (chunk) => {
            if (cam.warming) return;
            const data = new ArrayBuffer(chunk.byteLength);
            chunk.copyTo(data);
            const ts = chunk.timestamp, at = cam.encAt.get(ts);
            if (at !== undefined) {
                // (This frame's time in the encoder; frames offered before it that never came out leave the count too.)
                for (const t of cam.encAt.keys()) { cam.encAt.delete(t); if (t === ts) break; }
                cam.encMax = Math.max(cam.encMax, performance.now() - at);
            }
            cam.q.chunk(ts, chunk.type === 'key', data);
        },
        // (An encoder refused at its start (every session in use, on NVIDIA's cards with OBS's): this camera fails with that why.)
        error: (e) => { if (cam.warming) { warmErr = warmErr || e; return; } endCam(cam, `encoder: ${say(e)}`); },
    });
    cam.encoder.configure(conf);
    Object.assign(cam, { conf, codec: conf.codec, hw: conf.hardwareAcceleration, cfgW: w, cfgH: h, forceKey: true });
    // (One frame through first: the hardware encoder's start-up (a few hundred ms) happens before the camera's frames come, not on them.)
    const blank = new OffscreenCanvas(w, h);
    blank.getContext('2d').fillRect(0, 0, w, h);
    const warm = new VideoFrame(blank, { timestamp: -1 });
    cam.warming = true;
    try { cam.encoder.encode(warm, { keyFrame: true }); await cam.encoder.flush(); } catch (e) { warmErr = warmErr || e; } finally { warm.close(); cam.warming = false; }
    if (warmErr || cam.encoder.state !== 'configured') {
        try { if (cam.encoder.state !== 'closed') cam.encoder.close(); } catch { /* closed */ }
        const why = say(warmErr || 'closed');
        throw new Error(conf.hardwareAcceleration === 'prefer-hardware' ? `${NO_ENCODER} (${why})` : `encoder: ${why}`);
    }
}

/** The camera's frames, as they come: each one encoded, or dropped and counted when the encoder already holds `cfg.cap`. Never waits. */
async function pump(cam) {
    cam.reader = new MediaStreamTrackProcessor({ track: cam.track, maxBufferSize: 4 }).readable.getReader();
    for (;;) {
        let r;
        try { r = await cam.reader.read(); } catch { break; }
        if (r.done) break;
        const f = r.value;
        const meta = { k: cam.k, n: cam.n, ts: f.timestamp, inHand: sessionNow(), capture: null, wall: Date.now(), w: f.displayWidth, h: f.displayHeight, key: false };
        cam.n += 1;
        if (cam.standin) cam.standin.inHand(meta.ts, meta.inHand);
        if (stopping || cam.dead || !cam.encoder || cam.encoder.state !== 'configured') { f.close(); cam.q.drop(meta, Q.DROP.stop); continue; }
        const pace = cam.pace.frame(meta.ts);
        if (pace) setPace(cam, pace);
        // (The preview and the gate's look come from every frame, kept or not.)
        thumb(cam, f);
        look(cam, f, meta.inHand);
        if (!keepEvery || meta.n % keepEvery !== 0) { f.close(); cam.q.drop(meta, Q.DROP.gaveWay); continue; }
        if (!cam.gate.keep(meta.inHand)) { f.close(); cam.q.drop(meta, Q.DROP.still); continue; }
        if (!cam.q.offer(meta)) { f.close(); continue; }
        // (A camera that changes its size mid-session: the encoder follows, from a keyframe.)
        if (meta.w !== cam.cfgW || meta.h !== cam.cfgH) {
            const conf = { ...cam.conf, codec: Q.codecFor(meta.w, meta.h, cam.fps), width: meta.w, height: meta.h };
            cam.encoder.configure(conf);
            Object.assign(cam, { conf, codec: conf.codec, cfgW: meta.w, cfgH: meta.h, forceKey: true });
        }
        const keyEvery = cam.gate.on && cam.gate.still ? cfg.keyEveryUs * STILL_KEY_TIMES : cfg.keyEveryUs;
        const key = cam.forceKey || cam.lastKey === null || f.timestamp - cam.lastKey >= keyEvery || f.timestamp < cam.lastKey;
        if (key) { cam.lastKey = f.timestamp; cam.forceKey = false; }
        try {
            const tn = performance.now();
            if (cam.lastEnc) cam.gapMs = tn - cam.lastEnc;
            cam.lastEnc = tn;
            cam.encAt.set(f.timestamp, tn);
            cam.encoder.encode(f, { keyFrame: key });
        } catch (e) {
            f.close();
            endCam(cam, `encoder: ${say(e)}`);
            continue;
        }
        f.close();
    }
}

/**
 * What the watch on a camera's pace said (vtuberCapturePace.js), done and told to main. Only the exposure is asked for, so the size and
 * the rate stay as opened. Never waits: the pump goes on.
 */
function setPace(cam, p) {
    const tell = (exposure) => { if (!stopping && !cam.dead) send({ type: 'pace', k: cam.k, rate: p.rate, slow: p.slow, exposure }); };
    if (!p.act) { tell(null); return; }
    const ask = (c) => cam.track.applyConstraints({ advanced: [c] });
    if (p.act === 'back') { exposureBack(cam).then(() => tell('back'), () => tell('back failed')); return; }
    const caps = cam.track.getCapabilities ? cam.track.getCapabilities() : {}, time = P.exposureFor(cam.fps, caps);
    if (time === null) { cam.pace.set(false); tell('not offered'); return; }
    // (What it had, for `exposureBack`: its time too where it was already set by hand, or the mode alone would leave it short.)
    const was = cam.track.getSettings();
    if (!cam.was) cam.was = was.exposureMode === 'manual' && was.exposureTime > 0 ? { exposureMode: 'manual', exposureTime: was.exposureTime } : { exposureMode: 'continuous' };
    ask({ exposureMode: 'manual', exposureTime: time }).then(() => tell('set'), () => { cam.pace.set(false); tell('refused'); });
}

/** The exposure the camera had before this session set it (nothing, if it never did). */
function exposureBack(cam) {
    const was = cam.was;
    cam.was = null;
    return was && cam.track ? cam.track.applyConstraints({ advanced: [was] }) : Promise.resolve();
}

/**
 * The card's preview (CAP-2): twice a second, the frame being recorded as a 160 px wide JPEG, to main as a copy (never a transfer list).
 * From a clone of the frame, so the encoder's own is closed as before; one at a time a camera, skipped while the last is still being made.
 */
const THUMB_W = 160, THUMB_EVERY_MS = 500;
function thumb(cam, f) {
    const now = performance.now();
    if (cam.thumbBusy || now - (cam.thumbAt || -Infinity) < THUMB_EVERY_MS || !f.displayWidth || !f.displayHeight) return;
    cam.thumbBusy = true;
    cam.thumbAt = now;
    const h = Math.max(2, Math.round((THUMB_W * f.displayHeight) / f.displayWidth));
    const copy = f.clone();
    createImageBitmap(copy, { resizeWidth: THUMB_W, resizeHeight: h, resizeQuality: 'low' })
        .then((bmp) => {
            copy.close(); // (the camera's frame back to its pool at once)
            if (!cam.thumbCanvas || cam.thumbCanvas.height !== h) cam.thumbCanvas = new OffscreenCanvas(THUMB_W, h);
            cam.thumbCanvas.getContext('2d').drawImage(bmp, 0, 0);
            bmp.close();
            return cam.thumbCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.6 });
        })
        .then((blob) => blob.arrayBuffer())
        .then((data) => { if (!stopping && !cam.dead) send({ type: 'thumb', k: cam.k, data }); })
        .catch(() => { /* no preview this time */ })
        .finally(() => { copy.close(); cam.thumbBusy = false; });
}

/**
 * The gate's look (CAP-R): five times a second, the frame at 64x36 (its luma), from a clone, one at a time a camera. 'medium' scaling
 * averages the picture down (mipmaps), so a camera's pixel noise doesn't read as motion.
 */
function look(cam, f, t) {
    const now = performance.now();
    if (cam.gateBusy || now - (cam.gateAt || -Infinity) < G.GATE.everyMs || !f.displayWidth || !f.displayHeight) return;
    cam.gateBusy = true;
    cam.gateAt = now;
    const copy = f.clone();
    createImageBitmap(copy, { resizeWidth: G.GATE.w, resizeHeight: G.GATE.h, resizeQuality: 'medium' })
        .then((bmp) => {
            copy.close();
            if (!cam.gateCx) cam.gateCx = new OffscreenCanvas(G.GATE.w, G.GATE.h).getContext('2d', { willReadFrequently: true });
            cam.gateCx.drawImage(bmp, 0, 0);
            bmp.close();
            const ev = cam.gate.sample(t, G.lumaOf(cam.gateCx.getImageData(0, 0, G.GATE.w, G.GATE.h).data));
            if (ev && !stopping && !cam.dead) send({ type: 'still', k: cam.k, what: ev.type, start: ev.start, end: ev.type === 'end' ? ev.end : null });
        })
        .catch(() => { /* no look this time */ })
        .finally(() => { copy.close(); cam.gateBusy = false; });
}

/**
 * The encoders' load, to main four times a second (CAP-R's early sign): the camera furthest behind, as the longest a frame waited in its
 * encoder since the last report (or one still waiting) against its frame time, and the most frames any camera has in its encoder.
 */
function loadReport() {
    const now = performance.now();
    let worst = null, inFlight = 0;
    for (const cam of cams) {
        if (cam.dead || !cam.encoder || cam.encoder.state !== 'configured') continue;
        let w = cam.encMax;
        for (const at of cam.encAt.values()) { w = Math.max(w, now - at); break; } // (the oldest still in)
        cam.encMax = 0;
        // (Against the frames' real pace into the encoder: the give-way's every 2nd or 4th, the still gate's one a second, or none, where
        // an encoder that holds a frame until the next one would otherwise read as behind for good.)
        const periodMs = Math.max(1000 / (cam.fps || 30), cam.gapMs || 0, cam.lastEnc ? now - cam.lastEnc : 0);
        if (!worst || w / periodMs > worst.encMs / worst.periodMs) worst = { encMs: w, periodMs };
        inFlight = Math.max(inFlight, cam.q.inFlight);
    }
    if (worst && !stopping) send({ type: 'load', encMs: Math.round(worst.encMs * 10) / 10, periodMs: Math.round(worst.periodMs * 1000) / 1000, inFlight });
}

/** A camera that can't go on (gone, or its encoder failed): what it held goes out as dropped; the others go on. */
function endCam(cam, why) {
    if (cam.dead) return;
    cam.dead = true;
    cam.encAt.clear();
    cam.q.flush(Q.DROP.encoder);
    try { if (cam.encoder && cam.encoder.state !== 'closed') cam.encoder.close(); } catch { /* closed */ }
    if (cam.track) cam.track.stop();
    if (cam.standin) cam.standin.stop();
    send({ type: 'ended', k: cam.k, why });
}

async function stopAll() {
    if (stopping) return;
    stopping = true;
    clearInterval(loadTimer);
    await Promise.all(cams.map(async (cam) => {
        // (A stand-in's last frames read before its pump stops.)
        // (A stand-in's frames already handed over reach the pump before its track ends: until each is read, 500 ms at most.)
        if (cam.standin) {
            cam.standin.stop(true);
            const t0 = performance.now();
            while (cam.n < cam.standin.made() && performance.now() - t0 < 500) await new Promise((r) => setTimeout(r, 4));
        }
        if (cam.reader) await cam.reader.cancel().catch(() => {});
        // (Its own exposure back, so the next program to open it doesn't find a dark picture; a stuck driver never holds up the stop.)
        if (cam.was && !cam.dead) await Promise.race([exposureBack(cam).catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
        if (cam.track) cam.track.stop();
        if (cam.standin) cam.standin.stop();
        if (!cam.dead && cam.encoder && cam.encoder.state === 'configured') await cam.encoder.flush().catch(() => {});
        cam.q.flush(Q.DROP.stop);
        try { if (cam.encoder && cam.encoder.state !== 'closed') cam.encoder.close(); } catch { /* closed */ }
    }));
    send({ type: 'stopped', standins: cams.filter((c) => c.standin).map((c) => ({ k: c.k, made: c.standin.made(), drawMs: c.standin.drawMs(), floorMs: c.standin.floorMs() })), orphans: cams.reduce((a, c) => a + c.q.orphans, 0) });
}

/* ---- The stand-in camera (test mode only: main passes `standin` only to a check) ------------------------------------------------------ */

/**
 * A camera made here (MediaStreamTrackGenerator): frame i is handed over near start + i/fps + `offsetMs` + a random 0-`jitterMs`, and its
 * exposure is that hand-over less `offsetMs` and its jitter, its timestamp on a clock of its own (µs from `base` at its first exposure), and its picture barcoded with its exposure
 * time on this window's clock and its count (vtuberCaptureQueue.barcodeBytes). The check reads the barcode back from the file.
 */
function makeStandIn(k, o) {
    const W = o.width || 1920, H = o.height || 1080, period = 1000 / o.fps;
    const track = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = track.writable.getWriter();
    const canvas = new OffscreenCanvas(W, H);
    const cx = canvas.getContext('2d', { alpha: false });
    // (A busy picture that moves, so the encoder works at its bitrate as on a real camera: 8 px blocks of noise, shifted each frame.)
    const tile = new OffscreenCanvas(256, 256), tx = tile.getContext('2d');
    const img = tx.createImageData(256, 256);
    for (let by = 0; by < 32; by += 1) for (let bx = 0; bx < 32; bx += 1) {
        const v = Math.floor(Math.random() * 256);
        for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) { const p = ((by * 8 + y) * 256 + bx * 8 + x) * 4; img.data[p] = v; img.data[p + 1] = (v * 3) & 255; img.data[p + 2] = 255 - v; img.data[p + 3] = 255; }
    }
    tx.putImageData(img, 0, 0);
    const pattern = cx.createPattern(tile, 'repeat');
    const info = { fps: o.fps, offsetMs: o.offsetMs, jitterMs: o.jitterMs, zeroUs: 0, base: (k + 1) * 1e9, width: W, height: H };
    const { cells, cellPx, heightPx } = Q.BARCODE;
    let start = 0, i = 0, timer = null, stopped = false, next = 0, jit = 0, drawMs = 0, lastE = -Infinity, floorMs = Infinity;
    const handedAt = new Map();
    let closed = false;
    const due = (j) => { jit = Math.random() * o.jitterMs; return start + j * period + o.offsetMs + jit; };
    // (The picture first, the barcode last: the time it carries is taken after the slow part, just before the frame is handed over.)
    const drawPicture = (count) => {
        const t = performance.now();
        cx.setTransform(1, 0, 0, 1, (count * 5) % 256, (count * 3) % 256);
        cx.fillStyle = pattern;
        cx.fillRect(-256, heightPx - 256, W + 256, H + 256);
        cx.setTransform(1, 0, 0, 1, 0, 0);
        drawMs += performance.now() - t;
    };
    const drawBarcode = (eUs, count) => {
        const bytes = Q.barcodeBytes(eUs, count);
        for (let c = 0; c < cells; c += 1) {
            cx.fillStyle = (bytes[c >> 3] >> (c & 7)) & 1 ? '#000' : '#fff';
            cx.fillRect(c * cellPx, 0, cellPx, heightPx);
        }
    };
    const tick = () => {
        if (stopped) return;
        while (performance.now() >= next) {
            drawPicture(i);
            // Its exposure is set from the moment it's handed over: exactly offsetMs + its jitter before now, so a late timer here isn't
            // counted as the camera's delay (a real camera's exposure time comes from the camera, whenever the frame arrives).
            const asIs = performance.now() - o.offsetMs - jit;
            const e = Math.max(asIs, lastE + period / 2);
            lastE = e;
            const eUs = Math.round(e * 1000);
            drawBarcode(eUs, i);
            const ts = eUs - info.zeroUs + info.base;
            const vf = new VideoFrame(canvas, { timestamp: ts });
            // (Its hand-over without the jitter it was given: the least delay from there to in hand (the barcode, the frame's making,
            // Chrome's delivery) is the stand-in's own constant delay, which the check's truth adds like the offset.)
            // (Not a frame whose exposure was moved on, its tick so late it came on the heels of the last: its hand-over isn't that.)
            if (e === asIs) handedAt.set(ts, performance.timeOrigin + e + o.offsetMs + jit);
            if (handedAt.size > 256) handedAt.delete(handedAt.keys().next().value);
            writer.write(vf).then(() => vf.close(), () => vf.close());
            i += 1;
            next = due(i);
        }
        timer = setTimeout(tick, Math.max(0, next - performance.now()));
    };
    return {
        track, info,
        made: () => i,
        drawMs: () => drawMs,
        /** Its frame of timestamp `ts` is in hand at `inHand`: the least delay from hand-over to in hand so far is Chrome's floor. */
        inHand(ts, at) {
            const w = handedAt.get(ts);
            if (w === undefined) return;
            handedAt.delete(ts);
            floorMs = Math.min(floorMs, at - w);
        },
        floorMs: () => (Number.isFinite(floorMs) ? floorMs : null),
        /** Its first frame in 50 ms, once its pump reads (main has its `info` by then: zeroUs is fixed here, before any frame). */
        begin() {
            if (start || stopped) return;
            start = performance.now() + 50;
            info.zeroUs = Math.round(start * 1000);
            send({ type: 'standin', k, zeroUs: info.zeroUs });
            next = due(0);
            timer = setTimeout(tick, Math.max(0, next - performance.now()));
        },
        /** No more frames; `keepOpen` leaves its track open, so the frames already handed over still reach the pump (the track's end drops them). */
        stop(keepOpen) {
            if (!stopped) { stopped = true; clearTimeout(timer); }
            if (!keepOpen && !closed) { closed = true; writer.close().catch(() => {}); }
        },
    };
}
