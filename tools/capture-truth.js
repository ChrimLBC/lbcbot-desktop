#!/usr/bin/env node
'use strict';

/**
 * 3D from the views (HANDOFF-vtuber-capture CAP-5): a session's readings and its calibration into <session>/truth/<truth id>/.
 *
 *   node tools/capture-truth.js run <session dir> <reader id> --calib <calib id> [--cams 0,1,2] [--plant-swaps <per mille>] [--two-view] [--swap-rule] [--no-write]
 *     The truth (captureTruth.buildTruth) written as meta.json, raw.jsonl.gz, track.jsonl.gz and noise.json; for a made scene (truth.json)
 *     also score.json: wrist and elbow error at the true scale, the crossing order, the misreads caught, the swaps fixed.
 *   node tools/capture-truth.js subsets <session dir> <reader id> --calib <calib id> --cams 0,1,2
 *     The cameras together and each pair: each pair's error against all of them, and its coverage per joint (nothing written).
 *   node tools/capture-truth.js export <session dir> <truth id> --from <s> --to <s> --out <file.json>
 *     The truth's track beside the scene's (both in the front camera's axes, at the true scale), for a picture.
 *
 *     --no-score: a made scene's score left out (it reads the scene's whole truth.json: a test scene's cost, not a session's).
 *
 * The session is built a window at a time (CAP-5b): each calibration segment split evenly into windows `window.ms` to twice that long, each
 * built from its readings and `window.marginMs` more each side (inside its segment) and keeping only its own grid samples; the readings are
 * streamed (a cursor per camera), the raw and the track written a window at a time, so memory stays flat with the session's length. Each
 * window learns its own lines, biases and bones. A segment shorter than two windows is one window: the result is the whole segment's.
 *
 * Nothing is written outside <session>/truth/ (export writes where it's told, the caller's file).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { once } = require('events');
const { Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const C = require('./captureCalib');
const S = require('./captureScene');
const T = require('./captureTruth');

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const r = (x, k = 100) => (x == null || !Number.isFinite(x) ? null : Math.round(x * k) / k);
const readLines = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const safeId = (id) => { if (!/^[A-Za-z0-9._-]+$/.test(String(id || '')) || /^\.+$/.test(id)) throw new Error(`not an id: ${id}`); return id; };
const memMb = () => Math.round(process.memoryUsage().rss / 1e6);
const pcts = (l) => ({ n: l.length, p50: r(C.quantile(l, 0.5), 1e3), p95: r(C.quantile(l, 0.95), 1e3) });

const DEFAULTS = Object.freeze({ minVis: 0.5, hz: 60, lines: { k: 3, minPx: 15 }, track: { accel: 25, maxGapMs: 150 }, swaps: true, window: { ms: 300000, marginMs: 3000 }, runs: { S: T.RUN.S, Sc: T.RUN.Sc, idle: T.RUN.idle } });

/** A camera's reader rows (the header dropped). */
const rowsOf = (sessionDir, readId, k) => readLines(path.join(sessionDir, 'read', safeId(readId), `cam-${k}.jsonl.gz`)).filter((x) => x.n != null && Number.isFinite(x.at));

/** The calibration's cameras for `ks` (whole, or one segment's), as solver cameras with their per-group spreads. */
function camsOf(cal, ks, seg = null) {
    const list = seg ? seg.cameras : cal.cameras;
    return ks.map((k) => {
        const ci = cal.cameras.findIndex((c) => c.k === k), c = list.find((x) => x.k === k);
        if (!c || ci < 0) throw new Error(`camera ${k} isn't in ${cal.id}`);
        return { ...C.solverCam(c), k, name: c.name, fps: c.fps, sig: cal.sigma && cal.sigma[ci] };
    });
}

/**
 * Refuses a calibration that can't be truth (CAP-5b: CAP-5 scored the add scene on a calibration written before CAP-4's add checks, its
 * added camera a 17 px focal, and every point it saw went wrong): a used camera, in any segment, whose field of view isn't 40-120° (no lens
 * the solve makes), or an added camera with no passed fit (the add's own median-miss bound). The caller leaves such a camera out with
 * --cams or solves it again.
 */
function checkCalib(cal, ks, { fov = [40, 120], maxP50 = 8 } = {}) {
    const why = new Set();
    for (const list of [cal.cameras, ...(cal.segments || []).map((s) => s.cameras || [])]) for (const c of list) {
        if (!ks.includes(c.k)) continue;
        const deg = C.fovOfFocal(c.w, C.solverCam(c).f);
        if (!(deg >= fov[0] && deg <= fov[1])) why.add(`camera ${c.k}'s field of view comes out at ${Number.isFinite(deg) ? deg.toFixed(1) : '?'}°`);
    }
    const a = cal.added;
    if (a && ks.includes(a.k) && !(a.fit && Number.isFinite(a.fit.p50) && a.fit.p50 <= maxP50)) why.add(`camera ${a.k} was added without passing the add's fit (${a.fit ? `median miss ${a.fit.p50} px` : 'none recorded'})`);
    if (why.size) throw new Error(`${cal.id} can't be truth: ${[...why].join('; ')}. Leave the camera out with --cams, or solve it again`);
}

/** Planted swaps (a seeded per-mille share of each camera's frames), for testing the swap test past the scene's own few. */
function plantSwaps(tracks, perMille, seed = 5) {
    const R = S.rng(seed);
    return tracks.map((tr) => {
        const planted = new Uint8Array(tr.n);
        for (let i = 0; i < tr.n; i += 1) if (R.next() < perMille / 1000) { T.swapPose(tr, i); tr.swapped[i] = 0; planted[i] = 1; }
        return planted;
    });
}

/* ---- Windows (CAP-5b): the session a few minutes at a time ---------------------------------------------------------------------------- */

/** What the truth reads of a reader row (readTrack, and the noise fit's readingPoints): the rest (world points, stamps) is dropped. */
const slim = (x) => ({ n: x.n, row: x.row, at: x.at, w: x.w, h: x.h, pose: x.pose && x.pose.img ? { img: x.pose.img } : null, hands: x.hands ? x.hands.map((h) => ({ img: h.img, score: h.score, label: h.label })) : null });

/** A camera's reader rows streamed from its gzip a line at a time (the header and rows without a time dropped), never the whole file. */
async function* rowStream(file) {
    const src = fs.createReadStream(file), gz = zlib.createGunzip();
    src.on('error', (e) => gz.destroy(e));
    const lines = readline.createInterface({ input: src.pipe(gz), crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            if (!line) continue;
            const x = JSON.parse(line);
            if (x.n != null && Number.isFinite(x.at)) yield slim(x);
        }
    } finally { lines.close(); src.destroy(); gz.destroy(); }
}

