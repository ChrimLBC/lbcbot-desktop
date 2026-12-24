/**
 * The offline reader's hidden page (tools/capture-read.js starts it, one a part): decode by the index, read every frame with the shipped
 * trackers, write the readings. Or, with --follow, read only the squares that follow the hands and the head. Or the bitrate check: the same
 * frames read before and after the capture window's encoder at each rate.
 */
const nodeRequire = globalThis.require;
const fs = nodeRequire('fs');
const path = nodeRequire('path');
const zlib = nodeRequire('zlib');
const { ipcRenderer } = nodeRequire('electron');

const arg = process.argv.find((a) => a.startsWith('--capread='));
// (The job comes in a file main wrote (0600) and removes: a long job on the command line overflowed the renderer's start-up.)
const job = JSON.parse(fs.readFileSync(arg.slice('--capread='.length), 'utf8'));
const ROOT = job.root;
const L = nodeRequire(path.join(ROOT, 'tools/captureReadLib.js'));
const W = nodeRequire(path.join(ROOT, 'tools/captureFollow.js'));
const { parseIndex } = nodeRequire(path.join(ROOT, 'src/main/vtuberCapture.js'));
const { frameOut } = nodeRequire(path.join(ROOT, 'src/main/vtuberRecord.js'));
const Q = nodeRequire(path.join(ROOT, 'src/renderer/vtuberCaptureQueue.js'));
const G = nodeRequire(path.join(ROOT, 'src/renderer/vtuberCaptureGate.js'));
/** While a camera is still (gate on), a keyframe this many times less often (renderer/vtuberCapture.js's STILL_KEY_TIMES). */
const STILL_KEY_TIMES = 10;

const send = (m) => ipcRenderer.send('capread', m);
/** The Pose model's bytes: the shipped lite one, or the file --pose-model gave (main's `poseFile`, an offline reading only). */
const poseBytes = (bytes) => (job.poseFile ? new Uint8Array(fs.readFileSync(job.poseFile)) : bytes(L.MODEL_FILES.pose));
const yieldNow = () => new Promise((r) => setTimeout(r, 0));

async function makeTracker(delegate) {
    const { makeFaceTracker } = await import(new URL('../src/shared/tracker/faceTracker.js', location.href).href);
    const vision = await import(new URL('../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs', location.href).href);
    const wasm = new URL('../node_modules/@mediapipe/tasks-vision/wasm', location.href).href;
    const bytes = (f) => new Uint8Array(fs.readFileSync(path.join(ROOT, 'src/assets/vtuber', f)));
    // (As the VTuber page makes it with Arms and Hands on: the same options, the models as bytes (a page on file:// can't fetch).)
    const t = await makeFaceTracker({ vision, wasm, model: bytes(L.MODEL_FILES.face), delegate, moods: 'none', pose: poseBytes(bytes), hands: bytes(L.MODEL_FILES.hands) });
    t.reads = { arms: true, hands: true, gpu: delegate === 'GPU' };
    return t;
}

/** The encoded chunks of a camera, in index order: { row, i, data } for each kept row (main's rows: a dropped row has no video). */
function* chunksOf(dir, video, rows, from = 0, to = rows.length) {
    const fd = fs.openSync(path.join(dir, video), 'r');
    try {
        for (let i = from; i < to; i += 1) {
            const r = rows[i];
            if (r.dropped || !(r.size > 0)) continue;
            const data = Buffer.allocUnsafe(r.size);
            if (fs.readSync(fd, data, 0, r.size, r.offset) !== r.size) throw new Error(`short read at row ${r.n}`);
            yield { row: r, i, data };
        }
    } finally { fs.closeSync(fd); }
}

