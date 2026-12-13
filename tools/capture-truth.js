#!/usr/bin/env node
'use strict';

/**
 * 3D from the views (HANDOFF-vtuber-capture CAP-5): a session's readings and its calibration into <session>/truth/<truth id>/.
 *
 *   node tools/capture-truth.js run <session dir> <reader id> --calib <calib id> [--cams 0,1,2] [--plant-swaps <per mille>] [--no-write]
 *     The truth (captureTruth.buildTruth) written as meta.json, raw.jsonl.gz, track.jsonl.gz and noise.json; for a made scene (truth.json)
 *     also score.json: wrist and elbow error at the true scale, the crossing order, the misreads caught, the swaps fixed.
 *   node tools/capture-truth.js subsets <session dir> <reader id> --calib <calib id> --cams 0,1,2
 *     The cameras together and each pair: each pair's error against all of them, and its coverage per joint (nothing written).
 *   node tools/capture-truth.js export <session dir> <truth id> --from <s> --to <s> --out <file.json>
 *     The truth's track beside the scene's (both in the front camera's axes, at the true scale), for a picture.
 *
 * Nothing is written outside <session>/truth/ (export writes where it's told, the caller's file).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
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

const DEFAULTS = Object.freeze({ minVis: 0.5, hz: 60, lines: { k: 3, minPx: 15 }, track: { accel: 25, maxGapMs: 150 }, swaps: true });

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
    if (a && ks.includes(a.k) && !(a.fit && a.fit.p50 <= maxP50)) why.add(`camera ${a.k} was added without passing the add's fit (${a.fit ? `median miss ${a.fit.p50} px` : 'none recorded'})`);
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

/**
 * A camera's rows whose exposure is inside the segment: its exposure time on the front clock (session time `at` less the camera's offset
 * d, as gridOf takes it), in [from, to). The segments' bounds are on that clock: driftCheck splits at the front camera's frame times (the
 * front's d is 0). So a grid sample near a bump never takes a bumped camera's frame from the other side of it (CAP-5 review).
 */
const inSegment = (rows, seg, d) => rows.filter((x) => (seg.from == null || x.at - d >= seg.from) && (seg.to == null || x.at - d < seg.to));

/** The truth for cameras ks: per calibration segment (a bumped camera's before and after), the passes; the segments' grids share the clock. */
function runTruth(sessionDir, readId, cal, ks, settings) {
    const t0 = Date.now();
    const segs = cal.segments && cal.segments.length ? cal.segments : [{ from: null, to: null, cameras: cal.cameras }];
    const out = [];
    let tLoad = 0;
    for (const seg of segs) {
        const cams = camsOf(cal, ks, seg);
        const tl = Date.now();
        const tracks = ks.map((k, c) => T.readTrack(inSegment(rowsOf(sessionDir, readId, k), seg, cams[c].d), cams[c], { minVis: settings.minVis }));
        tLoad += Date.now() - tl;
        const planted = settings.plantSwaps ? plantSwaps(tracks, settings.plantSwaps) : null;
        const res = T.buildTruth(tracks, cams, { hz: settings.hz, from: seg.from == null ? -Infinity : seg.from, to: seg.to == null ? Infinity : seg.to, lines: settings.lines, track: settings.track, swaps: settings.swaps, despike: settings.despike });
        out.push({ seg, cams, tracks, planted, res });
    }
    return { parts: out, ms: { load: tLoad, total: Date.now() - t0 }, rssMb: memMb() };
}

