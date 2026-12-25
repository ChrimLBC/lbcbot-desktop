'use strict';

/**
 * 3D from the views, and the truth format (HANDOFF-vtuber-capture CAP-5, capture-plan.md §2.4, §2.6, §2.9, §2.11). Plain Node, on
 * CAP-4's maths (tools/captureCalib.js: the camera model, the linear solve and its robust refine); no solver library.
 *
 * buildTruth's passes, in order:
 *  1. the session's lines: per joint group, 3× the median reprojection error of the views against their own robust point, and over 15 px;
 *  2. the left-right swap test, per camera frame: the frame's side joints as read and swapped, against the other views' points (with one
 *     other view, the body's handedness decides which of the two is swapped);
 *  3. CAP-4's despike, then the leave-one-view-out misread catch per reading (with two views, the epipolar conflict);
 *  4. the pose on the session's 60 Hz grid, each view weighted by its confidence and its distance to a real frame; the pose's track;
 *  5. the hands sided by nearness to the pose's 3D wrists, then by their 3D agreement across views; their despike and catch;
 *  6. every reading tested again against the track (continuity settles what the views alone can't), then the grid and the track once
 *     more: one-view joints get their monocular guess and a wide σ, and the track holds each bone to the session's length.
 *
 * Times: the front camera's session clock (ms). Camera c's own session time for the same instant is that plus cams[c].d (CAP-4's d).
 * Space: the calibration's (the front camera's axes: x right, y down, z forward; metres at the calibration's scale).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const C = require('./captureCalib');
const S = require('./captureScene');
const { FOLLOW } = require('./captureFollow');

/** The truth's own version: a change to how it's made or written is a new number, so a new id and a new folder. */
const TRUTH_V = 4; // (2: the hand pass scores both labellings on the same points, CAP-5 review; 3: pair lines, the path settles conflicts, CAP-5b;
// 4: swaps and hand sides decided over runs of frames, CAP-5c)

/* ---- The joint registry: Pose's 33 (legs included), then the left hand's 21, then the right's (plan §2.9) ---------------------------- */

const POSE_N = 33, HAND0 = Object.freeze({ l: 33, r: 54 }), NJ = 75;
const JOINT_NAMES = Object.freeze([...S.POSE_NAMES, ...S.HAND_NAMES.map((n) => `left_hand.${n}`), ...S.HAND_NAMES.map((n) => `right_hand.${n}`)]);
/** Groups 0-5 are CAP-4's (its per-camera spreads are kept by these); hips and legs are a seventh. */
const GROUPS = Object.freeze(['head', 'shoulder', 'elbow', 'wrist', 'knuckle', 'hand', 'hip']);
const groupOf = (j) => (j >= POSE_N ? 5 : j <= 10 ? 0 : j <= 12 ? 1 : j <= 14 ? 2 : j <= 16 ? 3 : j <= 22 ? 4 : 6);
const POSE_JOINTS = Object.freeze(Array.from({ length: POSE_N }, (_, j) => j));
const HAND_JOINTS = Object.freeze(Array.from({ length: 42 }, (_, i) => POSE_N + i));

/** Each pose joint's mirror partner (Pose's own pairs: eyes, ears, mouth, then 11/12 … 31/32); the nose is its own. */
const PARTNER = (() => {
    const p = Array.from({ length: POSE_N }, (_, j) => j);
    const pair = (a, b) => { p[a] = b; p[b] = a; };
    pair(1, 4); pair(2, 5); pair(3, 6); pair(7, 8); pair(9, 10);
    for (let j = 11; j < POSE_N; j += 2) pair(j, j + 1);
    return Object.freeze(p);
})();
/** The side joints the swap test reads (both of each pair; legs left out, they are rarely in the picture). */
const SIDE = Object.freeze([1, 2, 3, 7, 9, 11, 13, 15, 17, 19, 21, 23].flatMap((a) => [a, PARTNER[a]]));