/**
 * A camera's rows for windows in time order: take(lo, hi, d, next, dNext) reads on until a row's exposure (at - d) is `slackMs` past hi
 * (rows a little out of order still land), returns the rows (file order) whose exposure is in [lo, hi), and keeps only those whose
 * exposure on the next window's clock (at - dNext: its segment's offset, CAP-5b review low) is from the next window's lo on: the margin
 * the windows share.
 */
function cursorOf(file, slackMs = 1000) {
    const it = rowStream(file);
    let buf = [], done = false, last = -Infinity;
    return {
        async take(lo, hi, d, next, dNext = d) {
            while (!done && !(last - d >= hi + slackMs)) {
                const x = await it.next();
                if (x.done) { done = true; break; }
                buf.push(x.value);
                if (x.value.at > last) last = x.value.at;
            }
            const out = buf.filter((x) => x.at - d >= lo && x.at - d < hi);
            buf = buf.filter((x) => x.at - dNext >= next - slackMs);
            return out;
        },
        close: () => it.return(),
    };
}

/** A camera's first and last rows' session times: its gzip read through, only its head and its tail parsed. */
async function spanOf(file) {
    const HEAD = 1 << 18, TAIL = 1 << 16, head = [], tail = [];
    let headLen = 0, tailLen = 0;
    const src = fs.createReadStream(file), gz = zlib.createGunzip();
    src.on('error', (e) => gz.destroy(e));
    for await (const b of src.pipe(gz)) {
        if (headLen < HEAD) { head.push(b); headLen += b.length; }
        tail.push(b); tailLen += b.length;
        while (tailLen - tail[0].length >= TAIL) tailLen -= tail.shift().length;
    }
    // (A line cut at either end isn't JSON, or isn't a row: skipped.)
    const ats = (buf) => buf.toString('utf8').split('\n').map((l) => { try { const x = JSON.parse(l); return x && x.n != null && Number.isFinite(x.at) ? x.at : null; } catch { return null; } }).filter((x) => x != null);
    const h = ats(Buffer.concat(head)), t = ats(Buffer.concat(tail));
    return [h.length ? Math.min(...h) : Infinity, t.length ? Math.max(...t) : -Infinity];
}

/**
 * The windows: each segment, over the time the cameras saw (`span`, on the front clock), split evenly into windows `ms` to 2·`ms` long
 * (one when shorter); the segment's own bounds are its first and last windows' outer ones. A window keeps [from, to) and is built from
 * [lo, hi): `marginMs` more each side, inside its segment.
 */
function windowsOf(segs, span, { ms = 300000, marginMs = 3000 } = {}) {
    const out = [];
    segs.forEach((seg, si) => {
        const from = seg.from == null ? -Infinity : seg.from, to = seg.to == null ? Infinity : seg.to;
        const a = Math.max(from, span[0]), b = Math.min(to, span[1]);
        const n = b > a ? Math.max(1, Math.floor((b - a) / ms)) : 1, edge = (q) => (q === 0 ? from : q === n ? to : a + ((b - a) * q) / n);
        for (let q = 0; q < n; q += 1) {
            const w0 = edge(q), w1 = edge(q + 1);
            out.push({ si, seg, q, from: w0, to: w1, lo: q === 0 ? from : Math.max(from, w0 - marginMs), hi: q === n - 1 ? to : Math.min(to, w1 + marginMs) });
        }
    });
    return out;
}

/** The grid's sample number at or after time x (the grid is on multiples of its step, as gridOf makes it). */
const kOf = (x, step) => (Number.isFinite(x) ? Math.ceil(x / step) : x);

/** The samples a window keeps of its grid: [a, b) local, by sample number, so the windows tile the session's grid with nothing twice. */
function keepOf(grid, win) {
    if (!(grid.n > 0)) return { a: 0, b: 0, k0: 0, from: win.from, to: win.to };
    const k0 = Math.round(grid.t0 / grid.step);
    const a = Math.max(0, Math.min(grid.n, kOf(win.from, grid.step) - k0)), b = Math.max(a, Math.min(grid.n, kOf(win.to, grid.step) - k0));
    return { a, b, k0, from: win.from, to: win.to };
}

/**
 * The session's windows in time order for cameras ks: fn(win, cams, rows) with each window's segment cameras and each camera's rows whose
 * exposure (at - d, the segment's d) is in the window's [lo, hi). A camera's frame is used only in the segment its exposure time is in.
 */
async function eachWindow(sessionDir, readId, cal, ks, settings, fn) {
    const segs = cal.segments && cal.segments.length ? cal.segments : [{ from: null, to: null, cameras: cal.cameras }];
    const files = ks.map((k) => path.join(sessionDir, 'read', safeId(readId), `cam-${k}.jsonl.gz`));
    const whole = camsOf(cal, ks), spans = await Promise.all(files.map(spanOf));
    const span = [Math.min(...spans.map((x, c) => x[0] - whole[c].d)), Math.max(...spans.map((x, c) => x[1] - whole[c].d))];
    const wins = windowsOf(segs, span, settings.window || DEFAULTS.window);
    const cur = files.map((f) => cursorOf(f));
    try {
        for (let w = 0; w < wins.length; w += 1) {
            const win = wins[w], cams = camsOf(cal, ks, win.seg), rows = [];
            const nextCams = w + 1 < wins.length ? camsOf(cal, ks, wins[w + 1].seg) : cams, next = w + 1 < wins.length ? wins[w + 1].lo : Infinity;
            for (let c = 0; c < ks.length; c += 1) rows.push(await cur[c].take(win.lo, win.hi, cams[c].d, next, nextCams[c].d));
            await fn({ ...win, w, of: wins.length, files }, cams, rows);
        }
    } finally { for (const c of cur) await c.close(); }
}

/** One window's truth (the passes as they are): its rows as tracks (the rows let go), the grid over [lo, hi), the samples it keeps. */
function buildPart(win, cams, rows, settings) {
    const tracks = rows.map((list, c) => T.readTrack(list, cams[c], { minVis: settings.minVis }));
    rows.length = 0;
    const planted = settings.plantSwaps ? plantSwaps(tracks, settings.plantSwaps) : null;
    const res = T.buildTruth(tracks, cams, { hz: settings.hz, from: win.lo, to: win.hi, lines: settings.lines, track: settings.track, swaps: settings.swaps, despike: settings.despike, twoView: settings.twoView, swapRule: settings.swapRule, runs: settings.runs || undefined });
    return { seg: win.seg, win, cams, tracks, planted, res, keep: keepOf(res.grid, win) };
}

/** Every window's part, kept (for the tests and small sessions: the memory isn't flat). */
async function runTruth(sessionDir, readId, cal, ks, settings) {
    const t0 = Date.now(), parts = [];
    await eachWindow(sessionDir, readId, cal, ks, settings, (win, cams, rows) => { parts.push(buildPart(win, cams, rows, settings)); });
    return { parts, ms: { total: Date.now() - t0 }, rssMb: memMb() };
}