/** A decoder fed from `chunks`, each frame handed to `onFrame` (awaited, in order), never more than a few frames ahead. */
async function decodeAll(codec, chunks, onFrame) {
    const ready = [];
    let error = null, wake = null;
    const dec = new VideoDecoder({ output: (vf) => { ready.push(vf); if (wake) { wake(); wake = null; } }, error: (e) => { error = e; if (wake) { wake(); wake = null; } } });
    dec.configure({ codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
    const drain = async () => { while (ready.length) await onFrame(ready.shift()); };
    for (const c of chunks) {
        if (error) throw error;
        dec.decode(new EncodedVideoChunk({ type: c.row.key ? 'key' : 'delta', timestamp: c.row.ts, data: c.data }));
        await drain();
        // (Held to a few frames in flight: the decoder runs while the tracker reads the frame before.)
        for (let spin = 0; dec.decodeQueueSize > 3 && spin < 2000; spin += 1) { await new Promise((r) => { wake = r; setTimeout(r, 5); }); await drain(); }
    }
    await dec.flush();
    await drain();
    dec.close();
    if (error) throw error;
}

function gzLines(file) {
    const fd = fs.openSync(file, 'wx', 0o600);
    const out = fs.createWriteStream(null, { fd });
    const gz = zlib.createGzip({ level: 6 });
    gz.pipe(out);
    // (A full disk ends the file, and with it whoever waits for room in it.)
    const done = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); gz.on('error', reject); });
    done.catch(() => {});
    let bytesIn = 0;
    return {
        async line(o) { const s = `${JSON.stringify(o)}\n`; bytesIn += s.length; if (!gz.write(s)) await Promise.race([new Promise((r) => { gz.once('drain', r); }), done]); },
        async close() { gz.end(); await done; return { bytesIn, bytes: fs.statSync(file).size }; },
    };
}

/* ---- Read a camera ------------------------------------------------------------------------------------------------------------------ */

async function readCamera() {
    const { readingOf } = await import(new URL('../src/renderer/vtuberReading.js', location.href).href);
    const rows = parseIndex(fs.readFileSync(path.join(job.dir, job.index), 'utf8'));
    const times = L.sessionTimes(rows);
    const t = await makeTracker(job.build.delegate);
    // (A part of the camera: rows [from, to) written, read from `warm` (a keyframe a little before `from`) so the tracker has settled by `from`.)
    const from = job.from || 0, to = job.to == null ? rows.length : job.to, warm = job.warm == null ? from : job.warm;
    const file = path.join(job.out, `cam-${job.k}.part-${job.part || 0}.jsonl.gz`);
    const w = gzLines(file);
    if (!job.part) await w.line(L.readHeader({ id: job.build.id, reader: job.build, session: job.session, camera: { k: job.k, codec: job.codec, video: job.video, index: job.index, front: job.front } }));
    const memo = { namesSent: '' };
    let names = null;
    const entries = [];
    const s = { k: job.k, rows: rows.length, frames: 0, read: 0, face: 0, pose: 0, handsAny: 0, hands2: 0, errors: 0, readMs: [], first: null, last: null };
    const t0 = performance.now();
    let lastSaid = t0;
    const byTs = new Map();
    const chunks = (function* () { for (const c of chunksOf(job.dir, job.video, rows, warm, to)) { byTs.set(c.row.ts, c.i); yield c; } }());
    await decodeAll(job.codec, chunks, async (vf) => {
        const i = byTs.get(vf.timestamp);
        byTs.delete(vf.timestamp);
        const row = rows[i], at = times[i] ? times[i].session : NaN;
        const r0 = performance.now();
        let f = null, ok = true;
        try { f = t.read(vf); } catch { ok = false; s.errors += 1; }
        const readMs = performance.now() - r0;
        let rec;
        try { rec = readingOf(ok ? t : null, vf, at, readMs, f, { n: row.n, smile: false, memo }); } finally { vf.close(); }
        if (i < from) { memo.namesSent = ''; return; } // (the warm-up: read, not written)
        rec.t[0] = at; rec.t[1] = row.ts / 1000; rec.t[2] = row.wall;
        s.frames += 1;
        s.readMs.push(readMs);
        if (rec.st[0]) s.face += 1;
        if (rec.p) s.pose += 1;
        if (rec.h) { s.handsAny += 1; if (rec.h.length > 128) s.hands2 += 1; }
        if (ok) s.read += 1;
        if (s.first == null) s.first = at;
        s.last = at;
        if (rec.names) { names = rec.names; await w.line({ ev: 'names', at, names }); }
        const entry = { n: row.n, at, t: rec.t, st: rec.st, g: rec.g, fr: rec.fr, p: rec.p, h: rec.h, result: 'read', frame: f || null };
        await w.line({ ...frameOut(entry, names ? names.length : -1), row: row.n, inHand: row.inHand });
        if (job.front) entries.push(entry);
        const now = performance.now();
        if (now - lastSaid > 5000) { lastSaid = now; send({ type: 'progress', k: job.k, frames: s.frames, speed: Math.round(((s.last - s.first) / (now - t0)) * 100) / 100 }); }
    });
    const wallMs = performance.now() - t0;
    const written = await w.close();
    t.close();
    const sorted = s.readMs.sort((a, b) => a - b);
    const videoS = s.frames > 1 ? (s.last - s.first) / 1000 : 0;
    const stats = {
        k: job.k, rows: s.rows, frames: s.frames, read: s.read, errors: s.errors, face: s.face, pose: s.pose, handsAny: s.handsAny, hands2: s.hands2,
        videoS: Math.round(videoS * 100) / 100, wallS: Math.round(wallMs) / 1000, speed: Math.round((videoS / (wallMs / 1000)) * 100) / 100,
        fps: Math.round((s.frames / (wallMs / 1000)) * 10) / 10,
        readMs: { p50: Math.round(L.quantile(sorted, 0.5) * 10) / 10, p95: Math.round(L.quantile(sorted, 0.95) * 10) / 10 },
        file: path.basename(file), bytes: written.bytes, startMs: performance.timeOrigin + t0, endMs: performance.timeOrigin + t0 + wallMs, readSum: s.readMs.reduce((a, b) => a + b, 0),
    };
    send({ type: 'done', stats, entries: job.front ? entries : null, names });
}