/** Each joint's parent (for the one-view guess): the arm chains from the shoulders, the face from the nose, each hand from Pose's wrist. */
const PARENT = (() => {
    const p = new Array(NJ).fill(-1);
    for (let j = 1; j <= 10; j += 1) p[j] = 0;
    Object.assign(p, { 13: 11, 15: 13, 17: 15, 19: 15, 21: 15, 14: 12, 16: 14, 18: 16, 20: 16, 22: 16, 23: 11, 24: 12, 25: 23, 27: 25, 29: 27, 31: 27, 26: 24, 28: 26, 30: 28, 32: 28 });
    for (const [s, w] of [['l', 15], ['r', 16]]) {
        const b = HAND0[s];
        p[b] = w;
        for (const f of [1, 5, 9, 13, 17]) { p[b + f] = b; p[b + f + 1] = b + f; p[b + f + 2] = b + f + 1; p[b + f + 3] = b + f + 2; }
    }
    return Object.freeze(p);
})();
/** Parents before children. */
const ORDER = Object.freeze((() => {
    const out = [], seen = new Set();
    const visit = (j) => { if (seen.has(j)) return; if (PARENT[j] >= 0) visit(PARENT[j]); seen.add(j); out.push(j); };
    for (let j = 0; j < NJ; j += 1) visit(j);
    return out;
})());
/** The bones the track holds to the session's length: shoulders, upper arms, forearms; each hand's finger chains and palm. */
const BONES = Object.freeze([[11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
    ...['l', 'r'].flatMap((s) => {
        const b = HAND0[s], list = [];
        for (const f of [1, 5, 9, 13, 17]) for (let i = 0; i < 4; i += 1) list.push([i ? b + f + i - 1 : b, b + f + i]);
        return [...list, [b + 5, b + 9], [b + 9, b + 13], [b + 13, b + 17]];
    })]);

/** The flags on a joint's sample. */
const F = Object.freeze({ ONE: 1, MISREAD: 2, SWAP: 4, CONFLICT: 8, BRIDGED: 16 });
const FLAG_NAMES = Object.freeze({ 1: 'seen by one', 2: 'a view misread', 4: 'a view swapped', 8: 'views conflict', 16: 'bridged by the track' });
/** A reading's state. */
const R = Object.freeze({ NONE: 0, KEPT: 1, DESPIKED: 2, MISREAD: 3, CONFLICT: 4, OFFTRACK: 5 });

const ONE_SIGMA_M = 0.1;

/* ---- A camera's readings -------------------------------------------------------------------------------------------------------------- */

/**
 * A camera's reader rows as a track: per frame (sorted by session time) each joint's pixel, whether it's read (`read`, as read; `ok`, read
 * and not dropped since), its confidence (Pose's visibility × presence; a hand's score) and its state; the hands as read, not yet sided.
 */
function readTrack(rows, cam, { minVis = 0.5 } = {}) {
    const list = rows.filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
    const n = list.length, J = NJ;
    const tr = {
        k: cam.k, name: cam.name, n, J, at: new Float64Array(n), row: new Int32Array(n), pos: new Float32Array(n * J * 2), ok: new Uint8Array(n * J),
        read: new Uint8Array(n * J), conf: new Float32Array(n * J), state: new Uint8Array(n * J), swapped: new Uint8Array(n), flipped: new Uint8Array(n), hands: new Array(n).fill(null),
    };
    list.forEach((fr, i) => {
        tr.at[i] = fr.at;
        tr.row[i] = fr.row != null ? fr.row : fr.n != null ? fr.n : i;
        const W = fr.w || cam.w, H = fr.h || cam.h, img = fr.pose && fr.pose.img;
        if (img) {
            for (let j = 0; j < POSE_N && j < img.length; j += 1) {
                const q = img[j];
                if (!q || !(q[3] >= minVis)) continue;
                put(tr, i, j, q[0] * W - 0.5, q[1] * H - 0.5, q[3] * (q[4] == null ? 1 : q[4]));
            }
        }
        const hands = (fr.hands || []).filter((hd) => hd.img && hd.img.length === 21 && !(hd.score < 0.5));
        if (hands.length) tr.hands[i] = hands.map((hd) => ({ pts: Float32Array.from(hd.img.flatMap((q) => [q[0] * W - 0.5, q[1] * H - 0.5])), score: hd.score == null ? 1 : hd.score, label: hd.label, side: hd.side }));
    });
    const gaps = [];
    for (let i = 1; i < n; i += 1) gaps.push(tr.at[i] - tr.at[i - 1]);
    tr.dt = gaps.length ? C.quantile(gaps, 0.5) : 1000 / (cam.fps || 30);
    tr.fps = 1000 / tr.dt;
    tr.w = cam.w || (list[0] && list[0].w);
    tr.h = cam.h || (list[0] && list[0].h);
    return tr;
}
function put(tr, i, j, u, v, conf) {
    const x = i * tr.J + j;
    tr.pos[x * 2] = u; tr.pos[x * 2 + 1] = v; tr.ok[x] = 1; tr.read[x] = 1; tr.conf[x] = conf; tr.state[x] = R.KEPT;
}
function clear(tr, i, j) { const x = i * tr.J + j; tr.ok[x] = 0; tr.read[x] = 0; tr.state[x] = R.NONE; }

/** Exchanges two joints' readings in frame i (a swap undone, a hand re-sided). */
function exchange(tr, i, a, b) {
    const A = i * tr.J + a, B = i * tr.J + b;
    for (const arr of [tr.ok, tr.read, tr.conf, tr.state]) { const x = arr[A]; arr[A] = arr[B]; arr[B] = x; }
    for (let c = 0; c < 2; c += 1) { const x = tr.pos[A * 2 + c]; tr.pos[A * 2 + c] = tr.pos[B * 2 + c]; tr.pos[B * 2 + c] = x; }
}
function swapPose(tr, i) { for (let j = 1; j < POSE_N; j += 1) if (PARTNER[j] > j) exchange(tr, i, j, PARTNER[j]); tr.swapped[i] ^= 1; }
function flipHands(tr, i) { for (let p = 0; p < 21; p += 1) exchange(tr, i, HAND0.l + p, HAND0.r + p); tr.flipped[i] ^= 1; }

/**
 * Joint j at session time t from its kept readings: cubic Hermite between the kept frames either side (dropped frames between them
 * bridged, up to `span` ms apart), into out { u, v, du, dv (px a ms), dist (ms to the nearer real frame), conf }. False when there are
 * no kept frames either side close enough.
 */
function sampleOk(tr, j, t, out, span = 3.2 * tr.dt) {
    const { at, n, J, pos, ok } = tr;
    const k = C.frameAt(tr, t);
    if (k < 0) return false;
    const OK = (i) => ok[i * J + j] === 1;
    const P = (i, c) => pos[(i * J + j) * 2 + c];
    if (t - at[k] < 1e-6 && OK(k)) { out.u = P(k, 0); out.v = P(k, 1); out.du = 0; out.dv = 0; out.dist = 0; out.conf = tr.conf[k * J + j]; return true; }
    let a = k;
    while (a >= 0 && !OK(a) && t - at[a] < span) a -= 1;
    if (a < 0 || !OK(a)) return false;
    let b = k + 1;
    while (b < n && !OK(b) && at[b] - t < span) b += 1;
    if (b >= n || !OK(b) || at[b] - at[a] > span) return false;
    let p = a - 1;
    while (p >= 0 && !OK(p) && at[a] - at[p] < span) p -= 1;
    let q = b + 1;
    while (q < n && !OK(q) && at[q] - at[b] < span) q += 1;
    const hasP = p >= 0 && OK(p) && at[a] - at[p] <= span, hasQ = q < n && OK(q) && at[q] - at[b] <= span;
    const h = at[b] - at[a], s = (t - at[a]) / h, s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    const d00 = 6 * s2 - 6 * s, d10 = 3 * s2 - 4 * s + 1, d01 = -6 * s2 + 6 * s, d11 = 3 * s2 - 2 * s;
    for (let c = 0; c < 2; c += 1) {
        const p0 = P(a, c), p1 = P(b, c), lin = (p1 - p0) / h;
        const m0 = hasP ? (p1 - P(p, c)) / (at[b] - at[p]) : lin, m1 = hasQ ? (P(q, c) - p0) / (at[q] - at[a]) : lin;
        const val = h00 * p0 + h10 * h * m0 + h01 * p1 + h11 * h * m1, der = (d00 * p0 + d10 * h * m0 + d01 * p1 + d11 * h * m1) / h;
        if (c === 0) { out.u = val; out.du = der; } else { out.v = val; out.dv = der; }
    }
    out.dist = Math.min(t - at[a], at[b] - t);
    out.conf = tr.conf[(out.dist === t - at[a] ? a : b) * J + j];
    return true;
}
const newSample = () => ({ u: 0, v: 0, du: 0, dv: 0, dist: 0, conf: 1 });

/* ---- One point from its views ------------------------------------------------------------------------------------------------------- */

/** The interpolation's share of a view's spread: this much of the way the joint moves over the time to the nearer real frame. */
const INTERP_K = 0.1;

/** A view's spread (px) for group g: the calibration's for that camera and group (CAP-4's sigmaFrom), floored. */
const spreadOf = (cam, g) => Math.max(1, (cam.sig && cam.sig[g === 6 ? 1 : g]) || 3);

/**
 * Joint j's views at front-clock time tau: each camera but `skip` with a kept reading close enough, weighted by its confidence over its
 * spread and the interpolation's (the distance to a real frame times the joint's speed).
 */
function viewsAt(tracks, cams, j, tau, skip = -1, smp = newSample()) {
    const out = [], g = groupOf(j);
    for (let c = 0; c < tracks.length; c += 1) {
        if (c === skip || !sampleOk(tracks[c], j, tau + cams[c].d, smp)) continue;
        const sg = spreadOf(cams[c], g), it = INTERP_K * Math.hypot(smp.du, smp.dv) * smp.dist;
        out.push({ c, cam: cams[c], u: smp.u, v: smp.v, w: Math.max(0.05, smp.conf) / (sg * sg + it * it), dist: smp.dist });
    }
    return out;
}
/** Camera c's own reading of joint j in its frame i, as a view. */
function viewOf(tracks, cams, c, i, j) {
    const tr = tracks[c], x = i * tr.J + j, sg = spreadOf(cams[c], groupOf(j));
    return { c, cam: cams[c], u: tr.pos[x * 2], v: tr.pos[x * 2 + 1], w: Math.max(0.05, tr.conf[x]) / (sg * sg), dist: 0 };
}

/**
 * A point from ≥ 2 views: the weighted linear solve and the robust refine (CAP-4's triangulate), each view's reprojection error (px),
 * and σ (m): the per-axis RMS of the point's covariance from the views' weights.
 */
function pointOf(views, cauchy = 8) {
    if (views.length < 2) return null;
    const X = C.triangulate(views, { refine: 6, c: cauchy });
    if (!X) return null;
    const P = C.newProj(true), err = new Array(views.length);
    let h00 = 0, h01 = 0, h02 = 0, h11 = 0, h12 = 0, h22 = 0;
    for (let i = 0; i < views.length; i += 1) {
        const o = views[i];
        if (!C.projJ(o.cam, X, P)) return null;
        err[i] = Math.hypot(P.u - o.u, P.v - o.v);
        const J = P.Jx, w = o.w;
        h00 += w * (J[0] * J[0] + J[3] * J[3]); h01 += w * (J[0] * J[1] + J[3] * J[4]); h02 += w * (J[0] * J[2] + J[3] * J[5]);
        h11 += w * (J[1] * J[1] + J[4] * J[4]); h12 += w * (J[1] * J[2] + J[4] * J[5]); h22 += w * (J[2] * J[2] + J[5] * J[5]);
    }
    const c00 = h11 * h22 - h12 * h12, c11 = h00 * h22 - h02 * h02, c22 = h00 * h11 - h01 * h01;
    const det = h00 * c00 - h01 * (h01 * h22 - h12 * h02) + h02 * (h01 * h12 - h11 * h02);
    const sigma = det > 0 ? Math.sqrt((c00 + c11 + c22) / det / 3) : Infinity;
    return { X, err, sigma };
}
const maxOf = (a) => { let m = -Infinity; for (const x of a) if (x > m) m = x; return m; };

/** The world's up in the calibration's axes: against the cameras' mean down (their y), which holds while the cameras stand level. */
function upOf(cams) {
    let y = [0, 0, 0];
    for (const c of cams) y = C.add(y, [c.R[3], c.R[4], c.R[5]]);
    return C.scale(C.unit(y), -1);
}
/** Whether a body's left is on its left: with y up and the body's front = (left shoulder - right) × up, the nose is in front. */
function handed(L, Rt, nose, up) {
    const f = C.cross(C.sub(L, Rt), up), mid = C.scale(C.add(L, Rt), 0.5);
    return C.dot(C.sub(nose, mid), f) > 0;
}

/* ---- The session's lines ------------------------------------------------------------------------------------------------------------ */

/** The session's grid: 60 Hz on the front clock over the time any camera saw. */
function gridOf(tracks, cams, { hz = 60, from = -Infinity, to = Infinity } = {}) {
    let a = Infinity, b = -Infinity;
    tracks.forEach((tr, c) => { if (tr.n) { a = Math.min(a, tr.at[0] - cams[c].d); b = Math.max(b, tr.at[tr.n - 1] - cams[c].d); } });
    a = Math.max(a, from); b = Math.min(b, to);
    // (By sample number: the last sample is floor(b / step) wherever the grid starts, so a window ending a session has the same last sample
    // as the whole session (from a window's t0, (b - t0) / step can round down at a sample exactly on b).)
    const step = 1000 / hz, k0 = Math.ceil(a / step), t0 = k0 * step, k1 = Math.floor(b / step), n = Number.isFinite(a) && k1 >= k0 ? k1 - k0 + 1 : 0;
    return { hz, step, t0, n };
}

/**
 * The session's lines per camera and group (px; a camera's pixels are its own size: its focal length over its distance), each `k` × a
 * median over the session (every `every`-th grid sample), never under `minPx`:
 *  - loo, for a reading against the other views' point: the median of the camera's errors against the point of the others (≥ 3 views);
 *  - agree, for views solved together (do they agree?): the median of the camera's errors in two-view solves;
 *  - pair, the same per pair of cameras (pair[a][b]: camera a's errors solved with b), from every pair the sample's views make. A two-view
 *    solve shares the pair's disagreement by the views' weights, so a camera's share depends on its partner (CAP-5 review: the line learnt
 *    from the first pair only had the front camera's elbows at 71 px with the left camera and 15 px with the right).
 */
function sessionLines(tracks, cams, grid, joints, { k = 3, minPx = 15, every = 3, pairEvery = 2, pairs = false } = {}) {
    const lists = () => tracks.map(() => GROUPS.map(() => []));
    const loo = lists(), agree = lists(), fitL = {}, smp = newSample(), P = C.newProj(false);
    const pairL = tracks.map(() => tracks.map(() => GROUPS.map(() => [])));
    let nth = 0;
    for (let n = 3; n <= tracks.length; n += 1) fitL[n] = lists();
    for (let gi = 0; gi < grid.n; gi += every) {
        const tau = grid.t0 + gi * grid.step;
        for (const j of joints) {
            const vs = viewsAt(tracks, cams, j, tau, -1, smp);
            if (vs.length < 2) continue;
            const g = groupOf(j), q2 = pointOf(vs.slice(0, 2));
            if (q2) { agree[vs[0].c][g].push(q2.err[0]); agree[vs[1].c][g].push(q2.err[1]); pairL[vs[0].c][vs[1].c][g].push(q2.err[0]); pairL[vs[1].c][vs[0].c][g].push(q2.err[1]); }
            // (Every pair's own line only when asked (--two-view): CAP-5b review low, ~40% of this pass's time for lines then dropped.)
            if (pairs && vs.length > 2 && (nth += 1) % pairEvery === 0) {
                for (let a = 0; a < vs.length; a += 1) {
                    for (let b = a + 1; b < vs.length; b += 1) {
                        if (a === 0 && b === 1) continue;
                        const qp = pointOf([vs[a], vs[b]]);
                        if (qp) { pairL[vs[a].c][vs[b].c][g].push(qp.err[0]); pairL[vs[b].c][vs[a].c][g].push(qp.err[1]); }
                    }
                }
            }
            if (vs.length < 3) continue;
            const qa = pointOf(vs);
            if (qa) for (let i = 0; i < vs.length; i += 1) fitL[vs.length][vs[i].c][g].push(qa.err[i]);
            for (let o = 0; o < vs.length; o += 1) {
                const q = pointOf(vs.filter((_, x) => x !== o));
                if (q && C.projJ(vs[o].cam, q.X, P)) loo[vs[o].c][g].push(Math.hypot(P.u - vs[o].u, P.v - vs[o].v));
            }
        }
    }
    const med = (l) => l.map((byG) => byG.map((x) => (x.length >= 20 ? C.quantile(x, 0.5) : null)));
    const line = (m, kk) => m.map((byG) => byG.map((x) => Math.max(minPx, x == null ? 0 : kk * x)));
    const looMedian = med(loo), agreeMedian = med(agree), kk = (k * 1.1774) / 0.6745, looLine = line(looMedian, k);
    // (k × the median is a line in σ: a reading's error against the others' point is two-dimensional (its median 1.18σ, so 3× is 3.5σ);
    // a two-view solve's error is the views' epipolar distance shared, one-dimensional (its median 0.67σ), so the same 3.5σ is 5.2×. A
    // solve of n ≥ 3 views keeps 2 - 3/n of each view's two dimensions (1 for three, 1.25 for four): the same 5.2× is 3.5-4σ there. Each
    // count has its own line, as its errors run larger with more views; one without enough samples borrows the loo line.)
    const fit = {};
    for (let n = 3; n <= tracks.length; n += 1) fit[n] = med(fitL[n]).map((byG, c) => byG.map((x, g) => (x == null ? looLine[c][g] : Math.max(minPx, kk * x))));
    const agreeLine = line(agreeMedian, kk);
    // (A pair without enough samples borrows the camera's two-view line.)
    const pair = pairL.map((byB, a) => byB.map((byG, b) => (a === b ? null : byG.map((x, g) => (x.length >= 20 ? Math.max(minPx, kk * C.quantile(x, 0.5)) : agreeLine[a][g])))));
    return { k, minPx, looMedian, agreeMedian, loo: looLine, agree: agreeLine, pair: pairs ? pair : null, fit, n: loo.map((byG) => byG.map((x) => x.length)) };
}
/** The line a solve of these views is held to: the two-view line, or the line for its count. */
const fitOf = (lines, n) => (n <= 2 ? lines.agree : lines.fit[n] || lines.loo);
/** Camera a's line in a two-view solve with camera b. */
// (No floor: a pair's line is learnt mostly where a third view also reads, the easy frames. On render-1 a 15 px pair line under a 38 px
// camera line split its crossings into conflicts (measured 104 → 37); flooring it at the camera's line let wrong order in (93%). So the
// pair lines are used only with --two-view.)
const pairLine = (lines, a, b, g) => (lines.pair && lines.pair[a] && lines.pair[a][b] ? lines.pair[a][b][g] : lines.agree[a][g]);
/**
 * Each camera's spread per group (px, the views' weights) from the session itself: its leave-one-out median over 1.1774 (a 2D error's
 * median is 1.1774σ; the others' point adds a little, so it errs wide). CAP-4's spreads are measured on few samples and can be far off
 * (paper-moves' right camera: elbows 3 px against a session median of 23), and one view weighted far over the rest drags every point to
 * its own errors, so the others fail their lines. In place on `cams` (a copy).
 */
function reweigh(cams, lines, groups) {
    cams.forEach((cam, c) => {
        cam.sig = (cam.sig || []).slice();
        for (const g of groups) { const m = lines.looMedian[c][g]; if (m != null) cam.sig[g] = Math.max(1, m / 1.1774); }
    });
}
/** Pose's lines with the hands' group from the hands' own. */
const withHands = (pose, hands) => {
    const out = {};
    const mix = (a, b) => a.map((byG, c) => byG.map((x, g) => (g === 5 ? b[c][5] : x)));
    for (const key of ['looMedian', 'agreeMedian', 'loo', 'agree', 'n']) out[key] = mix(pose[key], hands[key]);
    out.pair = pose.pair && hands.pair ? pose.pair.map((byB, a) => byB.map((byG, b) => (byG ? byG.map((x, g) => (g === 5 ? hands.pair[a][b][5] : x)) : null))) : null;
    out.fit = {};
    for (const n of Object.keys(pose.fit)) out.fit[n] = mix(pose.fit[n], hands.fit[n]);
    return out;
};
/** How far a solve's views are past their lines: the largest error over its camera's line (≤ 1: they agree). */
const past = (q, vs, lines, g) => {
    if (vs.length === 2) return Math.max(q.err[0] / pairLine(lines, vs[0].c, vs[1].c, g), q.err[1] / pairLine(lines, vs[1].c, vs[0].c, g));
    const line = fitOf(lines, vs.length);
    let m = 0;
    for (let i = 0; i < vs.length; i += 1) m = Math.max(m, q.err[i] / line[vs[i].c][g]);
    return m;
};

/* ---- The reader's steady offsets ------------------------------------------------------------------------------------------------------ */

/**
 * Each camera's steady offset on each joint (the reader's bias there, CAP-3's "bias"): the median, over the session, of its readings'
 * residuals against the robust point of all the views (samples with ≥ 3 views, residuals under `maxPx` so gross misreads stay out), taken
 * off its readings. Views that disagree by their biases alone would otherwise fail the lines and drop clean readings; what's common to all
 * views stays (no camera can see it). `rounds` refines it against the points the debiased views give. Returns the offsets (px, per camera
 * [J × 2]), kept in the meta.
 */
function biasPass(tracks, cams, grid, joints, { every = 2, maxPx = 60, rounds = 2, minN = 30 } = {}) {
    const P = C.newProj(false), smp = newSample();
    const total = tracks.map((tr) => tr.bias || new Float32Array(tr.J * 2));
    for (let round = 0; round < rounds; round += 1) {
        const lists = tracks.map(() => new Map());
        for (let gi = 0; gi < grid.n; gi += every) {
            const tau = grid.t0 + gi * grid.step;
            for (const j of joints) {
                const vs = viewsAt(tracks, cams, j, tau, -1, smp);
                if (vs.length < 3) continue;
                const q = pointOf(vs);
                if (!q) continue;
                for (const o of vs) {
                    if (!C.projJ(o.cam, q.X, P)) continue;
                    const du = o.u - P.u, dv = o.v - P.v;
                    if (du * du + dv * dv > maxPx * maxPx) continue;
                    const m = lists[o.c];
                    if (!m.has(j)) m.set(j, [[], []]);
                    m.get(j)[0].push(du); m.get(j)[1].push(dv);
                }
            }
        }
        tracks.forEach((tr, c) => {
            for (const [j, [us, vs]] of lists[c]) {
                if (us.length < minN) continue;
                const bu = C.quantile(us, 0.5), bv = C.quantile(vs, 0.5);
                total[c][j * 2] += bu; total[c][j * 2 + 1] += bv;
                for (let i = 0; i < tr.n; i += 1) { const x = i * tr.J + j; if (tr.read[x]) { tr.pos[x * 2] -= bu; tr.pos[x * 2 + 1] -= bv; } }
            }
        });
    }
    tracks.forEach((tr, c) => { tr.bias = total[c]; });
    return total;
}

/* ---- The left-right swap test --------------------------------------------------------------------------------------------------------- */

/**
 * Camera c's frame i under both labellings (the swap test's evidence): its side joints as read, and swapped, against the other views. With
 * ≥ 2 other views that agree on a joint, the frame's reading of it and of its partner are each measured against their point; with one,
 * each labelling is solved with it as two views. Returns c0 (as read) and c1 (swapped), each joint's cost in lines² capped at 16, the
 * joints used, how many had ≥ 2 other views (multi), and `hand`: with fewer than two such joints either view could be the swapped one, so
 * whether the swapped labelling leaves the body's left on its left (null: not asked, or nothing to tell by).
 */
function swapCost(tracks, cams, lines, c, i, ctx) {
    const { P, smp, up } = ctx, tr = tracks[c], tau = tr.at[i] - cams[c].d;
    let c0 = 0, c1 = 0, used = 0, multi = 0;
    const two = {};
    for (const x of SIDE) {
        const px = PARTNER[x];
        if (!tr.ok[i * tr.J + x] || !tr.ok[i * tr.J + px]) continue;
        const g = groupOf(x), L = lines.loo[c][g], others = viewsAt(tracks, cams, x, tau, c, smp);
        const asRead = viewOf(tracks, cams, c, i, x), swapped = viewOf(tracks, cams, c, i, px);
        if (others.length >= 2) {
            const q = pointOf(others);
            if (!q || past(q, others, lines, g) > 1 || !C.projJ(cams[c], q.X, P)) continue;
            c0 += Math.min(((P.u - asRead.u) ** 2 + (P.v - asRead.v) ** 2) / (L * L), 16);
            c1 += Math.min(((P.u - swapped.u) ** 2 + (P.v - swapped.v) ** 2) / (L * L), 16);
            used += 1; multi += 1;
        } else if (others.length === 1) {
            const qa = pointOf([asRead, others[0]]), qb = pointOf([swapped, others[0]]);
            if (!qa || !qb) continue;
            const A0 = pairLine(lines, c, others[0].c, g), A1 = pairLine(lines, others[0].c, c, g);
            c0 += Math.min((qa.err[0] / A0) ** 2 + (qa.err[1] / A1) ** 2, 16);
            c1 += Math.min((qb.err[0] / A0) ** 2 + (qb.err[1] / A1) ** 2, 16);
            two[x] = qb.X;
            used += 1;
        }
    }
    let hand = null;
    // (Asked only where it matters: one other view, and the swap the better fit.)
    if (used && multi < 2 && c1 < c0 && two[11] && two[12] && tr.ok[i * tr.J]) {
        const nose = viewsAt(tracks, cams, 0, tau, c, smp);
        if (nose.length === 1) {
            const qn = pointOf([viewOf(tracks, cams, c, i, 0), nose[0]]);
            if (qn) hand = handed(two[11], two[12], qn.X, up);
        }
    }
    return { c0, c1, used, multi, hand };
}
const swapCtx = (cams) => ({ P: C.newProj(false), smp: newSample(), up: upOf(cams) });
/**
 * CAP-5's rule, per frame: the swap wins when it more than halves a cost that is over the line (a mean of at least 1 in lines²); with only
 * one other view, only when the swap leaves the body's left on its left.
 */
const swapRule = (e, { minJoints = 3, ratio = 0.5 } = {}) => e.used >= minJoints && e.c0 >= e.used && e.c1 < ratio * e.c0 && (e.multi >= 2 || e.hand === true);

/* ---- The run decision (CAP-5c) -------------------------------------------------------------------------------------------------------- */

/** The run decision's settings: the switch cost (lines²), the cost of an exchanged frame nothing tells about, the gap that frees a switch. */
const RUN = Object.freeze({ S: 6, idle: 1.5, gapMs: 200, spanMs: 150, rounds: 12, minJoints: 3, agree: true });

/**
 * One camera's labelling over its frames (Viterbi over two states: as now, exchanged). D[i]: the frame's evidence for the exchange (its
 * cost as now less its cost exchanged, in lines²: positive, the exchange fits the other views better), NaN where nothing tells (an
 * exchange there costs `idle`, so a run ends at its last evidence). A change of state costs S, free across a gap of `gapMs` and at the
 * ends (the frames before a window's first are another window's). Returns the states (1: exchanged).
 */
function swapPath(D, at, { S = RUN.S, idle = RUN.idle, gapMs = RUN.gapMs } = {}) {
    const n = D.length, b0 = new Uint8Array(n), b1 = new Uint8Array(n), out = new Uint8Array(n);
    let k0 = 0, k1 = 0;
    for (let i = 0; i < n; i += 1) {
        const sw = i > 0 && at[i] - at[i - 1] <= gapMs ? S : 0, e1 = Number.isNaN(D[i]) ? idle : -D[i];
        const s0 = k1 + sw < k0, s1 = k0 + sw < k1;
        const n0 = s0 ? k1 + sw : k0, n1 = (s1 ? k0 + sw : k1) + e1;
        b0[i] = s0 ? 1 : 0; b1[i] = s1 ? 0 : 1;
        k0 = n0; k1 = n1;
    }
    let st = k1 < k0 ? 1 : 0;
    for (let i = n - 1; i >= 0; i -= 1) { out[i] = st; st = st ? b1[i] : b0[i]; }
    return out;
}
/** The runs of exchanged frames in a path: [a, b] inclusive, each with its gain (its evidence less the switches it pays) and `sw` them. */
function runsOf(path, D, at, { S = RUN.S, idle = RUN.idle, gapMs = RUN.gapMs } = {}) {
    const out = [], n = path.length;
    for (let i = 0; i < n; i += 1) {
        if (!path[i]) continue;
        let b = i, g = 0, sw = 0;
        while (b + 1 < n && path[b + 1]) b += 1;
        for (let x = i; x <= b; x += 1) g += Number.isNaN(D[x]) ? -idle : D[x];
        if (i > 0 && at[i] - at[i - 1] <= gapMs) sw += 1;
        if (b + 1 < n && at[b + 1] - at[b] <= gapMs) sw += 1;
        out.push({ a: i, b, gain: g - sw * S, sw });
        i = b;
    }
    return out;
}

/**
 * The run decision (CAP-5c, capture-plan §2.4 item 4): per camera, a two-state path over its frames (swapPath) on each frame's evidence,
 * so a swap that runs several frames is decided on all of them together and a weak frame inside it is carried, while a one-frame flicker
 * too weak to pay for its two switches is not. Runs are made best first, never two cameras' overlapping runs in one round: a swapped
 * camera makes its neighbours' evidence look swapped too (CAP-5c measured nearly every false swap there), and a faster camera's victim
 * frames can outweigh a slower culprit's, so where runs of two cameras overlap (`agree`) each is tried and undone and the one that
 * lowers every view's disagreement nearby the most is made, when it does so by more than S over the run its own evidence prefers (each
 * frame's cost as labelled, in lines², every camera within `spanMs`; a cost that skips joints the others can't place, so only a clear
 * margin overrules the evidence: CAP-5c review). After each round the frames near what changed are judged again, and the paths again,
 * until nothing gains. `evidence(c, i)` → { D, cost, rule } (rule: CAP-5's per-frame choice, for the log); `toggle(tr, i)` makes the
 * exchange and undoes it. Returns each camera's frames exchanged and the log: where the two disagree the run decision stands (its evidence
 * includes the frame's neighbours), counted as `runOnly` (CAP-5's rule said no) and `ruleOnly` (CAP-5's rule said yes, too little to pay
 * for a run); `picked`, the overlaps the agreement settled against the larger own gain; `settled`, false when the rounds ran out first.
 */
function runPass(tracks, cams, evidence, toggle, opts = {}) {
    const o = { ...RUN, ...opts };
    const D = tracks.map((tr) => new Float32Array(tr.n)), K = tracks.map((tr) => new Float32Array(tr.n)), rule = tracks.map((tr) => new Uint8Array(tr.n)), found = tracks.map((tr) => new Uint8Array(tr.n));
    const ex = tracks.map((tr, c) => Float64Array.from(tr.at, (t) => t - cams[c].d));
    const judge = (c, i) => { const e = evidence(c, i); D[c][i] = e.D; K[c][i] = e.cost || 0; return e; };
    tracks.forEach((tr, c) => { for (let i = 0; i < tr.n; i += 1) rule[c][i] = judge(c, i).rule ? 1 : 0; });
    // (The frames a run's exchange can change: its own, and every other camera's near it: a sample between two of the run's camera's frames
    // reaches 3.2 frames each way and its curve as far again where frames are missing, so at least 6.4 of them (CAP-5c review low).)
    const near = (r) => {
        const w = Math.max(o.spanMs, 6.4 * (tracks[r.c].dt || 0)), t0 = ex[r.c][r.a] - w, t1 = ex[r.c][r.b] + w;
        return tracks.map((tr, c) => (c === r.c ? [r.a, r.b + 1] : [lowerBound(ex[c], t0), lowerBound(ex[c], t1)]));
    };
    const total = (r) => {
        const span = near(r), tr = tracks[r.c];
        let drop = 0;
        span.forEach(([lo, hi], c) => { for (let i = lo; i < hi; i += 1) drop += K[c][i]; });
        for (let i = r.a; i <= r.b; i += 1) toggle(tr, i);
        span.forEach(([lo, hi], c) => { for (let i = lo; i < hi; i += 1) drop -= evidence(c, i).cost || 0; });
        for (let i = r.a; i <= r.b; i += 1) toggle(tr, i);
        return drop - r.sw * o.S;
    };
    const runs = tracks.map(() => []), dirty = new Set(tracks.map((_, c) => c));
    const meets = (q, r) => q.c !== r.c && q.t0 < r.t1 && r.t0 < q.t1;
    let round = 0, applied = 0, picked = 0, settled = false;
    for (; round < o.rounds; round += 1) {
        for (const c of dirty) runs[c] = runsOf(swapPath(D[c], ex[c], o), D[c], ex[c], o).filter((r) => r.gain > 0).map((r) => ({ ...r, c, t0: ex[c][r.a] - o.spanMs, t1: ex[c][r.b] + o.spanMs }));
        dirty.clear();
        const all = runs.flat().sort((x, y) => y.gain - x.gain), took = [], out = new Set();
        for (const r of all) {
            if (out.has(r) || took.some((q) => meets(q, r))) continue;
            const rivals = o.agree ? all.filter((q) => !out.has(q) && meets(q, r) && !took.some((p) => meets(p, q))) : [];
            let best = r;
            if (rivals.length) {
                const Tr = total(r);
                let Tb = Tr;
                for (const q of rivals) { const Tq = total(q); if (Tq > Tb) { Tb = Tq; best = q; } }
                if (best !== r && Tb - Tr > o.S) picked += 1; else best = r;
                for (const q of rivals) out.add(q);
            }
            took.push(best);
        }
        if (!took.length) { settled = true; break; }
        for (const r of took) {
            const tr = tracks[r.c];
            for (let i = r.a; i <= r.b; i += 1) { toggle(tr, i); found[r.c][i] ^= 1; }
            applied += 1;
        }
        // (Judged again: the exchanged frames themselves, and every other camera's frames near them.)
        for (const r of took) near(r).forEach(([lo, hi], c) => { for (let i = lo; i < hi; i += 1) judge(c, i); if (hi > lo) dirty.add(c); });
        // (A run's own camera is proposed again whole: its path sees the exchanged frames as they now are.)
        for (const r of took) dirty.add(r.c);
    }
    let runOnly = 0, ruleOnly = 0, frames = 0;
    found.forEach((f, c) => { for (let i = 0; i < f.length; i += 1) { frames += f[i]; if (f[i] && !rule[c][i]) runOnly += 1; if (!f[i] && rule[c][i]) ruleOnly += 1; } });
    return { found, log: { runs: applied, frames, rounds: round, runOnly, ruleOnly, picked, settled } };
}
const lowerBound = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; };