/** The parts' kept samples on one grid (the windows are on one 60 Hz clock): a series with the session's sample numbers. */
function merged(parts, key) {
    const kept = parts.filter((p) => p.keep.b > p.keep.a), step = parts[0].res.grid.step;
    if (!kept.length) return { grid: { hz: parts[0].res.grid.hz, step, t0: 0, n: 0 }, s: T.newSeries(0) };
    const p0 = kept[0], t0 = p0.res.grid.t0 + p0.keep.a * step, k0 = p0.keep.k0 + p0.keep.a, last = kept[kept.length - 1];
    const grid = { hz: p0.res.grid.hz, step, t0, n: last.keep.k0 + last.keep.b - k0 };
    const s = T.newSeries(grid.n);
    for (const p of kept) {
        const src = p.res[key], off = p.keep.k0 - k0;
        for (let i = p.keep.a; i < p.keep.b; i += 1) {
            const a = i * T.NJ, b = (i + off) * T.NJ;
            for (let j = 0; j < T.NJ; j += 1) {
                if (!(src.sig[a + j] > 0) && !src.flags[a + j]) continue;
                s.X[(b + j) * 3] = src.X[(a + j) * 3]; s.X[(b + j) * 3 + 1] = src.X[(a + j) * 3 + 1]; s.X[(b + j) * 3 + 2] = src.X[(a + j) * 3 + 2];
                s.sig[b + j] = src.sig[a + j]; s.mask[b + j] = src.mask[a + j]; s.flags[b + j] = src.flags[a + j]; s.nv[b + j] = src.nv[a + j];
            }
        }
    }
    return { grid, s };
}

/** A gzip output fed text a window at a time: a new file (0600) in the truth's part folder, or only counted (--no-write). */
function gzOut(file) {
    const gz = zlib.createGzip();
    let bytes = 0;
    const count = new Transform({ transform(b, _, cb) { bytes += b.length; cb(null, b); } });
    const sink = file ? fs.createWriteStream(file, { mode: 0o600, flags: 'wx' }) : new Writable({ write(_, __, cb) { cb(); } });
    const done = pipeline(gz, count, sink);
    done.catch(() => {});
    return {
        async write(text) { if (!gz.write(text)) await Promise.race([once(gz, 'drain'), done]); },
        async end() { gz.end(); await done; return bytes; },
    };
}

/**
 * The session's frame lines, a window's kept samples at a time: numbered on the session's grid from the first kept sample (merged's grid),
 * a gap between segments written as empty samples, each sample once. Also each joint's truth count for the coverage.
 */
function seriesWriter(outs) {
    const G = { t0: null, k0: 0, n: 0, step: null, hz: null }, cov = { raw: new Float64Array(T.NJ), track: new Float64Array(T.NJ) }, SLICE = 3600;
    const put = async (s, grid, from, to, i0) => {
        for (let x = from; x < to; x += SLICE) {
            const y = Math.min(to, x + SLICE), o = { from: x, to: y, i0: i0 + x - from, t0: G.t0 };
            await outs.raw.write(T.frameLines(s.raw, grid, o));
            await outs.track.write(T.frameLines(s.track, grid, o));
        }
    };
    return {
        G, cov,
        async add(part) {
            const { res, keep } = part, { grid } = res;
            if (keep.b <= keep.a) return;
            if (G.t0 == null) Object.assign(G, { t0: grid.t0 + keep.a * grid.step, k0: keep.k0 + keep.a, step: grid.step, hz: grid.hz });
            const g = keep.k0 + keep.a - G.k0;
            if (g < G.n) throw new Error(`windows overlap at sample ${g}`);
            // (A gap between segments a slice of empty samples at a time, one slice made: an hour's gap is never allocated whole.)
            if (g > G.n) { const gap = T.newSeries(Math.min(SLICE, g - G.n)); for (let x = G.n; x < g; x += SLICE) await put({ raw: gap, track: gap }, grid, 0, Math.min(SLICE, g - x), x); }
            await put({ raw: res.raw, track: res.track }, grid, keep.a, keep.b, g);
            for (let i = keep.a; i < keep.b; i += 1) for (let j = 0; j < T.NJ; j += 1) { if (T.isTruth(res.raw, i, j)) cov.raw[j] += 1; if (T.isTruth(res.track, i, j)) cov.track[j] += 1; }
            G.n = g + keep.b - keep.a;
        },
        coverage: (key) => Object.fromEntries(T.ORDER.map((j) => [T.JOINT_NAMES[j], G.n ? cov[key][j] / G.n : 0])),
    };
}

/* ---- Against a made scene's truth ------------------------------------------------------------------------------------------------------ */

/** Each camera's lag (median of session time - exposure, ms) from its frames' rows, and the scene's per-frame exposures. */
function lags(truth, tracks, ks) {
    return ks.map((k, c) => {
        const e = new Map(truth.frames[k].map(([n, x]) => [n, x])), tr = tracks[c], v = [];
        for (let i = 0; i < tr.n; i += 1) if (e.has(tr.row[i])) v.push(tr.at[i] - e.get(tr.row[i]));
        return { lag: C.quantile(v, 0.5), exposure: e };
    });
}

/** The best scale (CAP-4's): the one factor bringing the found camera centres nearest the true ones (in the true front camera's axes). */
function bestScale(truth, cams, ks, fk = ks[0], after = false) {
    // (In the calibration front's axes; a bumped camera's after-bump pose for the segment after its bump.)
    const front = truth.cameras.find((c) => c.k === fk);
    let ab = 0, aa = 0;
    cams.forEach((cam, c) => {
        const tc = truth.cameras.find((x) => x.k === ks[c]), pos = after && tc.bump ? tc.bump.pos : tc.pos, tt = C.add(C.mulRv(front.R, pos), front.t), fc = C.centreOf(cam);
        ab += C.dot(fc, tt); aa += C.dot(fc, fc);
    });
    return aa > 0 ? ab / aa : 1;
}

/** Whether two forearms cross as seen along the body's front f, and which is in front there (+1: the left). null when they don't cross. */
function crossOrder(e1, w1, e2, w2, f) {
    // (In the plane across the front: segments e1-w1 and e2-w2 intersect; the order is the front gap at the crossing.)
    const a = C.unit(C.cross(f, [0, 1, 0]).every((x) => Math.abs(x) < 1e-9) ? C.cross(f, [1, 0, 0]) : C.cross(f, [0, 1, 0])), b = C.cross(f, a);
    const P = (X) => [C.dot(X, a), C.dot(X, b)];
    const [p1, p2, p3, p4] = [P(e1), P(w1), P(e2), P(w2)];
    const d1 = [p2[0] - p1[0], p2[1] - p1[1]], d2 = [p4[0] - p3[0], p4[1] - p3[1]], den = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(den) < 1e-12) return null;
    const q = [p3[0] - p1[0], p3[1] - p1[1]], s = (q[0] * d2[1] - q[1] * d2[0]) / den, u = (q[0] * d1[1] - q[1] * d1[0]) / den;
    if (s < 0 || s > 1 || u < 0 || u > 1) return null;
    const X1 = C.add(e1, C.scale(C.sub(w1, e1), s)), X2 = C.add(e2, C.scale(C.sub(w2, e2), u));
    return { order: Math.sign(C.dot(C.sub(X1, X2), f)), gap: C.dot(C.sub(X1, X2), f) };
}