/* ---- Read the squares that follow the hands and the head (--follow) ------------------------------------------------------------------- */

const r6 = (x) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null);
const xyz = (list) => list.map((q) => [r6(q.x), r6(q.y), r6(q.z)]);

/**
 * A part of a camera read from its squares (captureFollow.js planSquares, main's file `job.squares`): the shipped hand model twice (a
 * square a hand, each following its own from picture to picture) and the face model once, no body. A line a picture: { row, readMs, l, r, face },
 * the points across the square; main sides them and joins them to the whole-picture reading.
 */
async function readSquares() {
    const { landmarkerOptions, handOptions } = await import(new URL('../src/shared/tracker/faceTracker.js', location.href).href);
    const { lipGapOf, faceBoxOf } = await import(new URL('../src/shared/tracker/faceFrame.js', location.href).href);
    const vision = await import(new URL('../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs', location.href).href);
    const fileset = await vision.FilesetResolver.forVisionTasks(new URL('../node_modules/@mediapipe/tasks-vision/wasm', location.href).href);
    const bytes = (f) => new Uint8Array(fs.readFileSync(path.join(ROOT, 'src/assets/vtuber', f)));
    const hand = () => vision.HandLandmarker.createFromOptions(fileset, handOptions(bytes(L.MODEL_FILES.hands), job.build.delegate));
    const readers = { l: await hand(), r: await hand(), head: await vision.FaceLandmarker.createFromOptions(fileset, landmarkerOptions(bytes(L.MODEL_FILES.face), job.build.delegate)) };
    const rows = parseIndex(fs.readFileSync(path.join(job.dir, job.index), 'utf8')), plan = new Map(JSON.parse(fs.readFileSync(job.squares, 'utf8')));
    const views = {};
    for (const s of ['l', 'r', 'head']) views[s] = new OffscreenCanvas(8, 8).getContext('2d', { alpha: false });
    /** The square of `s` cut from the picture, 1:1. */
    const cut = (vf, s, sq) => {
        const cx = views[s], side = sq[2];
        if (cx.canvas.width !== side) { cx.canvas.width = side; cx.canvas.height = side; }
        cx.imageSmoothingEnabled = false;
        for (const d of W.drawsOf(sq, vf.displayWidth, vf.displayHeight)) cx.drawImage(vf, ...d);
        return cx.canvas;
    };
    const handsIn = (r) => r.landmarks.map((img, j) => {
        const c = r.handedness && r.handedness[j] && r.handedness[j][0];
        return { img: xyz(img), world: r.worldLandmarks && r.worldLandmarks[j] ? xyz(r.worldLandmarks[j]) : null, label: c && c.categoryName === 'Right' ? 'Right' : 'Left', score: c ? r6(c.score) : null };
    });
    const w = gzLines(path.join(job.out, `cam-${job.k}.part-${job.part || 0}.jsonl.gz`));
    const s = { frames: 0, errors: 0, readSum: 0, first: null, last: null }, byTs = new Map(), t0 = performance.now();
    let lastSaid = t0, base = null, clock = 0, namesSent = '';
    const chunks = (function* () { for (const c of chunksOf(job.dir, job.video, rows, job.warm, job.to)) { byTs.set(c.row.ts, c.i); yield c; } }());
    await decodeAll(job.codec, chunks, async (vf) => {
        const i = byTs.get(vf.timestamp), row = rows[i], sq = plan.get(row.n);
        byTs.delete(vf.timestamp);
        // (The models' clock only goes forward: the camera's own time from the first picture, carried on where a camera opened again steps back.)
        if (base == null || vf.timestamp / 1000 - base <= clock) base = vf.timestamp / 1000 - clock - (base == null ? 1 : 33);
        clock = vf.timestamp / 1000 - base;
        const r0 = performance.now(), got = { row: row.n, readMs: 0, l: null, r: null, face: null };
        try {
            for (const k of ['l', 'r']) if (sq && sq[k]) got[k] = handsIn(readers[k].detectForVideo(cut(vf, k, sq[k]), clock));
            if (sq && sq.head) {
                const f = readers.head.detectForVideo(cut(vf, 'head', sq.head), clock);
                const cats = f.faceBlendshapes && f.faceBlendshapes[0] && f.faceBlendshapes[0].categories, m = f.facialTransformationMatrixes && f.facialTransformationMatrixes[0], lm = f.faceLandmarks && f.faceLandmarks[0];
                if (cats && m && lm) {
                    const names = cats.map((c) => c.categoryName), key = names.join(','), box = faceBoxOf(lm);
                    if (i >= job.from && key !== namesSent) { namesSent = key; await w.line({ ev: 'names', names }); }
                    got.face = { s: cats.map((c) => r6(c.score)), m: Array.from(m.data, r6), lip: r6(lipGapOf(lm, 1)), box: box ? Array.from(box, r6) : null };
                }
            }
        } catch { got.err = 1; got.l = null; got.r = null; got.face = null; } finally { vf.close(); }
        got.readMs = Math.round((performance.now() - r0) * 1000) / 1000;
        if (i < job.from) return; // (the warm-up: read, not written)
        s.frames += 1; s.readSum += got.readMs;
        if (got.err) s.errors += 1;
        await w.line(got);
        if (s.first == null) s.first = row.ts;
        s.last = row.ts;
        const now = performance.now();
        if (now - lastSaid > 5000) { lastSaid = now; send({ type: 'progress', k: job.k, frames: s.frames, speed: Math.round(((s.last - s.first) / 1000 / (now - t0)) * 100) / 100 }); }
    });
    await w.close();
    for (const m of Object.values(readers)) m.close();
    send({ type: 'done', stats: { k: job.k, part: job.part, frames: s.frames, errors: s.errors, readSum: s.readSum, file: `cam-${job.k}.part-${job.part || 0}.jsonl.gz`,
        startMs: performance.timeOrigin + t0, endMs: performance.timeOrigin + performance.now() } });
}