/**
 * The left-right swap test: by default the run decision on swapCost's evidence (CAP-5c); `rule: true` CAP-5's rule alone, per frame. With
 * one other view a frame's evidence for its own swap counts only when the swap leaves the body's left on its left; with fewer than
 * `minJoints` side joints it can carry a run, never start one alone (capped at the switch cost). Swaps found are undone in the track.
 * Returns each camera's frames swapped (1), and `.log` the run decision's.
 */
function swapPass(tracks, cams, lines, opts = {}) {
    const ctx = swapCtx(cams), o = { ...RUN, ...opts };
    if (opts.rule) {
        const found = tracks.map((tr, c) => {
            const out = new Uint8Array(tr.n);
            for (let i = 0; i < tr.n; i += 1) if (swapRule(swapCost(tracks, cams, lines, c, i, ctx), opts)) out[i] = 1;
            return out;
        });
        tracks.forEach((tr, c) => { for (let i = 0; i < tr.n; i += 1) if (found[c][i]) swapPose(tr, i); });
        found.log = null;
        return found;
    }
    const evidence = (c, i) => {
        const e = swapCost(tracks, cams, lines, c, i, ctx);
        if (!e.used) return { D: NaN, cost: 0, rule: false };
        let D = e.c0 - e.c1;
        if (D > 0 && e.multi < 2 && e.hand !== true) D = 0;
        if (e.used < o.minJoints) D = Math.max(-o.S, Math.min(o.S, D));
        return { D, cost: e.c0, rule: swapRule(e, opts) };
    };
    const { found, log } = runPass(tracks, cams, evidence, swapPose, o);
    found.log = log;
    return found;
}