/**
 * The truth against the scene's: per joint group the track's error (cm, at the true scale; only where the views gave truth, never a
 * one-view guess or a bridge), the raw's, the crossing order on the frames the truth says are crossed, the misreads caught and the false
 * drops, the swaps fixed and the hands sided right.
 */
function score(sessionDir, run, ks, fk = ks[0]) {
    const sc = scorer(sessionDir, ks, fk);
    for (const part of run.parts) sc.add(part);
    return sc.result();
}

/** The scene's truth and its noise events, read once for every scorer of a run. */
function sceneOf(sessionDir) {
    const evFile = path.join(sessionDir, 'noise-events.jsonl.gz');
    return { truth: readJson(path.join(sessionDir, 'truth.json')), events: fs.existsSync(evFile) ? new Map(readLines(evFile).map((e) => [`${e.k}:${e.n}`, e])) : null };
}

/**
 * score a window at a time (CAP-5b): add(part) takes a window's kept samples and the frames exposed in its [from, to); result() the
 * totals. What it holds grows with the session (each sample's errors, for the percentiles) besides the scene's own truth.json.
 */
function scorer(sessionDir, ks, fk = ks[0], scene = sceneOf(sessionDir)) {
    const { truth, events } = scene;
    // (The track is in the calibration front's axes and on its clock, whichever cameras made it: fk is that front.)
    const front = truth.cameras.find((c) => c.k === fk), NOEV = { swapped: false, misread: [] };
    const G = ['head', 'shoulder', 'elbow', 'wrist', 'knuckle', 'hand', 'hip'];
    const err = { track: G.map(() => []), raw: G.map(() => []), bridged: G.map(() => []), shoulderScale: G.map(() => []) };
    const joint = new Map([[13, []], [14, []], [15, []], [16, []]]);
    const cross = { hasTrack: [0, 0, 0, 0], hasRaw: [0, 0, 0, 0], truthCrossed: 0, measured: 0, right: 0, rightGap2cm: 0, measuredGap2cm: 0 };
    // (By how many cameras read both elbows there (the scene's own visibility: in the picture and not missed, misreads included): two or
    // more can make truth; fewer stay "seen by one". measured: the track has both forearms; truth: the views gave all four that sample.)
    // (clean: the same, with a camera whose either elbow is a misread there not counted as seeing them.)
    const seen = { two: { n: 0, measured: 0, truth: 0, right: 0 }, fewer: { n: 0, measured: 0, truth: 0, right: 0 }, twoClean: { n: 0, measured: 0, truth: 0, right: 0 } };
    const cell = () => ({ misread: 0, caught: 0, caughtCalled: 0, clean: 0, dropped: 0, called: 0, conflict: 0 });
    const catches = { pose: cell(), hand: cell(), byGroup: G.map(cell), handSided: { n: 0, right: 0 } };
    // (A reading left out is either called a misread (the catch, the despike, the track's retest) or left unsettled in a conflict (two
    // views that disagree with nothing to judge them): counted apart, as `called` and `conflict`.)
    const tally = (c, g, bad, out, st) => {
        const called = out && st !== T.R.CONFLICT;
        for (const x of [c, catches.byGroup[g]]) {
            if (bad) { x.misread += 1; if (out) x.caught += 1; if (called) x.caughtCalled += 1; } else { x.clean += 1; if (out) x.dropped += 1; if (called) x.called += 1; else if (out) x.conflict += 1; }
        }
    };
    // (sceneWas / sceneFixed: the scene's own swaps (not planted over); plantedWas / plantedFixed: the planted ones (not on a scene swap).)
    const swaps = { scene: 0, planted: 0, was: 0, fixed: 0, falseFrames: 0, frames: 0, sceneWas: 0, sceneFixed: 0, plantedWas: 0, plantedFixed: 0 };
    const bySeg = [];
    const add = (part) => {
        const { res, cams, tracks, planted } = part, { grid, raw, track } = res;
        const keep = part.keep || { a: 0, b: grid.n, from: part.seg.from == null ? -Infinity : part.seg.from, to: part.seg.to == null ? Infinity : part.seg.to };
        const after = part.seg.from != null, L = lags(truth, tracks, ks), best = bestScale(truth, cams, ks, fk, after);
        const lag0 = L[0].lag - cams[0].d; // (the front clock's lag, from the first camera here: its lag less its offset)
        const inSeg = (tau) => tau >= keep.from && tau < keep.to;
        // (One entry per calibration segment, its windows' best scales listed: CAP-5b review low, it was one per window.)
        const si = part.win && part.win.si != null ? part.win.si : bySeg.length, sg = bySeg[si] || (bySeg[si] = { from: fin(part.seg.from), to: fin(part.seg.to), windows: 0, bestScale: [] });
        sg.windows += 1; sg.bestScale.push(r(best, 1e5));
        const toFront = (X) => C.add(C.mulRv(front.R, X), front.t), up = C.mulRv(front.R, [0, 1, 0]);
        for (let i = keep.a; i < keep.b; i += 1) {
            const Tt = S.truthAt(truth.track, grid.t0 + i * grid.step - lag0);
            if (!Tt || !Tt.pose) continue;
            const tp = (j) => (j < T.POSE_N ? Tt.pose[j] && toFront(Tt.pose[j]) : (() => { const s = j < T.HAND0.r ? 'l' : 'r', h = Tt.hands[s]; return h ? toFront(h[j - T.HAND0[s]]) : null; })());
            for (let j = 0; j < T.NJ; j += 1) {
                const X = tp(j);
                if (!X) continue;
                const g = T.groupOf(j);
                if (T.isTruth(raw, i, j)) {
                    const e = C.norm(C.sub(C.scale(T.at3(raw, i, j), best), X)) * 100;
                    err.raw[g].push(e);
                    err.shoulderScale[g].push(C.norm(C.sub(T.at3(raw, i, j), X)) * 100);
                    if (T.has(track, i, j)) {
                        const et = C.norm(C.sub(C.scale(T.at3(track, i, j), best), X)) * 100;
                        err.track[g].push(et);
                        if (joint.has(j)) joint.get(j).push(et);
                    }
                } else if (T.has(track, i, j)) err.bridged[g].push(C.norm(C.sub(C.scale(T.at3(track, i, j), best), X)) * 100);
            }
            // (The crossing: the truth's forearms crossed along its front; mine compared where my track has both forearms.)
            const P = [13, 15, 14, 16, 11, 12].map(tp);
            if (P.every(Boolean)) {
                const f = C.unit(C.cross(C.sub(P[4], P[5]), up));
                const tc = crossOrder(P[0], P[1], P[2], P[3], f);
                if (tc) {
                    cross.truthCrossed += 1;
                    const tau = grid.t0 + i * grid.step;
                    let nSee = 0, nClean = 0;
                    tracks.forEach((tr, c) => {
                        const t = tau + cams[c].d, k = C.frameAt(tr, t);
                        if (k < 0) return;
                        const b = k + 1 < tr.n && Math.abs(tr.at[k + 1] - t) < Math.abs(tr.at[k] - t) ? k + 1 : k;
                        if (!(Math.abs(tr.at[b] - t) <= tr.dt && tr.read[b * tr.J + 13] && tr.read[b * tr.J + 14])) return;
                        nSee += 1;
                        const ev = events && events.get(`${ks[c]}:${tr.row[b]}`);
                        if (!ev || !ev.misread.some((x) => x === 13 || x === 14)) nClean += 1;
                    });
                    const bins = [nSee >= 2 ? seen.two : seen.fewer, ...(nClean >= 2 ? [seen.twoClean] : [])];
                    const allTruth = [13, 15, 14, 16].every((j) => T.isTruth(raw, i, j));
                    for (const bin of bins) { bin.n += 1; if (allTruth) bin.truth += 1; }
                    const M = [13, 15, 14, 16].map((j) => (T.has(track, i, j) ? T.at3(track, i, j) : null));
                    M.forEach((m, q) => { if (m) cross.hasTrack[q] += 1; if (T.isTruth(raw, i, [13, 15, 14, 16][q])) cross.hasRaw[q] += 1; });
                    if (M.every(Boolean)) {
                        cross.measured += 1;
                        for (const bin of bins) bin.measured += 1;
                        if (Math.abs(tc.gap) >= 0.02) cross.measuredGap2cm += 1;
                        const gap = (() => {
                            // (Mine at the same crossing point's share along each forearm: the closest points of the two segments.)
                            const cp = closest(M[0], M[1], M[2], M[3]);
                            return C.dot(C.sub(cp[0], cp[1]), f);
                        })();
                        if (Math.sign(gap) === tc.order) { cross.right += 1; for (const bin of bins) bin.right += 1; if (Math.abs(tc.gap) >= 0.02) cross.rightGap2cm += 1; }
                    }
                }
            }
        }
        // (Misreads, swaps, hands: per camera reading, from the scene's noise events.)
        if (!events) return;
        tracks.forEach((tr, c) => {
            const k = ks[c], tc = truth.cameras.find((x) => x.k === k), scam = after && tc.bump ? { ...tc, R: tc.bump.R, t: tc.bump.t } : tc;
            for (let i = 0; i < tr.n; i += 1) {
                // (Every reading in this segment, once: the scene writes an event line only for frames with noise in them.)
                if (!inSeg(tr.at[i] - cams[c].d)) continue;
                const ev = events.get(`${k}:${tr.row[i]}`) || NOEV;
                const plantedHere = planted ? planted[c][i] : 0, wasSwapped = (ev.swapped ? 1 : 0) ^ plantedHere;
                swaps.frames += 1;
                if (ev.swapped) swaps.scene += 1;
                if (plantedHere) swaps.planted += 1;
                if (wasSwapped) swaps.was += 1;
                if (wasSwapped && tr.swapped[i]) swaps.fixed += 1;
                if (!wasSwapped && tr.swapped[i]) swaps.falseFrames += 1;
                if (ev.swapped && !plantedHere) { swaps.sceneWas += 1; if (tr.swapped[i]) swaps.sceneFixed += 1; }
                if (plantedHere && !ev.swapped) { swaps.plantedWas += 1; if (tr.swapped[i]) swaps.plantedFixed += 1; }
                const flip = wasSwapped ^ tr.swapped[i];
                const mis = new Set(ev.misread.filter((x) => typeof x === 'number').map((j) => (flip && T.PARTNER[j] !== j ? T.PARTNER[j] : j)));
                for (let j = 0; j < T.POSE_N; j += 1) {
                    const x = i * tr.J + j;
                    if (!tr.read[x]) continue;
                    tally(catches.pose, T.groupOf(j), mis.has(j), !tr.ok[x], tr.state[x]);
                }
                // (Hands: which true hand each of mine is, by its wrist against the true wrists seen by this camera.)
                const e = L[c].exposure.get(tr.row[i]), Tt = e == null ? null : S.truthAt(truth.track, e);
                if (!Tt) continue;
                const pw = { l: Tt.hands.l && S.project(scam, Tt.hands.l[0]), r: Tt.hands.r && S.project(scam, Tt.hands.r[0]) };
                for (const mine of ['l', 'r']) {
                    const x0 = i * tr.J + T.HAND0[mine];
                    if (!tr.read[x0]) continue;
                    const u = tr.pos[x0 * 2], v = tr.pos[x0 * 2 + 1], d = (p) => (p ? Math.hypot(p[0] - u, p[1] - v) : Infinity);
                    const trueSide = d(pw.l) <= d(pw.r) ? 'l' : 'r';
                    catches.handSided.n += 1;
                    if (trueSide === mine) catches.handSided.right += 1;
                    const misH = new Set(ev.misread.filter((x) => typeof x === 'string' && x[1] === trueSide).map((x) => Number(x.slice(2))));
                    for (let p = 0; p < 21; p += 1) {
                        const x = x0 + p;
                        if (!tr.read[x]) continue;
                        tally(catches.hand, 5, misH.has(p), !tr.ok[x], tr.state[x]);
                    }
                }
            }
        });
    };
    const result = () => {
        const rate = (a, b) => (b ? r(a / b, 1e4) : null);
        const sum = (cells) => cells.reduce((o, x) => { for (const k of Object.keys(o)) o[k] += x[k]; return o; }, cell());
        const rates = (x) => ({ ...x, caughtRate: rate(x.caught, x.misread), falseRate: rate(x.dropped, x.clean), calledCaughtRate: rate(x.caughtCalled, x.misread), calledFalseRate: rate(x.called, x.clean), conflictRate: rate(x.conflict, x.clean) });
        const groups = (l) => Object.fromEntries(G.map((g, gi) => [g, pcts(l[gi])]));
        const all = (key) => pcts([...err[key][2], ...err[key][3]]);
        return {
            units: 'cm, at the true scale (the camera centres\' best fit); shoulderScale: as solved', segments: bySeg.filter(Boolean),
            wristElbow: { track: all('track'), raw: all('raw'), bridged: all('bridged'), shoulderScale: all('shoulderScale') },
            joints: Object.fromEntries([...joint].map(([j, l]) => [T.JOINT_NAMES[j], pcts(l)])),
            groups: { track: groups(err.track), raw: groups(err.raw), bridged: groups(err.bridged) },
            crossing: {
                ...cross, orderRight: rate(cross.right, cross.measured), orderRightGap2cm: rate(cross.rightGap2cm, cross.measuredGap2cm),
                seenByTwo: { ...seen.two, coverage: rate(seen.two.measured, seen.two.n), truthCoverage: rate(seen.two.truth, seen.two.n), orderRight: rate(seen.two.right, seen.two.measured) },
                seenByTwoClean: { ...seen.twoClean, coverage: rate(seen.twoClean.measured, seen.twoClean.n), truthCoverage: rate(seen.twoClean.truth, seen.twoClean.n), orderRight: rate(seen.twoClean.right, seen.twoClean.measured) },
                seenByFewer: { ...seen.fewer, coverage: rate(seen.fewer.measured, seen.fewer.n), orderRight: rate(seen.fewer.right, seen.fewer.measured) },
            },
            misreads: {
                pose: rates(catches.pose), hand: rates(catches.hand),
                byGroup: Object.fromEntries(G.map((g, gi) => [g, rates(catches.byGroup[gi])])),
                all: rates(sum([catches.pose, catches.hand])),
                // (The hips: the paper reader misreads 90% of them, so they're shown apart; the line is taken without them.)
                allButHips: rates(sum(G.map((g, gi) => catches.byGroup[gi]).filter((_, gi) => G[gi] !== 'hip'))),
            },
            handsSidedRight: rate(catches.handSided.right, catches.handSided.n),
            swaps: { ...swaps, fixedRate: rate(swaps.fixed, swaps.was), falseRate: rate(swaps.falseFrames, swaps.frames) },
        };
    };
    return { add, result };
}