/* ---- The bitrate check -------------------------------------------------------------------------------------------------------------- */

/** The originals: { timestamp, frame } in order, 1920×1080, from a recorded camera (decoded) or a y4m (letterboxed into 1920×1080). */
async function originals(src, seconds, onFrame) {
    if (src.kind === 'h264') {
        const first = src.rows[0].ts, rows = src.rows.filter((r) => r.ts - first < seconds * 1e6);
        await decodeAll(src.codec, chunksOf(src.dir, src.video, rows), onFrame);
        return src.fps || 30;
    }
    const fd = fs.openSync(src.file, 'r');
    const head = Buffer.alloc(256);
    fs.readSync(fd, head, 0, 256, 0);
    const nl = head.indexOf(10);
    const tokens = head.slice(0, nl).toString().split(' ');
    const W = Number(tokens.find((x) => x[0] === 'W').slice(1)), H = Number(tokens.find((x) => x[0] === 'H').slice(1));
    const [fn, fdn] = (tokens.find((x) => x[0] === 'F') || 'F30:1').slice(1).split(':').map(Number);
    const fps = fn / fdn, size = W * H * 1.5;
    const canvas = new OffscreenCanvas(1920, 1080), ctx = canvas.getContext('2d');
    const dw = Math.round(1080 * (W / H)), dx = Math.round((1920 - dw) / 2);
    let pos = nl + 1;
    const buf = Buffer.alloc(size), line = Buffer.alloc(64);
    for (let i = 0; i < seconds * fps; i += 1) {
        if (fs.readSync(fd, line, 0, 64, pos) < 6) break;
        const e = line.indexOf(10);
        pos += e + 1;
        if (fs.readSync(fd, buf, 0, size, pos) !== size) break;
        pos += size;
        const ts = Math.round((i * 1e6) / fps);
        const raw = new VideoFrame(buf, { format: 'I420', codedWidth: W, codedHeight: H, timestamp: ts });
        ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, 1920, 1080);
        ctx.drawImage(raw, dx, 0, dw, 1080);
        raw.close();
        await onFrame(new VideoFrame(canvas, { timestamp: ts }));
    }
    fs.closeSync(fd);
    return fps;
}