/* ---- Each camera's own path -------------------------------------------------------------------------------------------------------------- */

/**
 * Reading i of joint j against its own camera's path in time (2D): a quadratic through its nearest read neighbours (up to `side` each side,
 * within `spanMs`), found by consensus: every triple of them is tried, the one most of the others fall within `tol` px of wins, and it is
 * refitted on those, so misreads among the neighbours don't steer it. Returns the reading's distance from it (px), or NaN where fewer
 * than three neighbours agree or they don't lie on both sides. Readings as read, whatever the passes have dropped since.
 */
function pathResidual(tr, i, j, tol, side = 3, spanMs = 120) {
    const { at, J, pos, read } = tr, idx = [];
    for (let p = i - 1, m = 0; p >= 0 && m < side && at[i] - at[p] <= spanMs; p -= 1) if (read[p * J + j]) { idx.push(p); m += 1; }
    const back = idx.length;
    for (let p = i + 1, m = 0; p < tr.n && m < side && at[p] - at[i] <= spanMs; p += 1) if (read[p * J + j]) { idx.push(p); m += 1; }
    const n = idx.length;
    if (n < 3 || back === 0 || back === n) return NaN;
    const t = idx.map((p) => (at[p] - at[i]) / 100), u = idx.map((p) => pos[(p * J + j) * 2]), v = idx.map((p) => pos[(p * J + j) * 2 + 1]);
    // (The quadratic through three points, at time x: Lagrange's form.)
    const lag3 = (a, b, c, y, x) => y[a] * (((x - t[b]) * (x - t[c])) / ((t[a] - t[b]) * (t[a] - t[c]))) + y[b] * (((x - t[a]) * (x - t[c])) / ((t[b] - t[a]) * (t[b] - t[c]))) + y[c] * (((x - t[a]) * (x - t[b])) / ((t[c] - t[a]) * (t[c] - t[b])));
    let best = null, bestN = 0, bestS = Infinity;
    for (let a = 0; a < n; a += 1) {
        for (let b = a + 1; b < n; b += 1) {
            for (let c = b + 1; c < n; c += 1) {
                const inl = [];
                let ss = 0;
                for (let m = 0; m < n; m += 1) {
                    const e = Math.hypot(lag3(a, b, c, u, t[m]) - u[m], lag3(a, b, c, v, t[m]) - v[m]);
                    if (e <= tol) { inl.push(m); ss += e * e; }
                }
                if (inl.length > bestN || (inl.length === bestN && ss < bestS)) { best = inl; bestN = inl.length; bestS = ss; }
            }
        }
    }
    if (!best || bestN < 3 || !best.some((m) => m < back) || !best.some((m) => m >= back)) return NaN;
    // (The consensus refitted: least squares through its points, a quadratic in time per axis.)
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, bu0 = 0, bu1 = 0, bu2 = 0, bv0 = 0, bv1 = 0, bv2 = 0;
    for (const m of best) {
        const x = t[m], x2 = x * x;
        s0 += 1; s1 += x; s2 += x2; s3 += x2 * x; s4 += x2 * x2;
        bu0 += u[m]; bu1 += u[m] * x; bu2 += u[m] * x2; bv0 += v[m]; bv1 += v[m] * x; bv2 += v[m] * x2;
    }
    // (Only the value at x = 0 is wanted: the first unknown of [s0 s1 s2; s1 s2 s3; s2 s3 s4] c = b, by Cramer's rule.)
    const det = s0 * (s2 * s4 - s3 * s3) - s1 * (s1 * s4 - s3 * s2) + s2 * (s1 * s3 - s2 * s2);
    if (!(Math.abs(det) > 1e-12)) return NaN;
    const c0 = (b0, b1, b2) => (b0 * (s2 * s4 - s3 * s3) - s1 * (b1 * s4 - s3 * b2) + s2 * (b1 * s3 - s2 * b2)) / det;
    const x0 = i * J + j;
    return Math.hypot(pos[x0 * 2] - c0(bu0, bu1, bu2), pos[x0 * 2 + 1] - c0(bv0, bv1, bv2));
}

/**
 * Every reading of these joints against its camera's path (pathResidual), into tr.path (px, NaN unknown) and tr.pathLine (per group: the
 * session's rule, 3× the median residual and over 15 px). Twice: the first with the floor as the consensus' reach, the second with the
 * lines it measured. The path only settles two views that disagree (catchPass): on its own it drops nothing, as fast moves put clean
 * readings off any short curve (CAP-5: CAP-4's despike on pose dropped 6% of clean elbows).
 */
function pathPass(tracks, joints, { k = 3, minPx = 15 } = {}) {
    tracks.forEach((tr) => {
        if (!tr.path) { tr.path = new Float32Array(tr.n * tr.J).fill(NaN); tr.pathLine = GROUPS.map(() => minPx); }
        for (let round = 0; round < 2; round += 1) {
            const lists = GROUPS.map(() => []);
            for (const j of joints) {
                const tol = round ? tr.pathLine[groupOf(j)] : minPx;
                for (let i = 0; i < tr.n; i += 1) {
                    const x = i * tr.J + j;
                    if (!tr.read[x]) { tr.path[x] = NaN; continue; }
                    const e = pathResidual(tr, i, j, tol);
                    tr.path[x] = e;
                    if (Number.isFinite(e)) lists[groupOf(j)].push(e);
                }
            }
            if (round === 0) for (let g = 0; g < GROUPS.length; g += 1) if (lists[g].length >= 20) tr.pathLine[g] = Math.max(minPx, k * C.quantile(lists[g], 0.5));
        }
    });
}
/** Whether reading x (frame i × J + joint j) is off its camera's path: 1 off, 0 on, -1 unknown. */
const offPath = (tr, x, j) => (!tr.path || !Number.isFinite(tr.path[x]) ? -1 : tr.path[x] > tr.pathLine[groupOf(j)] ? 1 : 0);

/* ---- The misread catch ---------------------------------------------------------------------------------------------------------------- */

/** CAP-4's despike over a set of joints (a reading more than `k` shoulder widths from its neighbours' median is dropped). */
function despike(tr, joints, k = 0.35) {
    const keep = tr.ok;
    const sub = { n: tr.n, J: tr.J, at: tr.at, pos: tr.pos, dt: tr.dt, ok: new Uint8Array(tr.ok.length) };
    for (const j of joints) for (let i = 0; i < tr.n; i += 1) sub.ok[i * tr.J + j] = keep[i * tr.J + j];
    // (The shoulders give the scale: carried over whatever the joints asked for.)
    for (const j of [11, 12]) for (let i = 0; i < tr.n; i += 1) sub.ok[i * tr.J + j] = keep[i * tr.J + j];
    const before = Uint8Array.from(sub.ok);
    C.despiked(sub, k);
    let n = 0;
    for (const j of joints) {
        for (let i = 0; i < tr.n; i += 1) {
            const x = i * tr.J + j;
            if (before[x] && !sub.ok[x]) { tr.ok[x] = 0; tr.state[x] = R.DESPIKED; n += 1; }
        }
    }
    return n;
}

/**
 * The leave-one-view-out catch, per reading: against the other views' point when they agree (≥ 2 of them), the reading is a misread
 * when it's over its group's line. When the others disagree, each is left out in turn: the reading stands if it agrees with the rest
 * once one is gone, and is a conflict if not. With one other view, a pair over the line is a conflict (the epipolar test: two views
 * solved together are off by their distance from each other's epipolar line). Applied after the pass, so each reading is judged on the
 * same readings. Returns the counts.
 */
function catchPass(tracks, cams, lines, joints) {
    const smp = newSample(), P = C.newProj(false), marks = [];
    tracks.forEach((tr, c) => {
        for (let i = 0; i < tr.n; i += 1) {
            const tau = tr.at[i] - cams[c].d;
            for (const j of joints) {
                if (!tr.ok[i * tr.J + j]) continue;
                const others = viewsAt(tracks, cams, j, tau, c, smp);
                if (!others.length) continue;
                const g = groupOf(j), L = lines.loo[c][g], me = viewOf(tracks, cams, c, i, j);
                // (Two views that disagree: either could be the misread. The reading off its own camera's path is called one; one on its
                // path stays (the other view's reading is judged on its own turn, and the grid still holds the pair to its line, so it
                // makes no truth while they disagree); with its path unknown, both stay out, a conflict.)
                const settle = () => { const o = offPath(tr, i * tr.J + j, j); if (o !== 0) marks.push(c, i, j, o === 1 ? R.MISREAD : R.CONFLICT); };
                if (others.length === 1) {
                    const q = pointOf([me, others[0]]);
                    if (!q || past(q, [me, others[0]], lines, g) > 1) settle();
                    continue;
                }
                const q = pointOf(others);
                if (q && past(q, others, lines, g) <= 1) {
                    if (!C.projJ(cams[c], q.X, P) || Math.hypot(P.u - me.u, P.v - me.v) > L) marks.push(c, i, j, R.MISREAD);
                    continue;
                }
                let fine = false;
                for (let o = 0; o < others.length && !fine; o += 1) {
                    const rest = [me, ...others.filter((_, x) => x !== o)], r = pointOf(rest);
                    if (r && past(r, rest, lines, g) <= 1) fine = true;
                }
                if (!fine) settle();
            }
        }
    });
    const count = { misread: 0, conflict: 0 };
    for (let m = 0; m < marks.length; m += 4) {
        const tr = tracks[marks[m]], x = marks[m + 1] * tr.J + marks[m + 2];
        tr.ok[x] = 0; tr.state[x] = marks[m + 3];
        if (marks[m + 3] === R.MISREAD) count.misread += 1; else count.conflict += 1;
    }
    return count;
}

/** Readings left out as a conflict back in, to be judged again. */
function unconflict(tracks, joints) {
    for (const tr of tracks) for (let i = 0; i < tr.n; i += 1) for (const j of joints) { const x = i * tr.J + j; if (tr.state[x] === R.CONFLICT) { tr.ok[x] = 1; tr.state[x] = R.KEPT; } }
}

/* ---- The grid: each joint's raw 3D -------------------------------------------------------------------------------------------------- */