/** The closest points of segments AB and CD. */
function closest(A, B, Cc, D) {
    const d1 = C.sub(B, A), d2 = C.sub(D, Cc), r0 = C.sub(A, Cc), a = C.dot(d1, d1), e = C.dot(d2, d2), f = C.dot(d2, r0);
    let s, t;
    const c = C.dot(d1, r0), b = C.dot(d1, d2), den = a * e - b * b;
    s = den > 1e-12 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
    t = (b * s + f) / e;
    if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); } else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    return [C.add(A, C.scale(d1, s)), C.add(Cc, C.scale(d2, t))];
}

/* ---- The run ------------------------------------------------------------------------------------------------------------------------- */

function settingsOf(ks) {
    // (--swap-rule: CAP-5's per-frame swap and hand rules in place of the run decision, CAP-5c's comparison.)
    return { ...DEFAULTS, despike: opt('despike', 'hands'), cams: ks, plantSwaps: opt('plant-swaps') ? Number(opt('plant-swaps')) : 0, twoView: flag('two-view'), ...(flag('swap-rule') ? { swapRule: true, runs: null } : {}) };
}

const fin = (x) => (Number.isFinite(x) ? x : null);
const rv = (v) => (Array.isArray(v) ? v.map(rv) : v == null || typeof v !== 'object' ? r(v) : rl(v));
const rl = (o) => Object.fromEntries(Object.entries(o).map(([k2, v]) => [k2, rv(v)]));