/** The parts' series on one grid (the segments are on one 60 Hz clock): the frame lines with global sample numbers. */
function merged(parts, key) {
    const grid0 = parts[0].res.grid;
    let t0 = Math.min(...parts.map((p) => p.res.grid.t0)), end = Math.max(...parts.map((p) => p.res.grid.t0 + (p.res.grid.n - 1) * p.res.grid.step));
    if (!Number.isFinite(t0)) { t0 = 0; end = -1; }
    const grid = { hz: grid0.hz, step: grid0.step, t0, n: Math.max(0, Math.round((end - t0) / grid0.step) + 1) };
    const s = T.newSeries(grid.n);
    for (const p of parts) {
        const off = Math.round((p.res.grid.t0 - t0) / grid.step), src = p.res[key];
        for (let i = 0; i < src.n; i += 1) {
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
    const truth = readJson(path.join(sessionDir, 'truth.json'));
    const evFile = path.join(sessionDir, 'noise-events.jsonl.gz');
    const events = fs.existsSync(evFile) ? new Map(readLines(evFile).map((e) => [`${e.k}:${e.n}`, e])) : null;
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
    const swaps = { scene: 0, planted: 0, was: 0, fixed: 0, falseFrames: 0, frames: 0 };
    const bySeg = [];
    for (const part of run.parts) {
        const { res, cams, tracks, planted } = part, { grid, raw, track } = res;
        const after = part.seg.from != null, L = lags(truth, tracks, ks), best = bestScale(truth, cams, ks, fk, after);
        const lag0 = L[0].lag - cams[0].d; // (the front clock's lag, from the first camera here: its lag less its offset)
        const inSeg = (tau) => (part.seg.from == null || tau >= part.seg.from) && (part.seg.to == null || tau < part.seg.to);
        bySeg.push({ from: part.seg.from, to: part.seg.to, bestScale: r(best, 1e5) });
        const toFront = (X) => C.add(C.mulRv(front.R, X), front.t), up = C.mulRv(front.R, [0, 1, 0]);
        for (let i = 0; i < grid.n; i += 1) {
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
        if (!events) continue;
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
    }
    const rate = (a, b) => (b ? r(a / b, 1e4) : null);
    const sum = (cells) => cells.reduce((o, x) => { for (const k of Object.keys(o)) o[k] += x[k]; return o; }, cell());
    const rates = (x) => ({ ...x, caughtRate: rate(x.caught, x.misread), falseRate: rate(x.dropped, x.clean), calledCaughtRate: rate(x.caughtCalled, x.misread), calledFalseRate: rate(x.called, x.clean), conflictRate: rate(x.conflict, x.clean) });
    const groups = (l) => Object.fromEntries(G.map((g, gi) => [g, pcts(l[gi])]));
    const all = (key) => pcts([...err[key][2], ...err[key][3]]);
    return {
        units: 'cm, at the true scale (the camera centres\' best fit); shoulderScale: as solved', segments: bySeg,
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
    return { ...DEFAULTS, despike: opt('despike', 'hands'), cams: ks, plantSwaps: opt('plant-swaps') ? Number(opt('plant-swaps')) : 0 };
}

function run(sessionDir, readId) {
    const calibId = safeId(opt('calib'));
    const cal = readJson(path.join(sessionDir, 'calib', calibId, 'calib.json'));
    const ks = opt('cams') ? opt('cams').split(',').map(Number) : cal.cameras.map((c) => c.k);
    checkCalib(cal, ks);
    const settings = settingsOf(ks);
    const id = T.truthId(readId, calibId, settings);
    // (A run with planted swaps is a test of sabotaged readings: never written as truth.)
    const noWrite = flag('no-write') || settings.plantSwaps > 0;
    if (!noWrite && fs.existsSync(path.join(sessionDir, 'truth', id))) throw new Error(`${id} is written already`);
    const t0 = Date.now();
    const R = runTruth(sessionDir, readId, cal, ks, settings);
    const tBuild = Date.now();
    const raw = merged(R.parts, 'raw'), track = merged(R.parts, 'track');
    const p0 = R.parts[0];
    // (The noise model and the residual pattern, from the first part's cameras; the bones from every part.)
    const noise = T.noiseFrom(p0.res, p0.cams, (c) => rowsOf(sessionDir, readId, ks[c]));
    const pattern = T.residualPattern(p0.res, p0.tracks, p0.cams);
    const tNoise = Date.now();
    const sc = fs.existsSync(path.join(sessionDir, 'truth.json')) ? score(sessionDir, R, ks, cal.front) : null;
    const tScore = Date.now();
    const rawText = T.frameLines(raw.s, raw.grid), trackText = T.frameLines(track.s, track.grid);
    const files = { 'raw.jsonl.gz': zlib.gzipSync(rawText), 'track.jsonl.gz': zlib.gzipSync(trackText) };
    const rv = (v) => (Array.isArray(v) ? v.map(rv) : v == null || typeof v !== 'object' ? r(v) : rl(v));
    const rl = (o) => Object.fromEntries(Object.entries(o).map(([k2, v]) => [k2, rv(v)]));
    const counts = R.parts.map((p) => p.res.counts), linesOut = R.parts.map((p) => ({ first: rl(p.res.lines.first), final: rl(p.res.lines.final), retest: rl(p.res.lines.retest) }));
    const meta = {
        kind: 'lbcbot-capture-truth3d', v: T.TRUTH_V, id, reader: readId, calib: calibId, settings, session: path.basename(sessionDir), made: new Date().toISOString(),
        units: 'metres at the calibration\'s scale, in the front camera\'s axes (x right, y down, z forward); t: ms on the front camera\'s session clock',
        format: 'raw.jsonl.gz (the views\' own 3D at each grid sample, one-view guesses flagged) and track.jsonl.gz (the smoothed track, bones held): one JSON line a sample {i, t, j: [[joint, x, y, z, sigma, views, flags], ...]}; x, y, z and sigma in 0.1 mm integers; views: a bit per camera in `cameras` order; flags: the `flags` bits',
        grid: { hz: raw.grid.hz, stepMs: r(raw.grid.step, 1e6), t0: r(raw.grid.t0, 1e3), n: raw.grid.n },
        // (The bit order and each camera's name and size; d here is the first segment's: each segment's own cameras are in `segments`.)
        cameras: p0.cams.map((c, i) => ({ bit: i, k: c.k, name: c.name, fps: c.fps, w: c.w, h: c.h, d: c.d })),
        joints: T.JOINT_NAMES, groups: T.GROUPS, flags: Object.fromEntries(Object.entries(T.F).map(([k, v]) => [k, { bit: v, means: T.FLAG_NAMES[v] }])), oneViewSigmaM: T.ONE_SIGMA_M,
        segments: R.parts.map((p) => ({ from: p.seg.from, to: p.seg.to, gridT0: r(p.res.grid.t0, 1e3), n: p.res.grid.n, cameras: segCams(p.cams) })),
        bones: R.parts.map((p) => p.res.bones.filter((b) => b.len).map((b) => ({ a: T.JOINT_NAMES[b.a], b: T.JOINT_NAMES[b.b], n: b.n, lenM: r(b.len, 1e5), spreadM: r(b.spread, 1e5) }))),
        lines: linesOut, counts,
        coverage: { raw: roundMap(T.coverage(raw.s)), track: roundMap(T.coverage(track.s)) },
        cost: { loadMs: R.ms.load, buildMs: tBuild - t0 - R.ms.load, passesMs: R.parts.map((p) => p.res.ms), noiseMs: tNoise - tBuild, scoreMs: tScore - tNoise, rssMb: R.rssMb, rawBytes: files['raw.jsonl.gz'].length, trackBytes: files['track.jsonl.gz'].length },
    };
    files['meta.json'] = JSON.stringify(meta, null, 1);
    files['noise.json'] = JSON.stringify({ kind: 'lbcbot-capture-noise', v: 1, from: id, model: noise.model, perJoint: noise.perJoint, pattern, bones: meta.bones }, null, 1);
    if (sc) files['score.json'] = JSON.stringify(sc, null, 1);
    const dir = noWrite ? null : T.writeTruth(sessionDir, id, files);
    const covKeys = ['left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_hand.wrist', 'right_hand.middle_finger_mcp', 'nose', 'left_hip'];
    const summary = { id, dir, coverage: Object.fromEntries(covKeys.map((k2) => [k2, [meta.coverage.raw[k2], meta.coverage.track[k2]]])), cost: meta.cost, lines: linesOut, counts, score: sc && { wristElbow: sc.wristElbow, joints: sc.joints, crossing: sc.crossing, misreads: sc.misreads, handsSidedRight: sc.handsSidedRight, swaps: sc.swaps, segments: sc.segments } };
    console.log(JSON.stringify(summary, null, 1));
    return { R, meta, sc, raw, track };
}
/** A segment's cameras for the meta, in bit order: each one's offset and its pose and lens as solved for that segment. */
const segCams = (cams) => cams.map((c, i) => ({ bit: i, k: c.k, d: r(c.d, 1e4), R: c.R.map((x) => r(x, 1e7)), t: c.t.map((x) => r(x, 1e6)), f: r(c.f, 1e3), cx: r(c.cx, 1e3), cy: r(c.cy, 1e3), k1: r(c.k1, 1e6), k2: r(c.k2, 1e6) }));
const roundMap = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, r(v, 1e4)]));

/* ---- Subsets: the cameras together, and each pair --------------------------------------------------------------------------------- */

function subsets(sessionDir, readId) {
    const calibId = safeId(opt('calib'));
    const cal = readJson(path.join(sessionDir, 'calib', calibId, 'calib.json'));
    const ks = (opt('cams') || '0,1,2').split(',').map(Number);
    checkCalib(cal, ks);
    const settings = settingsOf(ks);
    const hasTruth = fs.existsSync(path.join(sessionDir, 'truth.json'));
    const full = runTruth(sessionDir, readId, cal, ks, settings);
    const fullScore = hasTruth ? score(sessionDir, full, ks, cal.front) : null;
    const truth = hasTruth ? readJson(path.join(sessionDir, 'truth.json')) : null;
    const best = truth ? bestScale(truth, full.parts[0].cams, ks, cal.front) : 1;
    const F = full.parts[0].res;
    const out = { calib: calibId, cams: ks, all: { coverage: pickCov(T.coverage(F.raw)), score: fullScore && { wristElbow: fullScore.wristElbow, joints: fullScore.joints, crossing: fullScore.crossing.orderRight } }, pairs: [] };
    for (let a = 0; a < ks.length; a += 1) {
        for (let b = a + 1; b < ks.length; b += 1) {
            const pk = [ks[a], ks[b]];
            const pr = runTruth(sessionDir, readId, cal, pk, settingsOf(pk));
            const P = pr.parts[0].res, off = Math.round((P.grid.t0 - F.grid.t0) / F.grid.step);
            const G = T.GROUPS.map(() => []), cov = {};
            for (const j of T.ORDER) {
                let inFull = 0, both = 0;
                for (let i = 0; i < P.grid.n; i += 1) {
                    const fi = i + off;
                    if (fi < 0 || fi >= F.grid.n || !T.isTruth(F.raw, fi, j)) continue;
                    inFull += 1;
                    if (!T.isTruth(P.raw, i, j)) continue;
                    both += 1;
                    if (T.has(P.track, i, j) && T.has(F.track, fi, j)) G[T.groupOf(j)].push(C.norm(C.sub(T.at3(P.track, i, j), T.at3(F.track, fi, j))) * best * 100);
                }
                cov[T.JOINT_NAMES[j]] = inFull ? r(both / inFull, 1e3) : null;
            }
            const sc = hasTruth ? score(sessionDir, pr, pk, cal.front) : null;
            out.pairs.push({
                cams: pk, vsAllCm: Object.fromEntries(T.GROUPS.map((g, gi) => [g, pcts(G[gi])])), wristElbowVsAllCm: pcts([...G[2], ...G[3]]),
                coverageOfAll: pickCov(cov), coverageAll: pickCov(T.coverage(P.raw)), score: sc && { wristElbow: sc.wristElbow, crossing: sc.crossing.orderRight },
            });
        }
    }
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

function main() {
    const [cmd, sessionDir, id] = argv;
    if (cmd === 'run') return run(sessionDir, id);
    if (cmd === 'subsets') return subsets(sessionDir, id);
    if (cmd === 'export') return exportTrack(sessionDir, id);
    console.error('usage: capture-truth.js run|subsets|export <session dir> <reader id | truth id> [options]; see the header');
    process.exit(2);
}

if (require.main === module) {
    try { main(); } catch (e) { console.error(process.env.TRUTH_DEBUG ? e.stack : e.message); process.exit(1); }
}

module.exports = { score, bestScale, crossOrder, closest, merged, runTruth, camsOf, checkCalib };