function newSeries(n) {
    return { n, X: new Float32Array(n * NJ * 3), sig: new Float32Array(n * NJ), mask: new Uint32Array(n * NJ), flags: new Uint8Array(n * NJ), nv: new Uint8Array(n * NJ) };
}
const has = (s, i, j) => s.sig[i * NJ + j] > 0;
const isTruth = (s, i, j) => s.sig[i * NJ + j] > 0 && !(s.flags[i * NJ + j] & F.ONE);
const at3 = (s, i, j) => [s.X[(i * NJ + j) * 3], s.X[(i * NJ + j) * 3 + 1], s.X[(i * NJ + j) * 3 + 2]];
function set3(s, i, j, X, sig) { const x = i * NJ + j; s.X[x * 3] = X[0]; s.X[x * 3 + 1] = X[1]; s.X[x * 3 + 2] = X[2]; s.sig[x] = sig; }

/** A camera's reading states around session time t: a misread or a swap at the frames that bracket it. */
function marksNear(tr, j, t) {
    const k = C.frameAt(tr, t);
    let f = 0;
    for (const i of [k, k + 1]) {
        if (i < 0 || i >= tr.n) continue;
        const st = tr.state[i * tr.J + j];
        if (st === R.MISREAD || st === R.OFFTRACK || st === R.DESPIKED) f |= F.MISREAD;
        if (tr.swapped[i] && j < POSE_N && PARTNER[j] !== j) f |= F.SWAP;
        if (tr.flipped[i] && j >= POSE_N) f |= F.SWAP;
    }
    return f;
}

/**
 * Each joint at each grid sample from its views: ≥ 2 → the point, its σ, the views used; over the line, the worst view left out when the
 * rest then agree (flagged a misread), else a conflict with no point. One view → "seen by one" (its guess comes later). Into `raw`.
 */
function gridPass(tracks, cams, grid, joints, lines, raw, one) {
    const smp = newSample();
    for (let gi = 0; gi < grid.n; gi += 1) {
        const tau = grid.t0 + gi * grid.step;
        for (const j of joints) {
            const x = gi * NJ + j;
            raw.sig[x] = 0; raw.flags[x] = 0; raw.mask[x] = 0; raw.nv[x] = 0;
            let vs = viewsAt(tracks, cams, j, tau, -1, smp);
            let fl = 0;
            for (let c = 0; c < tracks.length; c += 1) fl |= marksNear(tracks[c], j, tau + cams[c].d);
            if (!vs.length) { raw.flags[x] = fl; continue; }
            if (vs.length === 1) { raw.flags[x] = fl | F.ONE; raw.mask[x] = 1 << vs[0].c; raw.nv[x] = 1; one.set(x, vs[0]); continue; }
            const g = groupOf(j), A = fitOf(lines, vs.length);
            let q = pointOf(vs);
            if (q && past(q, vs, lines, g) > 1) {
                let best = null;
                if (vs.length >= 3) {
                    const order = q.err.map((e, i) => [e / A[vs[i].c][g], i]).sort((a, b) => b[0] - a[0]);
                    for (const [, o] of order) {
                        const rest = vs.filter((_, i) => i !== o), r = pointOf(rest);
                        if (r && past(r, rest, lines, g) <= 1) { best = { q: r, vs: rest }; break; }
                    }
                }
                if (!best) { raw.flags[x] = fl | F.CONFLICT; continue; }
                q = best.q; vs = best.vs; fl |= F.MISREAD;
            }
            if (!q || !Number.isFinite(q.sigma)) { raw.flags[x] = fl | F.CONFLICT; continue; }
            set3(raw, gi, j, q.X, Math.max(1e-4, q.sigma));
            let m = 0;
            for (const o of vs) m |= 1 << o.c;
            raw.mask[x] = m; raw.nv[x] = vs.length; raw.flags[x] = fl;
        }
    }
}

/* ---- The track: a light smoothing spline per joint, bones held -------------------------------------------------------------------- */

/**
 * One axis of one stretch: the x minimising Σ w (x - y)² + λ Σ (second difference)² (+ a whisper of the first difference, so a stretch
 * with one weighted sample stays put): a banded (5-wide) system, solved by its Cholesky factor. Knots at every grid sample (60 Hz).
 */
function smoothAxis(y, w, lambda) {
    const n = y.length;
    if (n === 1) return Float64Array.from(y);
    const mu = 1e-6 * lambda;
    // (The bands of W + λ DᵀD + μ D₁ᵀD₁: d0 the diagonal, d1 and d2 the first and second off-diagonals.)
    const d0 = new Float64Array(n), d1 = new Float64Array(n), d2 = new Float64Array(n), b = new Float64Array(n);
    for (let i = 0; i < n; i += 1) { d0[i] = w[i]; b[i] = w[i] * y[i]; }
    for (let i = 0; i + 2 < n; i += 1) {
        const c = [1, -2, 1];
        for (let a = 0; a < 3; a += 1) {
            d0[i + a] += lambda * c[a] * c[a];
            if (a < 2) d1[i + a] += lambda * c[a] * c[a + 1];
        }
        d2[i] += lambda * c[0] * c[2];
    }
    for (let i = 0; i + 1 < n; i += 1) { d0[i] += mu; d0[i + 1] += mu; d1[i] -= mu; }
    return ldlSolve(d0, d1, d2, b);
}

/** Solves a symmetric 5-wide banded system (diagonal d0, off-diagonals d1, d2) by LDLᵀ. */
function ldlSolve(d0, d1, d2, b) {
    const n = d0.length, D = new Float64Array(n), L1 = new Float64Array(n), L2 = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        // (L2[i] = A[i+2][i] / D[i]; L1[i] = (A[i+1][i] - L1[i-1]·L2[i-1]·D[i-1]) / D[i]; D[i] = A[i][i] - L1[i-1]²D[i-1] - L2[i-2]²D[i-2].)
        let d = d0[i];
        if (i >= 1) d -= L1[i - 1] * L1[i - 1] * D[i - 1];
        if (i >= 2) d -= L2[i - 2] * L2[i - 2] * D[i - 2];
        D[i] = d > 1e-300 ? d : 1e-300;
        if (i + 1 < n) { let a = d1[i]; if (i >= 1) a -= L1[i - 1] * L2[i - 1] * D[i - 1]; L1[i] = a / D[i]; }
        if (i + 2 < n) L2[i] = d2[i] / D[i];
    }
    const z = new Float64Array(n);
    for (let i = 0; i < n; i += 1) { let v = b[i]; if (i >= 1) v -= L1[i - 1] * z[i - 1]; if (i >= 2) v -= L2[i - 2] * z[i - 2]; z[i] = v; }
    for (let i = 0; i < n; i += 1) z[i] /= D[i];
    const x = new Float64Array(n);
    for (let i = n - 1; i >= 0; i -= 1) { let v = z[i]; if (i + 1 < n) v -= L1[i] * x[i + 1]; if (i + 2 < n) v -= L2[i] * x[i + 2]; x[i] = v; }
    return x;
}

/**
 * Each bone's length over the session: the median over grid samples where both ends are truth, and its robust spread (1.4826 × MAD).
 * Bones with fewer than `minN` samples are left out (not held).
 */
function sessionBones(s, { minN = 30, bones = BONES } = {}) {
    return bones.map(([a, b]) => {
        const v = [];
        for (let i = 0; i < s.n; i += 1) if (isTruth(s, i, a) && isTruth(s, i, b)) v.push(C.norm(C.sub(at3(s, i, a), at3(s, i, b))));
        if (v.length < minN) return { a, b, n: v.length, len: null, spread: null };
        const len = C.quantile(v, 0.5);
        return { a, b, n: v.length, len, spread: 1.4826 * C.quantile(v.map((x) => Math.abs(x - len)), 0.5) };
    });
}

/** Moves each held bone's ends (by their σ shares) so it is its session length, every sample where both ends are there. */
function holdBones(s, bones, sweeps = 4) {
    const held = bones.filter((b) => b.len);
    for (let i = 0; i < s.n; i += 1) {
        for (let k = 0; k < sweeps; k += 1) {
            for (const { a, b, len } of held) {
                if (!has(s, i, a) || !has(s, i, b)) continue;
                const A = at3(s, i, a), B = at3(s, i, b), d = C.sub(B, A), l = C.norm(d);
                if (l < 1e-9) continue;
                const wa = 1 / s.sig[i * NJ + a] ** 2, wb = 1 / s.sig[i * NJ + b] ** 2, corr = (l - len) / l;
                set3(s, i, a, C.add(A, C.scale(d, (corr * wb) / (wa + wb))), s.sig[i * NJ + a]);
                set3(s, i, b, C.sub(B, C.scale(d, (corr * wa) / (wa + wb))), s.sig[i * NJ + b]);
            }
        }
    }
}

/**
 * The track from the raw samples: per joint, stretches where no gap between truth samples is over `maxGapMs`; in each, each axis smoothed
 * (σ-weighted, light: λ from `accel`, the acceleration a sample's second difference is allowed before it costs as much as one σ of
 * data), with two rounds of reweighting against outliers; then the bones held to the session's lengths, smoothed once more and held
 * again. σ: the data's weight within the smoother's width (gaps make it grow). One-view samples are not truth and never enter it.
 */
function trackOf(raw, grid, joints, bones, { accel = 25, maxGapMs = 150 } = {}) {
    const out = newSeries(raw.n), dt = grid.step / 1000, lambda = 1 / (accel * dt * dt) ** 2, gap = Math.round(maxGapMs / grid.step);
    const fit = (j, data, w0) => {
        const idx = [];
        for (let i = 0; i < raw.n; i += 1) if (w0[i] > 0) idx.push(i);
        let s0 = 0;
        while (s0 < idx.length) {
            let s1 = s0;
            while (s1 + 1 < idx.length && idx[s1 + 1] - idx[s1] <= gap + 1) s1 += 1;
            const a = idx[s0], b = idx[s1], n = b - a + 1;
            const w = new Float64Array(n);
            for (let i = 0; i < n; i += 1) w[i] = w0[a + i];
            let X = [0, 1, 2].map((c) => smoothAxis(Array.from({ length: n }, (_, i) => data[(a + i) * 3 + c]), w, lambda));
            for (let round = 0; round < 2; round += 1) {
                for (let i = 0; i < n; i += 1) {
                    if (!(w0[a + i] > 0)) continue;
                    const r = Math.hypot(X[0][i] - data[(a + i) * 3], X[1][i] - data[(a + i) * 3 + 1], X[2][i] - data[(a + i) * 3 + 2]) * Math.sqrt(w0[a + i]);
                    w[i] = w0[a + i] / (1 + (r / 3) ** 2);
                }
                X = [0, 1, 2].map((c) => smoothAxis(Array.from({ length: n }, (_, i) => data[(a + i) * 3 + c]), w, lambda));
            }
            // (σ: the weight within the smoother's width, h = (λ / w)^¼ samples.)
            const wm = C.quantile(Array.from(w).filter((x) => x > 0), 0.5) || 1, h = Math.max(1, (lambda / wm) ** 0.25), reach = Math.ceil(3 * h);
            for (let i = 0; i < n; i += 1) {
                let sw = 0;
                for (let k = Math.max(0, i - reach); k <= Math.min(n - 1, i + reach); k += 1) if (w[k] > 0) sw += w[k] * Math.exp(-((k - i) ** 2) / (2 * h * h));
                const gi = a + i, x = gi * NJ + j;
                set3(out, gi, j, [X[0][i], X[1][i], X[2][i]], sw > 0 ? Math.min(1, 1 / Math.sqrt(sw)) : 1);
                out.mask[x] = raw.mask[x]; out.nv[x] = raw.nv[x];
                out.flags[x] = (raw.flags[x] & ~F.ONE) | (isTruth(raw, gi, j) ? 0 : F.BRIDGED);
            }
            s0 = s1 + 1;
        }
    };
    const w0 = new Float64Array(raw.n);
    for (const j of joints) {
        for (let i = 0; i < raw.n; i += 1) w0[i] = isTruth(raw, i, j) ? 1 / raw.sig[i * NJ + j] ** 2 : 0;
        const data = new Float64Array(raw.n * 3);
        for (let i = 0; i < raw.n; i += 1) for (let c = 0; c < 3; c += 1) data[i * 3 + c] = raw.X[(i * NJ + j) * 3 + c];
        fit(j, data, w0);
    }
    if (bones && bones.length) {
        holdBones(out, bones);
        // (Smoothed once more through the held points, then held again, so the bones are exact and the motion stays smooth.)
        const again = newSeries(out.n);
        again.X.set(out.X); again.sig.set(out.sig); again.flags.set(out.flags); again.mask.set(out.mask); again.nv.set(out.nv);
        for (const j of joints) {
            for (let i = 0; i < out.n; i += 1) w0[i] = has(again, i, j) ? 1 / again.sig[i * NJ + j] ** 2 : 0;
            const data = new Float64Array(out.n * 3);
            for (let i = 0; i < out.n; i += 1) for (let c = 0; c < 3; c += 1) data[i * 3 + c] = again.X[(i * NJ + j) * 3 + c];
            const n = out.n, gi0 = [];
            for (let i = 0; i < n; i += 1) if (w0[i] > 0) gi0.push(i);
            // (Each stretch as it was: the samples there, consecutive.)
            let s0 = 0;
            while (s0 < gi0.length) {
                let s1 = s0;
                while (s1 + 1 < gi0.length && gi0[s1 + 1] === gi0[s1] + 1) s1 += 1;
                const a = gi0[s0], m = gi0[s1] - a + 1, w = new Float64Array(m);
                for (let i = 0; i < m; i += 1) w[i] = w0[a + i];
                const X = [0, 1, 2].map((c) => smoothAxis(Array.from({ length: m }, (_, i) => data[(a + i) * 3 + c]), w, lambda));
                for (let i = 0; i < m; i += 1) set3(out, a + i, j, [X[0][i], X[1][i], X[2][i]], out.sig[(a + i) * NJ + j]);
                s0 = s1 + 1;
            }
        }
        holdBones(out, bones);
    }
    return out;
}