/**
 * The truth a window at a time: each window built, its kept samples written to the raw and the track (into `box`, a T.openTruth part
 * folder, or only counted), scored when `scored`; the noise model and the residual pattern from the first window (its rows read again);
 * meta.json, noise.json and score.json written into `box` at the end. Returns { meta, sc, noise, pattern }.
 */
async function truthOf(sessionDir, readId, cal, ks, settings, { box = null, scored = false, calibId = cal.id } = {}) {
    const t0 = Date.now(), id = T.truthId(readId, calibId, settings);
    const outs = { raw: gzOut(box && box.fileOf('raw.jsonl.gz')), track: gzOut(box && box.fileOf('track.jsonl.gz')) };
    const series = seriesWriter(outs), sc = scored ? scorer(sessionDir, ks, cal.front) : null;
    const wins = [], segs = [], ms = { load: 0, build: 0, write: 0, noise: 0, score: 0 };
    let noise = null, pattern = null, cams0 = null, rssMb = memMb(), tl = Date.now();
    await eachWindow(sessionDir, readId, cal, ks, settings, async (win, cams, rows) => {
        ms.load += Date.now() - tl;
        let tm = Date.now();
        const part = buildPart(win, cams, rows, settings), { res, keep } = part;
        ms.build += Date.now() - tm; tm = Date.now();
        await series.add(part);
        ms.write += Date.now() - tm; tm = Date.now();
        if (win.w === 0) {
            // (The noise model and the residual pattern from the first window, its rows read again (one window's, not the session's); the
            // bones from every window.)
            cams0 = cams;
            pattern = T.residualPattern(res, part.tracks, cams);
            const again = [];
            for (let c = 0; c < ks.length; c += 1) { const cu = cursorOf(win.files[c]); again.push(await cu.take(win.lo, win.hi, cams[c].d, Infinity)); await cu.close(); }
            noise = T.noiseFrom(res, cams, (c) => again[c]);
            ms.noise += Date.now() - tm; tm = Date.now();
        }
        if (sc) { sc.add(part); ms.score += Date.now() - tm; }
        const n = keep.b - keep.a, gridT0 = n ? r(res.grid.t0 + keep.a * res.grid.step, 1e3) : null;
        wins.push({
            segment: win.si, from: fin(win.from), to: fin(win.to), gridT0, n, ms: res.ms, counts: res.counts,
            lines: { first: rl(res.lines.first), final: rl(res.lines.final), retest: rl(res.lines.retest) },
            bones: res.bones.filter((x) => x.len).map((x) => ({ a: T.JOINT_NAMES[x.a], b: T.JOINT_NAMES[x.b], n: x.n, lenM: r(x.len, 1e5), spreadM: r(x.spread, 1e5) })),
        });
        const sg = segs[win.si] || (segs[win.si] = { from: win.seg.from, to: win.seg.to, gridT0: null, n: 0, windows: 0, cameras: segCams(cams) });
        if (sg.gridT0 == null) sg.gridT0 = gridT0;
        sg.n += n; sg.windows += 1;
        rssMb = Math.max(rssMb, memMb());
        tl = Date.now();
    });
    const rawBytes = await outs.raw.end(), trackBytes = await outs.track.end(), G = series.G;
    const meta = {
        kind: 'lbcbot-capture-truth3d', v: T.TRUTH_V, id, reader: readId, calib: calibId, settings, session: path.basename(sessionDir), made: new Date().toISOString(),
        units: 'metres at the calibration\'s scale, in the front camera\'s axes (x right, y down, z forward); t: ms on the front camera\'s session clock',
        format: 'raw.jsonl.gz (the views\' own 3D at each grid sample, one-view guesses flagged) and track.jsonl.gz (the smoothed track, bones held): one JSON line a sample {i, t, j: [[joint, x, y, z, sigma, views, flags], ...]}; x, y, z and sigma in 0.1 mm integers; views: a bit per camera in `cameras` order; flags: the `flags` bits',
        grid: { hz: G.hz || settings.hz, stepMs: r(G.step || 1000 / settings.hz, 1e6), t0: r(G.t0, 1e3), n: G.n },
        // (The bit order and each camera's name and size; d here is the first segment's: each segment's own cameras are in `segments`.)
        cameras: (cams0 || camsOf(cal, ks)).map((c, i) => ({ bit: i, k: c.k, name: c.name, fps: c.fps, w: c.w, h: c.h, d: c.d })),
        joints: T.JOINT_NAMES, groups: T.GROUPS, flags: Object.fromEntries(Object.entries(T.F).map(([k, v]) => [k, { bit: v, means: T.FLAG_NAMES[v] }])), oneViewSigmaM: T.ONE_SIGMA_M,
        segments: segs.filter(Boolean),
        // (Per window, in time order: its bounds (null: its segment's open end), its kept samples; lines, counts and bones in the same order.)
        windows: wins.map((w) => ({ segment: w.segment, from: w.from, to: w.to, gridT0: w.gridT0, n: w.n })),
        bones: wins.map((w) => w.bones), lines: wins.map((w) => w.lines), counts: wins.map((w) => w.counts),
        coverage: { raw: roundMap(series.coverage('raw')), track: roundMap(series.coverage('track')) },
        cost: { loadMs: ms.load, buildMs: ms.build, writeMs: ms.write, passesMs: wins.map((w) => w.ms), noiseMs: ms.noise, scoreMs: ms.score, totalMs: Date.now() - t0, windows: wins.length, rssMb, rawBytes, trackBytes },
    };
    const result = sc ? sc.result() : null;
    if (box) {
        box.write('meta.json', JSON.stringify(meta, null, 1));
        if (noise) box.write('noise.json', JSON.stringify({ kind: 'lbcbot-capture-noise', v: 1, from: id, model: noise.model, perJoint: noise.perJoint, pattern, bones: meta.bones }, null, 1));
        if (result) box.write('score.json', JSON.stringify(result, null, 1));
    }
    return { meta, sc: result, noise, pattern };
}