/**
 * --hold: the source paused at `at` s for `seconds` s (a still camera), each held frame the paused picture with fresh noise like a
 * sensor's (about normal, sd `noise` of 255 a channel, from a table at a random place a frame); the frames after it come that much later.
 */
function withHold(hold, fps, onFrame, heldTs) {
    if (!hold) return onFrame;
    const N = (1 << 20) + 7, table = new Int8Array(N);
    for (let i = 0; i < N; i += 1) table[i] = Math.round((Math.random() + Math.random() + Math.random() - 1.5) * 2 * hold.noise);
    const shift = Math.round(hold.seconds * 1e6), cv = new OffscreenCanvas(16, 16);
    let done = false;
    const later = (vf) => { const out = new VideoFrame(vf, { timestamp: vf.timestamp + shift }); vf.close(); return onFrame(out); };
    return async (vf) => {
        if (done) return later(vf);
        if (vf.timestamp < hold.at * 1e6) return onFrame(vf);
        done = true;
        const W = vf.displayWidth, H = vf.displayHeight;
        cv.width = W; cv.height = H;
        const c = cv.getContext('2d', { willReadFrequently: true });
        c.drawImage(vf, 0, 0);
        const base = c.getImageData(0, 0, W, H).data;
        for (let i = 0, n = Math.round(hold.seconds * fps); i < n; i += 1) {
            const img = new ImageData(new Uint8ClampedArray(base), W, H), d = img.data;
            for (let p = 0, o = (Math.random() * N) | 0; p < d.length; p += 1) {
                if ((p & 3) === 3) continue;
                d[p] += table[o];
                o = o + 1 === N ? 0 : o + 1;
            }
            c.putImageData(img, 0, 0);
            const ts = vf.timestamp + Math.round((i * 1e6) / fps);
            heldTs.add(ts);
            await onFrame(new VideoFrame(cv, { timestamp: ts }));
        }
        return later(vf);
    };
}

/**
 * The tracker's pose and hand models as it makes them (its own options), but in IMAGE mode: each frame read on its own, with no tracking
 * from the frame before and no smoothing, so two readings of one frame differ only by its picture. One reads every lane (it keeps no state).
 */
async function makeStill(delegate) {
    const T = await import(new URL('../src/shared/tracker/faceTracker.js', location.href).href);
    const vision = await import(new URL('../node_modules/@mediapipe/tasks-vision/vision_bundle.mjs', location.href).href);
    const fileset = await vision.FilesetResolver.forVisionTasks(new URL('../node_modules/@mediapipe/tasks-vision/wasm', location.href).href);
    const bytes = (f) => new Uint8Array(fs.readFileSync(path.join(ROOT, 'src/assets/vtuber', f)));
    const pose = await vision.PoseLandmarker.createFromOptions(fileset, { ...T.poseOptions(poseBytes(bytes), delegate), runningMode: 'IMAGE' });
    const hands = await vision.HandLandmarker.createFromOptions(fileset, { ...T.handOptions(bytes(L.MODEL_FILES.hands), delegate), runningMode: 'IMAGE' });
    return { read: (vf) => L.jointsOfResults(pose.detect(vf), hands.detect(vf), vf.displayWidth, vf.displayHeight) };
}