/** The track at front-clock time tau, linear between its samples (both there), or null. */
function trackAt(s, grid, j, tau) {
    const f = (tau - grid.t0) / grid.step, i = Math.floor(f);
    if (i < 0 || i >= s.n) return null;
    const u = f - i;
    if (u < 1e-9) return has(s, i, j) ? at3(s, i, j) : null;
    if (i + 1 >= s.n || !has(s, i, j) || !has(s, i + 1, j)) return null;
    const A = at3(s, i, j), B = at3(s, i + 1, j);
    return [A[0] + (B[0] - A[0]) * u, A[1] + (B[1] - A[1]) * u, A[2] + (B[2] - A[2]) * u];
}

/* ---- The hands -------------------------------------------------------------------------------------------------------------------------- */

function fillHand(tr, i, hd, side) {
    for (let p = 0; p < 21; p += 1) put(tr, i, HAND0[side] + p, hd.pts[p * 2], hd.pts[p * 2 + 1], hd.score);
}

/** Was the body read left for right (swapPose) in most of the pictures within `ms` of frame i? */
function mostlySwapped(tr, i, ms = FOLLOW.medianMs) {
    let n = 0, on = 0;
    const see = (k) => { n += 1; on += tr.swapped[k]; };
    for (let k = i; k >= 0 && tr.at[k] >= tr.at[i] - ms; k -= 1) see(k);
    for (let k = i + 1; k < tr.n && tr.at[k] <= tr.at[i] + ms; k += 1) see(k);
    return on * 2 > n;
}

/**
 * Each camera frame's hands given sides by nearness to the pose's wrists: the track's 3D wrists seen through the camera; without them,
 * the frame's own Pose wrists; without those, the hand's own label (which reads the picture mirrored: "Right" is the person's left). A hand
 * read from a following square (captureFollow.js) comes with its side, taken where the two wrists aren't both known: that side is the body's
 * as read, by its middle over a few pictures, so where the body was read left for right in most of those (put right since), it's the other.
 */
function sideHands(tracks, cams, pose, grid) {
    const P = C.newProj(false);
    tracks.forEach((tr, c) => {
        for (let i = 0; i < tr.n; i += 1) {
            for (const j of HAND_JOINTS) clear(tr, i, j);
            const hands = tr.hands[i];
            if (!hands) continue;
            const tau = tr.at[i] - cams[c].d;
            const wrist = (j) => {
                const X = trackAt(pose, grid, j, tau);
                if (X && C.projJ(cams[c], X, P)) return [P.u, P.v];
                const x = i * tr.J + j;
                return tr.read[x] ? [tr.pos[x * 2], tr.pos[x * 2 + 1]] : null;
            };
            const wl = wrist(15), wr = wrist(16);
            const d = (hd, p) => (p ? Math.hypot(hd.pts[0] - p[0], hd.pts[1] - p[1]) : 1e6);
            let sides;
            if (!(wl && wr) && hands.every((hd) => hd.side)) {
                const turned = mostlySwapped(tr, i);
                sides = hands.map((hd) => [hd, turned ? (hd.side === 'l' ? 'r' : 'l') : hd.side]);
            }
            else if (wl || wr) {
                if (hands.length >= 2) { const [a, b] = hands; sides = d(a, wl) + d(b, wr) <= d(a, wr) + d(b, wl) ? [[a, 'l'], [b, 'r']] : [[a, 'r'], [b, 'l']]; }
                else sides = [[hands[0], d(hands[0], wl) <= d(hands[0], wr) ? 'l' : 'r']];
            } else {
                sides = hands.slice(0, 2).map((hd) => [hd, hd.label === 'Right' ? 'r' : 'l']); // (the reader's word is the person's own side on the camera's own, unmirrored picture: 87-90% of frames, 2026-12-24)
                if (sides.length === 2 && sides[0][1] === sides[1][1]) sides = [sides[0]];
            }
            for (const [hd, side] of sides) fillHand(tr, i, hd, side);
        }
    });
}

/** The hand points the agreement test reads: the wrist and the four knuckles. */
const HAND_KEYS = Object.freeze([0, 5, 9, 13, 17]);

/**
 * Camera c's frame i's hands as sided, and with the sides exchanged, against the other views (as the swap test does), with a pull toward
 * the pose's 3D wrist (5 cm a line) where only one other view sees the hand: c0 (as sided) and c1 (exchanged) in lines², the key points
 * used, how many had ≥ 2 other views, and `ok`: whether an exchange may be this camera's (asked only where it fits better). With no
 * other view of two, the pose's wrists decide whose; where the pose has both wrists, an exchange must put each wrist I read nearer the
 * pose's wrist of its new side, in my own picture (CAP-5 review low: another camera's exchanged hands flipped a correct lone hand).
 */
function handCost(tracks, cams, lines, pose, grid, c, i, ctx) {
    const { P, smp } = ctx, tr = tracks[c];
    const hasL = tr.ok[i * tr.J + HAND0.l], hasR = tr.ok[i * tr.J + HAND0.r];
    if (!hasL && !hasR) return { c0: 0, c1: 0, used: 0, multi: 0, ok: false };
    const tau = tr.at[i] - cams[c].d;
    // (Each key point under both labellings together, as the swap test does. CAP-5 review: one misread knuckle flipped a lone hand
    // in every camera when the exchange cost nothing; two cameras disagreeing on a hand's side flipped both.)
    // (Per side the other views see: my hand of that side against it (as sided) and my other hand (exchanged); a hand I lack costs the cap.)
    let c0 = 0, c1 = 0, used = 0, multi = 0, wx = null;
    for (const side of ['l', 'r']) {
        const other = side === 'l' ? 'r' : 'l';
        for (const p of HAND_KEYS) {
            const hasA = tr.ok[i * tr.J + HAND0[side] + p], hasB = tr.ok[i * tr.J + HAND0[other] + p];
            if (!hasA && !hasB) continue;
            const others = viewsAt(tracks, cams, HAND0[side] + p, tau, c, smp);
            if (!others.length) continue;
            const cost = (has, j) => {
                if (!has) return 16;
                const me = viewOf(tracks, cams, c, i, j);
                if (others.length >= 2) { const q = pointOf(others); if (!q || past(q, others, lines, 5) > 1 || !C.projJ(cams[c], q.X, P)) return undefined; return Math.min(((P.u - me.u) ** 2 + (P.v - me.v) ** 2) / lines.loo[c][5] ** 2, 16); }
                const q = pointOf([me, others[0]]); if (!q) return undefined;
                if (p === 0 && j === HAND0[other] + p) wx = { X: q.X, side };
                return Math.min((q.err[0] / pairLine(lines, c, others[0].c, 5)) ** 2 + (q.err[1] / pairLine(lines, others[0].c, c, 5)) ** 2, 16);
            };
            const a = cost(hasA, HAND0[side] + p), b2 = cost(hasB, HAND0[other] + p);
            if (a === undefined || b2 === undefined) continue;
            c0 += a; c1 += b2; used += 1; if (others.length >= 2) multi += 1;
        }
    }
    if (!(used && c1 < c0)) return { c0, c1, used, multi, ok: false };
    const poseW = { l: trackAt(pose, grid, 15, tau), r: trackAt(pose, grid, 16, tau) };
    if (multi < 1) {
        // (Only one other view: either could be the mis-sided one; the pose wrists decide, or nothing is changed.)
        const o = wx && (wx.side === 'l' ? 'r' : 'l');
        if (!wx || !poseW[wx.side] || !poseW[o] || !(C.norm(C.sub(wx.X, poseW[wx.side])) < C.norm(C.sub(wx.X, poseW[o])))) return { c0, c1, used, multi, ok: false };
    }
    if (poseW.l && poseW.r) {
        for (const side of ['l', 'r']) {
            if (!tr.ok[i * tr.J + HAND0[side]]) continue;
            const me = viewOf(tracks, cams, c, i, HAND0[side]), to = side === 'l' ? 'r' : 'l';
            if (!C.projJ(cams[c], poseW[to], P)) return { c0, c1, used, multi, ok: false };
            const dTo = Math.hypot(P.u - me.u, P.v - me.v);
            if (!C.projJ(cams[c], poseW[side], P) || !(dTo < Math.hypot(P.u - me.u, P.v - me.v))) return { c0, c1, used, multi, ok: false };
        }
    }
    return { c0, c1, used, multi, ok: true };
}
/** CAP-5's hand rule, per frame: the exchange more than halves a cost over the line, and may be this camera's. */
const handRule = (e, { ratio = 0.5 } = {}) => e.used >= 2 && e.c0 >= e.used && e.c1 < ratio * e.c0 && e.ok;

/**
 * The hands' sides tested by their 3D agreement (handCost): by default the run decision (CAP-5c, as the swap test: an exchange that
 * can't be this camera's counts as nothing told; fewer than two key points carry a run, never start one); `rule: true` CAP-5's rule alone.
 * Returns each camera's frames re-sided, and `.log` the run decision's.
 */
function handPass(tracks, cams, lines, pose, grid, opts = {}) {
    const ctx = { P: C.newProj(false), smp: newSample() }, o = { ...RUN, ...opts };
    if (opts.rule) {
        const found = tracks.map((tr, c) => {
            const out = new Uint8Array(tr.n);
            for (let i = 0; i < tr.n; i += 1) if (handRule(handCost(tracks, cams, lines, pose, grid, c, i, ctx), opts)) out[i] = 1;
            return out;
        });
        tracks.forEach((tr, c) => { for (let i = 0; i < tr.n; i += 1) if (found[c][i]) flipHands(tr, i); });
        found.log = null;
        return found;
    }
    const evidence = (c, i) => {
        const e = handCost(tracks, cams, lines, pose, grid, c, i, ctx);
        if (!e.used) return { D: NaN, cost: 0, rule: false };
        let D = e.c0 - e.c1;
        if (D > 0 && !e.ok) D = 0;
        if (e.used < 2) D = Math.max(-o.S, Math.min(o.S, D));
        return { D, cost: e.c0, rule: handRule(e, opts) };
    };
    const { found, log } = runPass(tracks, cams, evidence, flipHands, { ...o, agree: false });
    found.log = log;
    return found;
}

/* ---- Continuity: every reading against the track ---------------------------------------------------------------------------------- */

/**
 * Every reading with a track at its time, measured against the track seen through its camera: dropped (off the track) when it's over its
 * line, kept when not, whatever the passes before said. The line is the session's rule again on these residuals: 3× their median per
 * group, and over 15 px. Readings with no track at their time keep their state. Returns the lines and the kept readings' residuals
 * (camera, frame, joint, du, dv in px, and the track's depth) for the noise model.
 */