async function run(sessionDir, readId) {
    const calibId = safeId(opt('calib'));
    const cal = readJson(path.join(sessionDir, 'calib', calibId, 'calib.json'));
    const ks = opt('cams') ? opt('cams').split(',').map(Number) : cal.cameras.map((c) => c.k);
    checkCalib(cal, ks);
    const settings = settingsOf(ks);
    const id = T.truthId(readId, calibId, settings);
    // (A run with planted swaps is a test of sabotaged readings: never written as truth.)
    const noWrite = flag('no-write') || settings.plantSwaps > 0;
    const scored = !flag('no-score') && fs.existsSync(path.join(sessionDir, 'truth.json'));
    // (A truth written with --no-score gets its score from a scored run with the same id: built again, nothing else written. CAP-5b review
    // low: the run was refused as written already.)
    const have = path.join(sessionDir, 'truth', id), scoreOnly = !noWrite && scored && fs.existsSync(path.join(have, 'meta.json')) && !fs.existsSync(path.join(have, 'score.json'));
    const box = noWrite || scoreOnly ? null : T.openTruth(sessionDir, id);
    let out, dir = null;
    try {
        out = await truthOf(sessionDir, readId, cal, ks, settings, { box, scored, calibId });
        if (box) dir = box.done();
    } catch (e) {
        if (box) box.abort();
        throw e;
    }
    const { meta, sc } = out;
    if (scoreOnly && sc) dir = path.dirname(T.addToTruth(sessionDir, id, 'score.json', JSON.stringify(sc, null, 1)));
    const covKeys = ['left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_hand.wrist', 'right_hand.middle_finger_mcp', 'nose', 'left_hip'];
    const summary = { id, dir, coverage: Object.fromEntries(covKeys.map((k2) => [k2, [meta.coverage.raw[k2], meta.coverage.track[k2]]])), cost: meta.cost, lines: meta.lines, counts: meta.counts, score: sc && { wristElbow: sc.wristElbow, joints: sc.joints, crossing: sc.crossing, misreads: sc.misreads, handsSidedRight: sc.handsSidedRight, swaps: sc.swaps, segments: sc.segments } };
    console.log(JSON.stringify(summary, null, 1));
    return out;
}
/** A segment's cameras for the meta, in bit order: each one's offset and its pose and lens as solved for that segment. */
const segCams = (cams) => cams.map((c, i) => ({ bit: i, k: c.k, d: r(c.d, 1e4), R: c.R.map((x) => r(x, 1e7)), t: c.t.map((x) => r(x, 1e6)), f: r(c.f, 1e3), cx: r(c.cx, 1e3), cy: r(c.cy, 1e3), k1: r(c.k1, 1e6), k2: r(c.k2, 1e6) }));
const roundMap = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, r(v, 1e4)]));

/* ---- Subsets: the cameras together, and each pair --------------------------------------------------------------------------------- */

/** Each joint's truth share over the windows' kept samples (T.coverage, a window at a time). */
function covAcc() {
    const k = new Float64Array(T.NJ);
    let n = 0;
    return {
        add(p) { for (let i = p.keep.a; i < p.keep.b; i += 1) for (let j = 0; j < T.NJ; j += 1) if (T.isTruth(p.res.raw, i, j)) k[j] += 1; n += p.keep.b - p.keep.a; },
        get: () => Object.fromEntries(T.ORDER.map((j) => [T.JOINT_NAMES[j], n ? k[j] / n : 0])),
    };
}