async function bitrateCheck() {
    // (Still: each frame on its own, which is what compression does to a reading. Video: the reader as it reads, where any change to a
    // picture also moves where the tracker looks next, so its numbers carry the tracker's own path as well; --video picks it.)
    const delegate = job.build.delegate;
    let joints, still = null, newLaneReader;
    // (--dot: the wand's dot finder on made frames with a known dot, before and after the encoder, instead of the trackers.)
    const dotTruth = job.dot ? JSON.parse(fs.readFileSync(job.dot, 'utf8')) : null;
    if (dotTruth) {
        const Cal = nodeRequire(path.join(ROOT, 'tools/captureCalib.js'));
        const cv = new OffscreenCanvas(16, 16);
        joints = (t, vf) => {
            const W = vf.displayWidth, H = vf.displayHeight;
            if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
            const c = cv.getContext('2d', { willReadFrequently: true });
            c.drawImage(vf, 0, 0);
            const d = c.getImageData(0, 0, W, H).data, lum = new Uint8Array(W * H);
            for (let i = 0, q = 0; q < lum.length; i += 4, q += 1) lum[q] = (77 * d[i] + 150 * d[i + 1] + 29 * d[i + 2]) >> 8;
            return Cal.findDot(lum, W, H);
        };
        newLaneReader = async () => null;
    } else if (job.video) {
        const { readingOf } = await import(new URL('../src/renderer/vtuberReading.js', location.href).href);
        joints = (t, vf) => {
            let f = null;
            try { f = t.read(vf); } catch { return null; }
            return L.jointsOf(readingOf(t, vf, 0, 0, f, { n: 0, smile: false, memo: { namesSent: '' } }), vf.displayWidth, vf.displayHeight);
        };
        newLaneReader = () => makeTracker(delegate);
    } else {
        still = await makeStill(delegate);
        joints = (t, vf) => { try { return t.read(vf); } catch { return null; } };
        newLaneReader = async () => still;
    }
    const tO = await newLaneReader();
    let floor = [], touch = [];
    // (The models' own floor: a frame with -1, 0 or +1 of 255 added at random to each channel, a change no one can see, read against
    // the same frame through the same canvas untouched, so only the touch differs.)
    const touchCanvas = still && job.touch ? new OffscreenCanvas(16, 16) : null;
    const touchPair = (vf) => {
        const W = vf.displayWidth, H = vf.displayHeight;
        if (touchCanvas.width !== W) { touchCanvas.width = W; touchCanvas.height = H; }
        const c = touchCanvas.getContext('2d', { willReadFrequently: true });
        c.drawImage(vf, 0, 0);
        const img = c.getImageData(0, 0, W, H), d = img.data;
        const ref = new VideoFrame(touchCanvas, { timestamp: vf.timestamp });
        for (let i = 0; i < d.length; i += 4) { d[i] += ((Math.random() * 3) | 0) - 1; d[i + 1] += ((Math.random() * 3) | 0) - 1; d[i + 2] += ((Math.random() * 3) | 0) - 1; }
        c.putImageData(img, 0, 0);
        return [ref, new VideoFrame(touchCanvas, { timestamp: vf.timestamp })];
    };
    // (--gate: stream mode's motion gate as the capture window runs it (its look five times a second at 64x36, 'medium' scaling): only
    // the frames it keeps are encoded, read and compared. `stillTs`: the frames it kept while the camera was still, scored apart too.)
    const gate = job.gate ? G.makeGate({ on: true }) : null;
    const gateCx = gate ? new OffscreenCanvas(G.GATE.w, G.GATE.h).getContext('2d', { willReadFrequently: true }) : null;
    const stillTs = new Set();
    // (--hold: the held frames, scored apart (kept densely, or sparsely while still), with the floor on them alone.)
    const heldTs = new Set(), touchHeld = [];
    let gateAt = -Infinity, total = 0, stillFrames = 0;
    const lanes = [];
    for (const bitrate of job.rates) {
        const lane = { bitrate, t: await newLaneReader(), got: new Map(), lastKey: -Infinity, enc: null, dec: null, error: null, chunks: 0, bytes: 0, stillBytes: 0 };
        lane.dec = new VideoDecoder({ output: (vf) => { lane.got.set(vf.timestamp, joints(lane.t, vf)); vf.close(); }, error: (e) => { lane.error = e; } });
        lane.enc = new VideoEncoder({
            output: (chunk, meta) => {
                if (meta && meta.decoderConfig && lane.dec.state === 'unconfigured') lane.dec.configure({ codec: meta.decoderConfig.codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
                lane.chunks += 1; lane.bytes += chunk.byteLength;
                if (stillTs.has(chunk.timestamp)) lane.stillBytes += chunk.byteLength;
                lane.dec.decode(chunk);
            },
            error: (e) => { lane.error = e; },
        });
        lanes.push(lane);
    }
    const before = new Map();
    let configured = false, frames = 0, w = 0, h = 0;
    const fps = await originals(job.src, job.seconds, withHold(job.hold, job.src.fps || 30, async (vf) => {
        if (!configured) {
            w = vf.displayWidth; h = vf.displayHeight;
            // (--codec hevc, measured only: Main profile, level 4.1, Annex B as the H.264 is.)
            const codec = job.codec === 'hevc' ? { codec: 'hvc1.1.6.L123.B0', hevc: { format: 'annexb' } } : { codec: Q.codecFor(w, h, job.src.fps || 30), avc: { format: 'annexb' } };
            for (const lane of lanes) {
                // (The capture window's settings (renderer/vtuberCapture.js configure), at this lane's rate.)
                const base = { ...codec, width: w, height: h, bitrate: lane.bitrate, framerate: job.src.fps || 30, latencyMode: job.latency || 'quality', ...(job.bitrateMode ? { bitrateMode: job.bitrateMode } : {}) };
                // (job.src.fps: the session's camera rate, or the y4m header's, which main reads.)
                let conf = { ...base, hardwareAcceleration: 'prefer-hardware' };
                lane.support = { preferHardware: (await VideoEncoder.isConfigSupported(conf)).supported };
                if (!lane.support.preferHardware) {
                    conf = { ...base, hardwareAcceleration: 'no-preference' };
                    lane.support.any = (await VideoEncoder.isConfigSupported(conf)).supported;
                }
                lane.enc.configure(conf);
                lane.conf = conf;
            }
            configured = true;
        }
        total += 1;
        if (gate) {
            const t = vf.timestamp / 1000;
            if (t - gateAt >= G.GATE.everyMs) {
                gateAt = t;
                const bmp = await createImageBitmap(vf, { resizeWidth: G.GATE.w, resizeHeight: G.GATE.h, resizeQuality: 'medium' });
                gateCx.drawImage(bmp, 0, 0);
                bmp.close();
                gate.sample(t, G.lumaOf(gateCx.getImageData(0, 0, G.GATE.w, G.GATE.h).data));
            }
            if (gate.still) stillFrames += 1;
            if (!gate.keep(t)) { vf.close(); return; }
            if (gate.still) stillTs.add(vf.timestamp);
        }
        const a = joints(tO, vf);
        before.set(vf.timestamp, a);
        // (The floor: the first frames read twice, unencoded; in still mode it should be 0.)
        if (still && frames < 30 && a) floor = L.jointDistances(a, joints(tO, vf), floor);
        if (touchCanvas && a && frames % 2 === 0) {
            const [r, t] = touchPair(vf), x = joints(tO, r), y = joints(tO, t);
            r.close(); t.close();
            if (x && y) { L.jointDistances(x, y, touch); if (heldTs.has(vf.timestamp)) L.jointDistances(x, y, touchHeld); }
        }
        const keyEvery = gate && gate.still ? 1e6 * STILL_KEY_TIMES : 1e6;
        for (const lane of lanes) {
            if (lane.enc.state !== 'configured') continue; // (a codec this machine can't encode: the lane's error says so)
            const key = vf.timestamp - lane.lastKey >= keyEvery;
            if (key) lane.lastKey = vf.timestamp;
            lane.enc.encode(vf, { keyFrame: key });
        }
        vf.close();
        frames += 1;
        if (frames % 150 === 0) send({ type: 'progress', frames });
        for (let spin = 0; lanes.some((l) => l.enc.encodeQueueSize > 2 || l.dec.decodeQueueSize > 2) && spin < 2000; spin += 1) await new Promise((r) => setTimeout(r, 2));
    }, heldTs));
    for (const lane of lanes) { if (lane.enc.state === 'configured') await lane.enc.flush(); if (lane.dec.state === 'configured') await lane.dec.flush(); }
    const r2 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);
    if (dotTruth) {
        // (Each frame's dot against where it was drawn: before the encoder (the finder's own error) and after it at each rate.)
        const at = (ts) => dotTruth.dots[Math.round((ts * fps) / 1e6)];
        const err = (a, ts) => { const t = at(ts); return a && t ? Math.hypot(a.x - t[0], a.y - t[1]) : null; };
        const pc = (l) => ({ n: l.length, p50: r2(L.quantile(l, 0.5)), p99: r2(L.quantile(l, 0.99)), max: r2(l.length ? Math.max(...l) : null) });
        const beforeErr = [...before].map(([ts, a]) => err(a, ts)).filter((x) => x != null);
        const results = lanes.map((lane) => {
            const e = [], vsBefore = [];
            let missing = 0;
            for (const [ts, a] of before) {
                const b = lane.got.get(ts), x = err(b, ts);
                if (x == null) { missing += 1; continue; }
                e.push(x);
                if (a) vsBefore.push(Math.hypot(a.x - b.x, a.y - b.y));
            }
            return { bitrate: lane.bitrate, frames, missing, afterVsTruth: pc(e), afterVsBefore: pc(vsBefore), mbps: Math.round(((lane.bytes * 8) / (frames / fps)) / 1e4) / 100, hw: lane.conf && lane.conf.hardwareAcceleration, codec: lane.conf && lane.conf.codec, error: lane.error ? String(lane.error.message || lane.error) : null };
        });
        send({ type: 'done', result: { w, h, fps, mode: 'dot', before: pc(beforeErr), results } });
        return;
    }
    // (Mbps over the whole run: every frame's time, kept or not; without the gate `total` is `frames`.)
    const mbpsOf = (bytes, n) => (n > 0 ? Math.round(((bytes * 8) / (n / fps)) / 1e4) / 100 : null);
    const results = lanes.map((lane) => {
        const d = [], ds = [], dense = [], sparse = [];
        let compared = 0, missing = 0;
        for (const [ts, a] of before) {
            const b = lane.got.get(ts);
            if (!b || !a) { missing += 1; continue; }
            compared += 1;
            L.jointDistances(a, b, d);
            if (stillTs.has(ts)) L.jointDistances(a, b, ds);
            if (heldTs.has(ts)) L.jointDistances(a, b, stillTs.has(ts) ? sparse : dense);
        }
        return {
            bitrate: lane.bitrate, frames, compared, missing, joints: d.length, p50: r2(L.quantile(d, 0.5)), p90: r2(L.quantile(d, 0.9)), p99: r2(L.quantile(d, 0.99)),
            max: r2(d.length ? Math.max(...d) : null), mbps: mbpsOf(lane.bytes, total), hw: lane.conf && lane.conf.hardwareAcceleration,
            codec: lane.conf && lane.conf.codec, support: lane.support || null, error: lane.error ? String(lane.error.message || lane.error) : null,
            gate: gate ? {
                total, kept: frames, stillKept: stillTs.size, stillS: Math.round((stillFrames / fps) * 10) / 10, stillJoints: ds.length,
                stillP50: r2(L.quantile(ds, 0.5)), stillP99: r2(L.quantile(ds, 0.99)),
                mbpsMoving: mbpsOf(lane.bytes - lane.stillBytes, total - stillFrames), mbpsStill: mbpsOf(lane.stillBytes, stillFrames),
            } : null,
            held: heldTs.size ? {
                dense: { joints: dense.length, p50: r2(L.quantile(dense, 0.5)), p99: r2(L.quantile(dense, 0.99)) },
                sparse: { joints: sparse.length, p50: r2(L.quantile(sparse, 0.5)), p99: r2(L.quantile(sparse, 0.99)) },
            } : null,
        };
    });
    const seen = [...before.values()].filter((a) => a && a.pose).length;
    send({ type: 'done', result: { w, h, fps, mode: job.video ? 'video' : 'still', delegate, framesWithPose: seen, floorPx: floor.length ? Math.max(...floor) : null,
        touchHeld: touchHeld.length ? { joints: touchHeld.length, p50: r2(L.quantile(touchHeld, 0.5)), p99: r2(L.quantile(touchHeld, 0.99)) } : null,
        touch: touch.length ? { joints: touch.length, p50: Math.round(L.quantile(touch, 0.5) * 1000) / 1000, p90: Math.round(L.quantile(touch, 0.9) * 1000) / 1000, p99: Math.round(L.quantile(touch, 0.99) * 1000) / 1000 } : null, results } });
}

(async () => {
    try {
        if (job.mode === 'bitrate') await bitrateCheck(); else if (job.mode === 'follow') await readSquares(); else await readCamera();
    } catch (e) {
        send({ type: 'error', why: String((e && e.stack) || e) });
    }
})();