function retest(tracks, cams, track, grid, joints, { k = 3, minPx = 15 } = {}, cross = null) {
    const P = C.newProj(false), res = [];
    tracks.forEach((tr, c) => {
        for (let i = 0; i < tr.n; i += 1) {
            const tau = tr.at[i] - cams[c].d;
            for (const j of joints) {
                const x = i * tr.J + j;
                if (!tr.read[x]) continue;
                const X = trackAt(track, grid, j, tau);
                if (!X || !C.projJ(cams[c], X, P)) continue;
                res.push(c, i, j, tr.pos[x * 2] - P.u, tr.pos[x * 2 + 1] - P.v, C.add(C.mulRv(cams[c].R, X), cams[c].t)[2]);
            }
        }
    });
    // (Each camera's own steady offset on each joint (the median of its residuals) is the reader's bias there, not a misread: the line
    // is measured from it.)
    const byCJ = new Map();
    for (let r = 0; r < res.length; r += 6) {
        const key = res[r] * NJ + res[r + 2];
        if (!byCJ.has(key)) byCJ.set(key, [[], []]);
        const l = byCJ.get(key);
        l[0].push(res[r + 3]); l[1].push(res[r + 4]);
    }
    const bias = new Map();
    for (const [key, [us, vs]] of byCJ) bias.set(key, us.length >= 20 ? [C.quantile(us, 0.5), C.quantile(vs, 0.5)] : [0, 0]);
    const lists = tracks.map(() => GROUPS.map(() => [])), e = new Float64Array(res.length / 6);
    for (let r = 0, q = 0; r < res.length; r += 6, q += 1) {
        const b = bias.get(res[r] * NJ + res[r + 2]);
        e[q] = Math.hypot(res[r + 3] - b[0], res[r + 4] - b[1]);
        lists[res[r]][groupOf(res[r + 2])].push(e[q]);
    }
    const med = lists.map((byG) => byG.map((l) => (l.length >= 20 ? C.quantile(l, 0.5) : null)));
    const line = med.map((byG) => byG.map((m) => Math.max(minPx, m == null ? 0 : k * m)));
    // (With `cross` (the session's lines), a kept reading the track would drop stays when ≥ 2 other views agree and it passes their
    // leave-one-out test: the track's line is a smooth curve's, and fast moves put clean readings past it. The views only rescue: letting
    // them also veto the track's restores dropped more clean readings than it caught on paper-moves (false 2.6% against 2.3%).)
    const verdict = new Int8Array(e.length), smp = newSample(), P2 = C.newProj(false);
    let byViews = 0;
    if (cross) {
        for (let r = 0, q = 0; r < res.length; r += 6, q += 1) {
            const c = res[r], i = res[r + 1], j = res[r + 2], tr = tracks[c], x = i * tr.J + j, g = groupOf(j);
            if (!(e[q] > line[c][g]) || !tr.ok[x]) continue;
            const others = viewsAt(tracks, cams, j, tr.at[i] - cams[c].d, c, smp);
            if (others.length < 2) continue;
            const pq = pointOf(others);
            if (!pq || past(pq, others, cross, g) > 1 || !C.projJ(cams[c], pq.X, P2)) continue;
            if (Math.hypot(P2.u - tr.pos[x * 2], P2.v - tr.pos[x * 2 + 1]) <= cross.loo[c][g]) { verdict[q] = 1; byViews += 1; }
        }
    }
    const kept = [];
    let dropped = 0, restored = 0;
    for (let r = 0, q = 0; r < res.length; r += 6, q += 1) {
        const tr = tracks[res[r]], x = res[r + 1] * tr.J + res[r + 2];
        const out = verdict[q] ? verdict[q] === 2 : e[q] > line[res[r]][groupOf(res[r + 2])];
        if (out) { if (tr.ok[x]) dropped += 1; tr.ok[x] = 0; tr.state[x] = verdict[q] ? R.MISREAD : R.OFFTRACK; }
        else { if (!tr.ok[x]) restored += 1; tr.ok[x] = 1; tr.state[x] = R.KEPT; kept.push(res[r], res[r + 1], res[r + 2], res[r + 3], res[r + 4], res[r + 5]); }
    }
    return { median: med, line, dropped, restored, byViews, kept };
}

/* ---- One view: the monocular guess ---------------------------------------------------------------------------------------------------- */

/**
 * Each "seen by one" sample a guess on its one view's ray: at its bone's session length from its parent (the parent's truth, or the
 * parent's own guess), the root nearer the joint's track nearby (within `nearMs`), else the nearer the camera; a joint with no known
 * length goes to its parent's depth. σ is wide (`sigma`). Scoring and training leave these out.
 */
function guessOnes(raw, track, grid, cams, one, bones, { sigma = ONE_SIGMA_M, nearMs = 500 } = {}) {
    const len = new Map();
    for (const b of bones) if (b.len) { len.set(`${b.a}:${b.b}`, b.len); len.set(`${b.b}:${b.a}`, b.len); }
    const near = Math.round(nearMs / grid.step);
    let n = 0;
    for (let gi = 0; gi < raw.n; gi += 1) {
        for (const j of ORDER) {
            const x = gi * NJ + j, view = one.get(x);
            if (!view) continue;
            const cam = view.cam, o = C.centreOf(cam), [ux, uy] = C.undistort(cam, view.u, view.v);
            const d = C.unit(C.mulRtv(cam.R, [ux, uy, 1]));
            const p = PARENT[j];
            const Pp = p >= 0 && has(raw, gi, p) ? at3(raw, gi, p) : p >= 0 && has(track, gi, p) ? at3(track, gi, p) : null;
            let prev = has(track, gi, j) ? at3(track, gi, j) : null;
            for (let k = 1; !prev && k <= near; k += 1) {
                if (gi - k >= 0 && has(track, gi - k, j)) prev = at3(track, gi - k, j);
                else if (gi + k < raw.n && has(track, gi + k, j)) prev = at3(track, gi + k, j);
            }
            let X = null;
            if (Pp) {
                const L = len.get(`${p}:${j}`), op = C.sub(o, Pp), b = C.dot(d, op), sClose = -b;
                if (L != null) {
                    const disc = b * b - (C.dot(op, op) - L * L);
                    if (disc >= 0) {
                        const r1 = -b - Math.sqrt(disc), r2 = -b + Math.sqrt(disc);
                        const pick = prev ? (C.norm(C.sub(C.add(o, C.scale(d, r1)), prev)) <= C.norm(C.sub(C.add(o, C.scale(d, r2)), prev)) ? r1 : r2) : r1;
                        X = C.add(o, C.scale(d, pick > 0 ? pick : Math.max(r1, r2)));
                    } else X = C.add(o, C.scale(d, sClose));
                } else {
                    // (No known length: the parent's depth along this camera's axis.)
                    const zP = C.add(C.mulRv(cam.R, Pp), cam.t)[2], dz = C.mulRv(cam.R, d)[2];
                    if (dz > 1e-6) X = C.add(o, C.scale(d, zP / dz));
                }
            } else if (prev) X = C.add(o, C.scale(d, C.dot(C.sub(prev, o), d)));
            if (!X) continue;
            set3(raw, gi, j, X, sigma);
            n += 1;
        }
    }
    return n;
}

/* ---- The whole run ------------------------------------------------------------------------------------------------------------------- */

/**
 * The truth from the cameras' tracks (readTrack) and their solved cameras (solver cameras with d; `sig`: CAP-4's per-group spreads):
 * every pass above, in order. `from`/`to` limit the grid (a calibration's segment). Returns the grid, the raw samples and the track, the
 * bones, the lines and every pass's counts.
 */
function buildTruth(tracks, cams, opts = {}) {
    const t0 = Date.now(), tm = {};
    const lap = (name) => { tm[name] = Date.now() - (tm._last || t0); tm._last = Date.now(); };
    cams = cams.map((cam) => ({ ...cam }));
    // (CAP-5b's two-view settling, off by default: each pair's own line, each camera's path settling two views that disagree, and the
    // conflicts judged again. On the paper scenes it raised crossing coverage (wand seen by two 95/97); on render-1 it either thinned
    // lite's crossing (104 → 37 measured) or, with the pair line floored at the camera's, let wrong order in (93%): the real reader's
    // misreads hold for several frames, so a misread can sit on its own path. `twoView: true` (--two-view) turns it on.)
    const twoView = opts.twoView === true;
    if (twoView) opts = { ...opts, lines: { ...(opts.lines || {}), pairs: true } };
    const grid = gridOf(tracks, cams, opts);
    if (opts.debias !== false) biasPass(tracks, cams, grid, POSE_JOINTS);
    // (The first lines are measured with the misreads still in, so they're loose: they serve the swap test and a first catch, whose track
    // then judges every reading by continuity; the lines are measured again on the readings it kept, the session's clean median.)
    const lines0 = sessionLines(tracks, cams, grid, POSE_JOINTS, opts.lines);
    lap('lines');
    const runOpts = { ...(opts.runs || {}), rule: opts.swapRule === true };
    const swaps = opts.swaps === false ? tracks.map((tr) => new Uint8Array(tr.n)) : swapPass(tracks, cams, lines0, runOpts);
    lap('swaps');
    if (twoView) pathPass(tracks, POSE_JOINTS, opts.lines);
    const caught = { pose: catchPass(tracks, cams, lines0, POSE_JOINTS) };
    // (CAP-4's despike: on the hands only by default ('hands'; 'all', 'none'). On pose it dropped 6% of clean elbows on paper-moves (fast
    // arm circles leave a clean reading far from its neighbours' median) and caught nothing the views and the track don't.)
    const dsp = opts.despike == null ? 'hands' : opts.despike;
    const despiked = { pose: dsp === 'all' ? tracks.reduce((a, tr) => a + despike(tr, POSE_JOINTS), 0) : 0 };
    let raw = newSeries(grid.n), one = new Map();
    gridPass(tracks, cams, grid, POSE_JOINTS, lines0, raw, one);
    const boot = retest(tracks, cams, trackOf(raw, grid, POSE_JOINTS, null, opts.track), grid, POSE_JOINTS, opts.lines);
    let lines1 = sessionLines(tracks, cams, grid, POSE_JOINTS, opts.lines);
    if (opts.reweigh !== false) { reweigh(cams, lines1, [0, 1, 2, 3, 4]); lines1 = sessionLines(tracks, cams, grid, POSE_JOINTS, opts.lines); }
    // (The first catch's conflicts are judged again on the session's own lines: with no track there (both views out) the retest can't.)
    if (twoView) unconflict(tracks, POSE_JOINTS);
    caught.pose2 = catchPass(tracks, cams, lines1, POSE_JOINTS);
    lap('posecatch');
    gridPass(tracks, cams, grid, POSE_JOINTS, lines1, raw, one);
    const pose1 = trackOf(raw, grid, POSE_JOINTS, null, opts.track);
    lap('pose');
    sideHands(tracks, cams, pose1, grid);
    if (opts.debias !== false) biasPass(tracks, cams, grid, HAND_JOINTS);
    const handLines0 = sessionLines(tracks, cams, grid, HAND_JOINTS, opts.lines);
    const lines0h = withHands(lines1, handLines0);
    const flips = opts.swaps === false ? tracks.map((tr) => new Uint8Array(tr.n)) : handPass(tracks, cams, lines0h, pose1, grid, runOpts);
    if (twoView) pathPass(tracks, HAND_JOINTS, opts.lines);
    caught.hands = catchPass(tracks, cams, lines0h, HAND_JOINTS);
    despiked.hands = dsp === 'all' || dsp === 'hands' ? tracks.reduce((a, tr) => a + despike(tr, HAND_JOINTS), 0) : 0;
    const all = [...POSE_JOINTS, ...HAND_JOINTS];
    one = new Map();
    gridPass(tracks, cams, grid, all, lines0h, raw, one);
    const bootH = retest(tracks, cams, trackOf(raw, grid, all, null, opts.track), grid, HAND_JOINTS, opts.lines);
    let handLines = sessionLines(tracks, cams, grid, HAND_JOINTS, opts.lines);
    if (opts.reweigh !== false) { reweigh(cams, handLines, [5]); handLines = sessionLines(tracks, cams, grid, HAND_JOINTS, opts.lines); }
    const lines = withHands(lines1, handLines);
    if (twoView) unconflict(tracks, HAND_JOINTS);
    caught.hands2 = catchPass(tracks, cams, lines, HAND_JOINTS);
    lap('hands');
    one = new Map();
    gridPass(tracks, cams, grid, all, lines, raw, one);
    const track1 = trackOf(raw, grid, all, null, opts.track);
    const again = retest(tracks, cams, track1, grid, all, opts.lines, opts.crossRetest === false ? null : lines);
    lap('retest');
    raw = newSeries(grid.n); one = new Map();
    gridPass(tracks, cams, grid, all, lines, raw, one);
    const bones = sessionBones(raw);
    const track = trackOf(raw, grid, all, bones, opts.track);
    const ones = guessOnes(raw, track, grid, cams, one, bones);
    lap('final');
    delete tm._last;
    return {
        grid, raw, track, bones, swaps, flips, ones, spreads: cams.map((cam) => cam.sig),
        lines: { first: withHands(lines0, handLines0), final: lines, retest: { median: again.median, line: again.line } },
        counts: { despiked, caught, boot: { pose: [boot.dropped, boot.restored], hands: [bootH.dropped, bootH.restored] }, retest: { dropped: again.dropped, restored: again.restored, byViews: again.byViews }, swaps: swaps.map((a) => a.reduce((s, x) => s + x, 0)), flips: flips.map((a) => a.reduce((s, x) => s + x, 0)), swapRuns: swaps.log || null, flipRuns: flips.log || null, ones },
        residuals: again.kept, ms: tm,
    };
}

/* ---- What it measured: coverage, bones, the residuals by view angle ------------------------------------------------------------------ */

/** Per joint, the share of grid samples where the series has truth (not "seen by one"). */
function coverage(s, joints = ORDER) {
    const out = {};
    for (const j of joints) { let k = 0; for (let i = 0; i < s.n; i += 1) if (isTruth(s, i, j)) k += 1; out[JOINT_NAMES[j]] = s.n ? k / s.n : 0; }
    return out;
}