async function subsets(sessionDir, readId) {
    const calibId = safeId(opt('calib'));
    const cal = readJson(path.join(sessionDir, 'calib', calibId, 'calib.json'));
    const ks = (opt('cams') || '0,1,2').split(',').map(Number);
    checkCalib(cal, ks);
    const settings = settingsOf(ks);
    const scene = fs.existsSync(path.join(sessionDir, 'truth.json')) ? sceneOf(sessionDir) : null;
    const full = { sc: scene && scorer(sessionDir, ks, cal.front, scene), cov: covAcc() }, pairs = [];
    for (let a = 0; a < ks.length; a += 1) {
        for (let b = a + 1; b < ks.length; b += 1) {
            const pk = [ks[a], ks[b]];
            pairs.push({ pk, idx: [a, b], settings: settingsOf(pk), sc: scene && scorer(sessionDir, pk, cal.front, scene), G: T.GROUPS.map(() => []), inFull: new Float64Array(T.NJ), both: new Float64Array(T.NJ), cov: covAcc() });
        }
    }
    // (Window by window: the cameras together, then each pair from the same rows; each pair against all of them on the samples both keep.)
    await eachWindow(sessionDir, readId, cal, ks, settings, (win, cams, rows) => {
        const F = buildPart(win, cams, [...rows], settings), Fr = F.res;
        const best = scene ? bestScale(scene.truth, F.cams, ks, cal.front, F.seg.from != null) : 1;
        for (const p of pairs) {
            const P = buildPart(win, camsOf(cal, p.pk, win.seg), p.idx.map((c) => rows[c]), p.settings), Pr = P.res, off = P.keep.k0 - F.keep.k0;
            for (const j of T.ORDER) {
                for (let i = P.keep.a; i < P.keep.b; i += 1) {
                    const fi = i + off;
                    if (fi < F.keep.a || fi >= F.keep.b || !T.isTruth(Fr.raw, fi, j)) continue;
                    p.inFull[j] += 1;
                    if (!T.isTruth(Pr.raw, i, j)) continue;
                    p.both[j] += 1;
                    if (T.has(Pr.track, i, j) && T.has(Fr.track, fi, j)) p.G[T.groupOf(j)].push(C.norm(C.sub(T.at3(Pr.track, i, j), T.at3(Fr.track, fi, j))) * best * 100);
                }
            }
            if (p.sc) p.sc.add(P);
            p.cov.add(P);
        }
        if (full.sc) full.sc.add(F);
        full.cov.add(F);
    });
    const fullScore = full.sc && full.sc.result();
    const out = {
        calib: calibId, cams: ks, all: { coverage: pickCov(full.cov.get()), score: fullScore && { wristElbow: fullScore.wristElbow, joints: fullScore.joints, crossing: fullScore.crossing.orderRight } },
        pairs: pairs.map((p) => {
            const cov = Object.fromEntries(T.ORDER.map((j) => [T.JOINT_NAMES[j], p.inFull[j] ? r(p.both[j] / p.inFull[j], 1e3) : null])), sc = p.sc && p.sc.result();
            return {
                cams: p.pk, vsAllCm: Object.fromEntries(T.GROUPS.map((g, gi) => [g, pcts(p.G[gi])])), wristElbowVsAllCm: pcts([...p.G[2], ...p.G[3]]),
                coverageOfAll: pickCov(cov), coverageAll: pickCov(p.cov.get()), score: sc && { wristElbow: sc.wristElbow, crossing: sc.crossing.orderRight },
            };
        }),
    };
    console.log(JSON.stringify(out, null, 1));
}
/** The joints worth a line in a table: the face's nose, the arms, the hips, each hand's wrist and middle knuckle and index tip. */
const COV_KEYS = ['nose', 'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_hip', 'right_hip', 'left_hand.wrist', 'left_hand.middle_finger_mcp', 'left_hand.index_finger_tip', 'right_hand.wrist', 'right_hand.middle_finger_mcp', 'right_hand.index_finger_tip'];
const pickCov = (m) => Object.fromEntries(COV_KEYS.map((k) => [k, m[k] == null ? null : r(m[k], 1e3)]));

/* ---- Export for a picture ------------------------------------------------------------------------------------------------------------ */

function exportTrack(sessionDir, truthId) {
    const dir = path.join(sessionDir, 'truth', safeId(truthId));
    const meta = readJson(path.join(dir, 'meta.json')), truth = readJson(path.join(sessionDir, 'truth.json'));
    const cal = readJson(path.join(sessionDir, 'calib', safeId(meta.calib), 'calib.json'));
    const ks = meta.cameras.map((c) => c.k), cams = camsOf(cal, ks), best = bestScale(truth, cams, ks, cal.front);
    const n = meta.grid.n, grid = { t0: meta.grid.t0, step: meta.grid.stepMs };
    const track = T.parseLines(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'track.jsonl.gz'))).toString('utf8'), n);
    const raw = T.parseLines(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'raw.jsonl.gz'))).toString('utf8'), n);
    // (The front camera's lag from the scene's frames: the reading's rows.)
    const rows = rowsOf(sessionDir, meta.reader, ks[0]), e = new Map(truth.frames[ks[0]].map(([q, x]) => [q, x]));
    const lag = C.quantile(rows.filter((x) => e.has(x.n)).map((x) => x.at - e.get(x.n)), 0.5) - cams[0].d;
    const front = truth.cameras.find((c) => c.k === cal.front), toFront = (X) => C.add(C.mulRv(front.R, X), front.t);
    const from = Number(opt('from', 0)) * 1000, to = Number(opt('to', 1e9)) * 1000, frames = [];
    const q = (X) => X.map((x) => Math.round(x * 1e4) / 1e4);
    for (let i = 0; i < n; i += 1) {
        const tau = grid.t0 + i * grid.step, sceneT = tau - lag;
        if (sceneT < from || sceneT > to) continue;
        const Tt = S.truthAt(truth.track, sceneT);
        if (!Tt) continue;
        const tj = (j) => (j < T.POSE_N ? Tt.pose[j] : (() => { const s = j < T.HAND0.r ? 'l' : 'r', h = Tt.hands[s]; return h ? h[j - T.HAND0[s]] : null; })());
        const mine = [], tru = [], one = [];
        for (let j = 0; j < T.NJ; j += 1) {
            const X = tj(j);
            tru.push(X ? q(toFront(X)) : null);
            mine.push(T.has(track, i, j) ? q(C.scale(T.at3(track, i, j), best)) : null);
            one.push(T.has(raw, i, j) ? raw.flags[i * T.NJ + j] : -1);
        }
        frames.push({ t: r(sceneT, 10), truth: tru, mine, rawFlags: one });
    }
    const out = opt('out');
    fs.writeFileSync(out, JSON.stringify({ scene: path.basename(sessionDir), truthId, bestScale: best, bones: [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [0, 11], [0, 12], ...T.BONES.filter(([a]) => a >= T.POSE_N), [15, T.HAND0.l], [16, T.HAND0.r]], frames }), { mode: 0o600 });
    console.log(JSON.stringify({ frames: frames.length, out }));
}

async function main() {
    const [cmd, sessionDir, id] = argv;
    if (cmd === 'run') return run(sessionDir, id);
    if (cmd === 'subsets') return subsets(sessionDir, id);
    if (cmd === 'export') return exportTrack(sessionDir, id);
    console.error('usage: capture-truth.js run|subsets|export <session dir> <reader id | truth id> [options]; see the header');
    process.exit(2);
}

if (require.main === module) {
    main().catch((e) => { console.error(process.env.TRUTH_DEBUG ? e.stack : e.message); process.exit(1); });
}

module.exports = { cursorOf, seriesWriter, gzOut, score, scorer, bestScale, crossOrder, closest, merged, runTruth, truthOf, camsOf, checkCalib, windowsOf, keepOf, eachWindow, buildPart, DEFAULTS };