/**
 * The view angle (degrees between the body's front and the way from its chest to the camera) at each grid sample with both shoulders
 * and the nose in the track; null elsewhere. The front is (left shoulder - right) × up, turned to the nose's side.
 */
function viewAngles(track, cams) {
    const up = upOf(cams), out = cams.map(() => new Float32Array(track.n).fill(NaN));
    const centres = cams.map((c) => C.centreOf(c));
    for (let i = 0; i < track.n; i += 1) {
        if (!has(track, i, 11) || !has(track, i, 12)) continue;
        const L = at3(track, i, 11), Rt = at3(track, i, 12), chest = C.scale(C.add(L, Rt), 0.5);
        const f = C.unit(C.cross(C.sub(L, Rt), up));
        centres.forEach((o, c) => { out[c][i] = (Math.acos(Math.max(-1, Math.min(1, C.dot(f, C.unit(C.sub(o, chest)))))) * 180) / Math.PI; });
    }
    return out;
}

/**
 * The residual pattern by view angle (risk 6), from the kept readings' residuals against the track: per group and angle bin, the count,
 * the mean residual (the bias, metres at the joint's depth, in the picture's x and y) and the RMS; for the shoulders also the part along
 * the shoulder line, outward positive (CAP-4 saw them read wide).
 */
function residualPattern(result, tracks, cams) {
    const { residuals: res, track, grid } = result, angles = viewAngles(track, cams), P = C.newProj(false), bins = S.ANGLE_BINS;
    const cell = () => ({ n: 0, sx: 0, sy: 0, ss: 0, out: 0 });
    const table = GROUPS.map(() => bins.slice(1).map(cell));
    for (let r = 0; r < res.length; r += 6) {
        const c = res[r], i = res[r + 1], j = res[r + 2], z = res[r + 5], f = cams[c].f, tr = tracks[c];
        const gi = Math.round((tr.at[i] - cams[c].d - grid.t0) / grid.step);
        if (gi < 0 || gi >= track.n) continue;
        const ang = angles[c][gi];
        if (!Number.isFinite(ang)) continue;
        const dx = (res[r + 3] * z) / f, dy = (res[r + 4] * z) / f, cl = table[groupOf(j)][S.binOf(ang)];
        cl.n += 1; cl.sx += dx; cl.sy += dy; cl.ss += dx * dx + dy * dy;
        if (j === 11 || j === 12) {
            // (Outward: from the other shoulder through this one, as the camera sees it.)
            const A = trackAt(track, grid, j, tr.at[i] - cams[c].d), B = trackAt(track, grid, PARTNER[j], tr.at[i] - cams[c].d);
            if (A && B && C.projJ(cams[c], A, P)) {
                const au = P.u, av = P.v;
                if (C.projJ(cams[c], B, P)) { const ou = au - P.u, ov = av - P.v, l = Math.hypot(ou, ov); if (l > 1) cl.out += ((res[r + 3] * ou + res[r + 4] * ov) / l) * (z / f); }
            }
        }
    }
    const r5 = (x) => Math.round(x * 1e5) / 1e5;
    return GROUPS.map((g, gi) => ({
        group: g,
        bins: table[gi].map((cl, b) => (cl.n ? { from: bins[b], to: bins[b + 1], n: cl.n, biasM: [r5(cl.sx / cl.n), r5(cl.sy / cl.n)], rmsM: r5(Math.sqrt(cl.ss / cl.n)), ...(gi === 1 ? { outwardM: r5(cl.out / cl.n) } : {}) } : null)).filter(Boolean),
    }));
}

/**
 * The noise model for CAP-9a, fitted from this session against its own track: the paper scenes' format (captureScene's fitNoise: per
 * group the misses and swaps by view angle, the misreads, the jitter and bias), so a scene can be made with his reader's noise. `rowsOf(c)`
 * gives camera c's reader rows (read again, to keep them out of memory); the track stands in for the truth, with hips placed under the
 * shoulders when it has none (fitNoise's view angle needs them).
 */
function noiseFrom(result, cams, rowsOf) {
    const { track, grid } = result, up = upOf(cams);
    const samples = [];
    for (let i = 0; i < track.n; i += 1) {
        const pose = POSE_JOINTS.map((j) => (has(track, i, j) ? at3(track, i, j) : null));
        if (pose[11] && pose[12]) {
            const mid = C.scale(C.add(pose[11], pose[12]), 0.5), across = C.scale(C.sub(pose[11], pose[12]), 0.5);
            const down = C.scale(up, -0.45);
            if (!pose[23]) pose[23] = C.add(C.add(mid, down), C.scale(across, 0.6));
            if (!pose[24]) pose[24] = C.sub(C.add(mid, down), C.scale(across, 0.6));
        }
        const hand = (s) => { const h = Array.from({ length: 21 }, (_, p) => (has(track, i, HAND0[s] + p) ? at3(track, i, HAND0[s] + p) : null)); return h.every(Boolean) ? h : null; };
        samples.push({ pose, hands: { l: hand('l'), r: hand('r') } });
    }
    const truth = { track: { hz: grid.hz, t0: grid.t0, samples } };
    const scores = cams.map((cam, c) => {
        const rows = rowsOf(c).filter((x) => Number.isFinite(x.at));
        const scam = { K: { fx: cam.f, fy: cam.f, cx: cam.cx, cy: cam.cy, k1: cam.k1 || 0, k2: cam.k2 || 0 }, R: cam.R, t: cam.t, pos: C.centreOf(cam), w: cam.w, h: cam.h };
        const exposure = new Map(rows.map((x) => [x.row != null ? x.row : x.n, x.at - cam.d]));
        return S.scoreCamera(truth, scam, rows.map((x) => ({ ...x, row: x.row != null ? x.row : x.n, w: x.w || cam.w, h: x.h || cam.h })), exposure);
    });
    return { model: S.fitNoise(scores), perJoint: scores.map((s) => s.perJoint.map((p) => ({ inPic: p.inPic, hit: p.hit }))) };
}

/* ---- The truth's id and files ---------------------------------------------------------------------------------------------------------- */

const canon = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? v.map(canon) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))) : v);
const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

/** The truth's id: its version, the reader's id, the calibration's id and a hash of the settings, so no run takes another's folder. */
function truthId(readerId, calibId, settings, version = TRUTH_V) {
    const h = crypto.createHash('sha256').update(JSON.stringify(canon(settings || {}))).digest('hex').slice(0, 8);
    return `t${version}-${safe(readerId)}--${safe(calibId)}-${h}`;
}

/**
 * A series as frame lines (JSON Lines): each grid sample's time and its joints present, each [joint, x, y, z, σ, views, flags] with
 * x, y, z and σ in tenths of a millimetre (integers), views a bit per camera (the meta's camera list), flags the F bits. A window's
 * part (CAP-5b): its samples [from, to) as the session's samples i0, i0 + 1, ... on the session's grid from t0.
 */
function frameLines(s, grid, { from = 0, to = s.n, i0 = 0, t0 = grid.t0 } = {}) {
    const out = [];
    for (let i = from; i < to; i += 1) {
        const g = i0 + i - from, js = [];
        for (let j = 0; j < NJ; j += 1) {
            const x = i * NJ + j;
            if (!(s.sig[x] > 0)) continue;
            js.push([j, Math.round(s.X[x * 3] * 1e4), Math.round(s.X[x * 3 + 1] * 1e4), Math.round(s.X[x * 3 + 2] * 1e4), Math.max(1, Math.round(s.sig[x] * 1e4)), s.mask[x], s.flags[x]]);
        }
        out.push(JSON.stringify({ i: g, t: Math.round((t0 + g * grid.step) * 1000) / 1000, j: js }));
    }
    return `${out.join('\n')}\n`;
}
/** Frame lines back into a series (the reader's side of the format). */
function parseLines(text, n) {
    const s = newSeries(n);
    for (const line of text.split('\n')) {
        if (!line) continue;
        const o = JSON.parse(line);
        for (const [j, x, y, z, sg, m, fl] of o.j) { set3(s, o.i, j, [x / 1e4, y / 1e4, z / 1e4], sg / 1e4); s.mask[o.i * NJ + j] = m; s.flags[o.i * NJ + j] = fl; }
    }
    return s;
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const inside = (p, root) => p === root || p.startsWith(root + path.sep);

/**
 * Writes a truth's files into `<session>/truth/<id>/` and nowhere else (risk 11): the id and every file name are plain names; the folder
 * is resolved through links and must be inside the session's own; it is made fresh (0700, files 0600, never over an earlier truth), filled
 * in a hidden part folder beside it and renamed into place, so a failed write leaves nothing. Returns the folder.
 */
function writeTruth(sessionDir, id, files) {
    if (!NAME_RE.test(String(id || '')) || /^\.+$/.test(id)) throw new Error(`not a truth id: ${id}`);
    for (const name of Object.keys(files)) if (!NAME_RE.test(name) || /^\.+$/.test(name)) throw new Error(`not a file name: ${name}`);
    const box = openTruth(sessionDir, id);
    try {
        for (const [name, data] of Object.entries(files)) box.write(name, data);
        return box.done();
    } catch (e) {
        box.abort();
        throw e;
    }
}

/**
 * writeTruth a file at a time (CAP-5b: the raw and the track are written a window at a time, never whole): the same checks, the hidden
 * part folder made now; fileOf(name) a new file's path in it (for a stream: create it 0600, 'wx'), write(name, data) a whole file,
 * done() renames it into place and returns the folder, abort() removes it.
 */
function openTruth(sessionDir, id) {
    if (!NAME_RE.test(String(id || '')) || /^\.+$/.test(id)) throw new Error(`not a truth id: ${id}`);
    const session = fs.realpathSync.native(sessionDir);
    const top = path.join(session, 'truth');
    if (!fs.existsSync(top)) fs.mkdirSync(top, { mode: 0o700 });
    const realTop = fs.realpathSync.native(top);
    if (path.dirname(realTop) !== session) throw new Error('the truth folder leads out of the session');
    const dir = path.join(realTop, id);
    if (fs.existsSync(dir)) throw new Error(`${id} is written already`);
    const part = path.join(realTop, `.${id}.part-${process.pid}`);
    fs.mkdirSync(part, { mode: 0o700 });
    const fileOf = (name) => {
        if (!NAME_RE.test(name) || /^\.+$/.test(name)) throw new Error(`not a file name: ${name}`);
        const file = path.join(part, name);
        if (!inside(file, part) || fs.existsSync(file)) throw new Error(`not a file name: ${name}`);
        return file;
    };
    return {
        part, fileOf,
        write: (name, data) => fs.writeFileSync(fileOf(name), data, { mode: 0o600, flag: 'wx' }),
        done: () => {
            if (fs.existsSync(dir)) throw new Error(`${id} is written already`);
            fs.renameSync(part, dir);
            return dir;
        },
        abort: () => fs.rmSync(part, { recursive: true, force: true }),
    };
}

/**
 * A score added to a truth written without one (`--no-score`, then a scored run with the same id: CAP-5b review low). The same checks as
 * openTruth: an existing truth folder inside the session; the file new (0600).
 */
function addToTruth(sessionDir, id, name, data) {
    if (!NAME_RE.test(String(id || '')) || /^\.+$/.test(id) || !NAME_RE.test(name) || /^\.+$/.test(name)) throw new Error(`not a truth file: ${id}/${name}`);
    const session = fs.realpathSync.native(sessionDir), realTop = fs.realpathSync.native(path.join(session, 'truth'));
    if (path.dirname(realTop) !== session) throw new Error('the truth folder leads out of the session');
    const dir = fs.realpathSync.native(path.join(realTop, id));
    if (path.dirname(dir) !== realTop) throw new Error(`${id} leads out of the truth folder`);
    const file = path.join(dir, name);
    fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    return file;
}

module.exports = {
    TRUTH_V, POSE_N, HAND0, NJ, JOINT_NAMES, GROUPS, groupOf, POSE_JOINTS, HAND_JOINTS, PARTNER, SIDE, PARENT, ORDER, BONES, F, FLAG_NAMES, R, ONE_SIGMA_M,
    readTrack, put, exchange, swapPose, flipHands, sampleOk, newSample, viewsAt, viewOf, pointOf, upOf, handed,
    gridOf, sessionLines, pairLine, biasPass, swapCost, swapCtx, swapRule, RUN, swapPath, runsOf, runPass, swapPass, pathResidual, pathPass, offPath, despike, catchPass, unconflict, newSeries, has, isTruth, at3, set3, gridPass,
    smoothAxis, ldlSolve, sessionBones, holdBones, trackOf, trackAt, sideHands, handCost, handRule, handPass, retest, guessOnes, buildTruth,
    coverage, viewAngles, residualPattern, noiseFrom, truthId, frameLines, parseLines, writeTruth, openTruth, addToTruth,
};
