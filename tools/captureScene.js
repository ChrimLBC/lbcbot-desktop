'use strict';

/**
 * Made-up capture scenes (HANDOFF-vtuber-capture CAP-3, capture-plan.md §2.2, §2.4, risks 3 and 17): virtual cameras, the projection, the
 * reader-noise model (fitted on the reader's readings of a rendered scene against its true 3D, then applied to make paper scenes), and the
 * paper scene's readings in the reader's own format. Plain Node, no Electron: test/captureScene.test.js holds the maths.
 *
 * Conventions (the same as a rendered scene's truth.json): world metres, right-handed, y up, the person facing -z toward the front camera;
 * a camera's R, t take world to camera (OpenCV: x right, y down, z forward), K is pinhole in pixels with an optional radial k1, k2; pixel
 * centres at whole numbers (OpenCV), so a reading's normalised x (MediaPipe's, 0..1 across the picture) is at x·w - 0.5.
 */

const POSE_NAMES = Object.freeze(['nose', 'left_eye_inner', 'left_eye', 'left_eye_outer', 'right_eye_inner', 'right_eye', 'right_eye_outer', 'left_ear',
    'right_ear', 'mouth_left', 'mouth_right', 'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_pinky',
    'right_pinky', 'left_index', 'right_index', 'left_thumb', 'right_thumb', 'left_hip', 'right_hip', 'left_knee', 'right_knee', 'left_ankle',
    'right_ankle', 'left_heel', 'right_heel', 'left_foot_index', 'right_foot_index']);
const HAND_NAMES = Object.freeze(['wrist', 'thumb_cmc', 'thumb_mcp', 'thumb_ip', 'thumb_tip', 'index_finger_mcp', 'index_finger_pip', 'index_finger_dip',
    'index_finger_tip', 'middle_finger_mcp', 'middle_finger_pip', 'middle_finger_dip', 'middle_finger_tip', 'ring_finger_mcp', 'ring_finger_pip',
    'ring_finger_dip', 'ring_finger_tip', 'pinky_mcp', 'pinky_pip', 'pinky_dip', 'pinky_tip']);
/** The pose points a scene models (the legs are off the picture at a desk). */
const POSE_USED = 25;
/** Each pose point's group: the noise model is one set of numbers a group. */
const groupOf = (j) => (j <= 10 ? 'head' : j <= 12 ? 'shoulder' : j <= 14 ? 'elbow' : j <= 16 ? 'wrist' : j <= 22 ? 'knuckle' : 'hip');
const GROUPS = Object.freeze(['head', 'shoulder', 'elbow', 'wrist', 'knuckle', 'hip', 'hand']);
/** Each left point's right partner (for side swaps): the pairs 1-6 eyes, 7/8, 9/10, then 11/12 … 23/24. */
const PARTNER = (() => {
    const p = Array.from({ length: 33 }, (_, i) => i);
    [[1, 4], [2, 5], [3, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16], [17, 18], [19, 20], [21, 22], [23, 24]].forEach(([a, b]) => { p[a] = b; p[b] = a; });
    return Object.freeze(p);
})();
/** The view-angle bins (degrees between the body's front and the way to the camera) misses and swaps are counted in. */
const ANGLE_BINS = Object.freeze([0, 20, 35, 50, 65, 90, 180]);
/** How near a reading must be to count as a hit, at the joint's own depth (m): a body point, a hand point. */
const HIT_M = Object.freeze({ pose: 0.05, hand: 0.025 });

/* ---- Vectors and cameras -------------------------------------------------------------------------------------------------------------- */

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => scale(a, 1 / norm(a));
const mulRv = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];

/** World → camera for a camera at `pos` looking at `target` with the world's up kept up: { R (row-major), t }. */
function lookAt(pos, target, up = [0, 1, 0]) {
    const z = unit(sub(target, pos));
    const x = unit(cross(z, up));
    const y = cross(z, x);
    const R = [...x, ...y, ...z];
    return { R, t: scale(mulRv(R, pos), -1) };
}

/**
 * A virtual camera: `yawDeg` about the person (0 the front, + toward the person's left), `dist` (m) from `target` (the chest), `rise` (m)
 * above it, a pinhole of horizontal field `hfovDeg` over w × h, its frame rate, offset (how late its frames are stamped, ms), jitter,
 * phase (its first exposure, ms) and its own clock's base (ms).
 */
function makeCamera({ k, name, yawDeg = 0, dist = 1.2, rise = 0.15, target = [0, 1.4, 0], hfovDeg = 70, w = 1920, h = 1080, fps = 30, offsetMs = 0,
    jitterMs = 8, phaseMs = 0, tsBaseMs = 1e6, k1 = 0, k2 = 0 }) {
    const a = (yawDeg * Math.PI) / 180;
    const pos = [target[0] - Math.sin(a) * dist, target[1] + rise, target[2] - Math.cos(a) * dist];
    const { R, t } = lookAt(pos, target);
    const fx = w / 2 / Math.tan((hfovDeg * Math.PI) / 360);
    return { k, name, fps, offsetMs, jitterMs, phaseMs, tsBaseMs, w, h, K: { fx, fy: fx, cx: w / 2, cy: h / 2, k1, k2 }, R, t, pos, yawDeg, hfovDeg };
}

/** A world point in a camera: [u, v, depth] (pixels, metres), or null behind it. */
function project(cam, X) {
    const c = add(mulRv(cam.R, X), cam.t);
    if (!(c[2] > 1e-6)) return null;
    let x = c[0] / c[2], y = c[1] / c[2];
    const { fx, fy, cx, cy, k1 = 0, k2 = 0 } = cam.K;
    if (k1 || k2) { const r2 = x * x + y * y, s = 1 + k1 * r2 + k2 * r2 * r2; x *= s; y *= s; }
    return [fx * x + cx, fy * y + cy, c[2]];
}

const inPicture = (cam, p) => !!p && p[0] >= 0 && p[0] < cam.w && p[1] >= 0 && p[1] < cam.h;

/** A world point in the camera's axes (metres), for a reading's world points. */
const toCamera = (cam, X) => add(mulRv(cam.R, X), cam.t);

/* ---- The truth track ------------------------------------------------------------------------------------------------------------------ */

/** The truth at scene time t (ms): { pose: 33 × [x,y,z] | null, hands: { l, r } }, linear between the track's samples; a point either side lacks is null. */
function truthAt(track, t) {
    const s = track.samples, step = 1000 / track.hz;
    const f = (t - track.t0) / step;
    if (!(f >= 0) || f > s.length - 1) return null;
    const i = Math.min(s.length - 2, Math.floor(f)), u = f - i, a = s[i], b = s[i + 1] || a;
    const lerp = (p, q) => (p && q ? [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u, p[2] + (q[2] - p[2]) * u] : null);
    const list = (p, q) => (p && q ? p.map((x, j) => lerp(x, q[j])) : null);
    return { pose: list(a.pose, b.pose), hands: { l: list(a.hands && a.hands.l, b.hands && b.hands.l), r: list(a.hands && a.hands.r, b.hands && b.hands.r) } };
}

/** The body's front (unit, world) from its shoulders and hips, or null. */
function frontOf(pose) {
    if (!pose || !pose[11] || !pose[12] || !pose[23] || !pose[24]) return null;
    const across = sub(pose[11], pose[12]), up = sub(scale(add(pose[11], pose[12]), 0.5), scale(add(pose[23], pose[24]), 0.5));
    return unit(cross(across, up));
}

/** Degrees between the body's front and the way from its chest to the camera (0: faced square on). */
function viewAngle(cam, pose) {
    const f = frontOf(pose);
    if (!f) return null;
    const chest = scale(add(pose[11], pose[12]), 0.5);
    return (Math.acos(Math.max(-1, Math.min(1, dot(f, unit(sub(cam.pos, chest)))))) * 180) / Math.PI;
}
const binOf = (deg) => { for (let b = 0; b < ANGLE_BINS.length - 1; b += 1) if (deg < ANGLE_BINS[b + 1]) return b; return ANGLE_BINS.length - 2; };

/* ---- A seeded random source ----------------------------------------------------------------------------------------------------------- */

function rng(seed = 1) {
    let s = seed >>> 0 || 1;
    const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
    let spare = null;
    const gauss = () => {
        if (spare != null) { const v = spare; spare = null; return v; }
        let u = 0, v = 0;
        while (u === 0) u = next();
        v = next();
        const r = Math.sqrt(-2 * Math.log(u));
        spare = r * Math.sin(2 * Math.PI * v);
        return r * Math.cos(2 * Math.PI * v);
    };
    return { next, gauss };
}

/* ---- The noise model: measured ------------------------------------------------------------------------------------------------------- */

/** Normalised picture x, y (MediaPipe's) ↔ pixels (OpenCV's centres). */
const toPx = (x, y, w, h) => [x * w - 0.5, y * h - 0.5];
const toNorm = (u, v, w, h) => [(u + 0.5) / w, (v + 0.5) / h];

/** A reading's pose points in pixels with their visibility, and its hands' 21 in pixels with their labels (a reader's frame, as frameOut writes it). */
function readingPoints(fr) {
    const pose = fr.pose && fr.pose.img ? fr.pose.img.map((q) => [...toPx(q[0], q[1], fr.w, fr.h), q[3]]) : null;
    const hands = (fr.hands || []).map((h) => ({ pts: h.img.map((q) => toPx(q[0], q[1], fr.w, fr.h)), label: h.label, score: h.score }));
    return { pose, hands };
}

/**
 * The reader against the truth, one camera: each frame's points scored, and the counts the noise model is fitted from.
 * `frames`: the reader's frames (with `row`); `exposure`: row n → scene ms. Returns per-joint hit counts, and per group: in-picture,
 * reported, hits, misreads, the misses by view angle, the miss runs, jitter and bias samples (metres at the joint's depth), and swaps.
 */
function scoreCamera(truth, cam, frames, exposure) {
    const J = POSE_USED;
    const perJoint = Array.from({ length: J }, () => ({ inPic: 0, hit: 0, err: [] }));
    const handJoint = Array.from({ length: 21 }, () => ({ inPic: 0, hit: 0, err: [] }));
    const g = {};
    for (const name of GROUPS) g[name] = { inPic: 0, reported: 0, hit: 0, misread: 0, byAngle: ANGLE_BINS.slice(1).map(() => ({ n: 0, miss: 0 })), runs: [], resid: [], bias: [] };
    const swaps = { frames: 0, swapped: 0, byAngle: ANGLE_BINS.slice(1).map(() => ({ n: 0, swapped: 0 })) };
    const labels = { n: 0, picture: 0 };
    const tracks = new Map(); // (joint key → its last frames' errors in metres, for jitter; its run of misses)
    const series = (key) => { if (!tracks.has(key)) tracks.set(key, { prev: null, prev2: null, run: 0, sum: [0, 0], n: 0 }); return tracks.get(key); };
    const note = (key, group, angle, hit, errM, reported) => {
        const G = g[group], tr = series(key);
        G.inPic += 1;
        if (reported) G.reported += 1;
        const b = G.byAngle[binOf(angle)];
        b.n += 1;
        // (A miss: not read at all (low visibility, no hand), in runs. A misread: read, but wrong by more than the hit line.)
        if (!reported) { b.miss += 1; tr.run += 1; tr.prev = null; tr.prev2 = null; return; }
        if (tr.run) { G.runs.push(tr.run); tr.run = 0; }
        if (!hit) { G.misread += 1; tr.prev = null; tr.prev2 = null; return; }
        G.hit += 1;
        if (tr.prev && tr.prev2) G.resid.push([tr.prev[0] - (tr.prev2[0] + errM[0]) / 2, tr.prev[1] - (tr.prev2[1] + errM[1]) / 2]);
        tr.prev2 = tr.prev; tr.prev = errM;
        tr.sum[0] += errM[0]; tr.sum[1] += errM[1]; tr.n += 1;
    };
    for (const fr of frames) {
        const e = exposure.get(fr.row);
        if (e == null) continue;
        const T = truthAt(truth.track, e);
        if (!T || !T.pose) continue;
        const angle = viewAngle(cam, T.pose);
        if (angle == null) continue;
        const R = readingPoints(fr);
        const P = T.pose.map((X) => (X ? project(cam, X) : null));
        // Swaps: the arms' readings nearer the other side's truth (by more than half), when both are read.
        if (R.pose) {
            let direct = 0, crossed = 0, n = 0;
            for (const [a, b] of [[11, 12], [13, 14], [15, 16]]) {
                if (!P[a] || !P[b] || !(R.pose[a][2] >= 0.5 && R.pose[b][2] >= 0.5)) continue;
                const d = (r, p) => Math.hypot(r[0] - p[0], r[1] - p[1]);
                direct += d(R.pose[a], P[a]) + d(R.pose[b], P[b]);
                crossed += d(R.pose[a], P[b]) + d(R.pose[b], P[a]);
                n += 1;
            }
            if (n >= 2) {
                const sw = crossed < 0.5 * direct;
                swaps.frames += 1; swaps.byAngle[binOf(angle)].n += 1;
                if (sw) { swaps.swapped += 1; swaps.byAngle[binOf(angle)].swapped += 1; }
            }
        }
        for (let j = 0; j < J; j += 1) {
            const p = P[j];
            if (!inPicture(cam, p)) continue;
            const thr = (cam.K.fx * HIT_M.pose) / p[2];
            const r = R.pose && R.pose[j];
            const reported = !!r && r[2] >= 0.5;
            const err = reported ? Math.hypot(r[0] - p[0], r[1] - p[1]) : Infinity;
            const hit = err <= thr;
            perJoint[j].inPic += 1;
            if (hit) { perJoint[j].hit += 1; perJoint[j].err.push(err); }
            note(`p${j}`, groupOf(j), angle, hit, hit ? [((r[0] - p[0]) * p[2]) / cam.K.fx, ((r[1] - p[1]) * p[2]) / cam.K.fy] : null, reported);
        }
        // Hands: each true hand in the picture matched to the reading's hand whose wrist is nearest (within 3 hit lines), then its 21 points.
        for (const side of ['l', 'r']) {
            const H = T.hands[side];
            if (!H) continue;
            const PH = H.map((X) => project(cam, X));
            if (!inPicture(cam, PH[0])) continue;
            const thr = (cam.K.fx * HIT_M.hand) / PH[0][2];
            let best = null, bestD = Infinity;
            for (const rh of R.hands) { const d = Math.hypot(rh.pts[0][0] - PH[0][0], rh.pts[0][1] - PH[0][1]); if (d < bestD) { bestD = d; best = rh; } }
            if (best && bestD > 3 * (cam.K.fx * HIT_M.pose) / PH[0][2]) best = null;
            if (best) { labels.n += 1; if (best.label === (side === 'l' ? 'Right' : 'Left')) labels.picture += 1; }
            for (let i = 0; i < 21; i += 1) {
                const p = PH[i];
                if (!inPicture(cam, p)) continue;
                const r = best && best.pts[i];
                const err = r ? Math.hypot(r[0] - p[0], r[1] - p[1]) : Infinity;
                const hit = err <= thr;
                handJoint[i].inPic += 1;
                if (hit) { handJoint[i].hit += 1; handJoint[i].err.push(err); }
                note(`h${side}${i}`, 'hand', angle, hit, hit ? [((r[0] - p[0]) * p[2]) / cam.K.fx, ((r[1] - p[1]) * p[2]) / cam.K.fy] : null, !!r);
            }
        }
    }
    for (const [key, tr] of tracks) {
        if (tr.run) g[key[0] === 'h' ? 'hand' : groupOf(Number(key.slice(1)))].runs.push(tr.run);
        if (tr.n >= 10) g[key[0] === 'h' ? 'hand' : groupOf(Number(key.slice(1)))].bias.push([tr.sum[0] / tr.n, tr.sum[1] / tr.n]);
    }
    return { perJoint, handJoint, groups: g, swaps, labels };
}

const rms = (list, k) => (list.length ? Math.sqrt(list.reduce((a, v) => a + v[k] * v[k], 0) / list.length) : 0);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

/**
 * The noise model from one or more cameras' scores (scoreCamera): per group the jitter (σ a frame, m: the second difference's spread
 * ÷ √1.5, white noise's), the bias (σ of a joint's own constant error, m), the misses (not read) by view angle, how long a miss lasts (the
 * chance the next frame misses too), the misreads (the share of points read that are wrong by more than the hit line); the side swaps by
 * view angle; the hands' picture labels. A hand is read whole or not at all, so its misses are the whole hand's.
 */
function fitNoise(scores) {
    const model = { v: 1, hitM: HIT_M, angleBins: ANGLE_BINS, groups: {}, swaps: null, handLabelPicture: null };
    for (const name of GROUPS) {
        const all = scores.map((s) => s.groups[name]);
        const resid = [].concat(...all.map((G) => G.resid)), bias = [].concat(...all.map((G) => G.bias)), runs = [].concat(...all.map((G) => G.runs));
        const sum = (f) => all.reduce((a, G) => a + f(G), 0);
        const inPic = sum((G) => G.inPic), hit = sum((G) => G.hit), misread = sum((G) => G.misread), reported = sum((G) => G.reported);
        const byAngle = ANGLE_BINS.slice(1).map((_, b) => { const n = sum((G) => G.byAngle[b].n), m = sum((G) => G.byAngle[b].miss); return { n, p: n ? r4(m / n) : null }; });
        const meanRun = runs.length ? runs.reduce((a, b) => a + b, 0) / runs.length : 1;
        model.groups[name] = {
            inPic, hitRate: inPic ? r4(hit / inPic) : null, misread: reported ? r4(misread / reported) : 0,
            jitM: [r4(rms(resid, 0) / Math.sqrt(1.5)), r4(rms(resid, 1) / Math.sqrt(1.5))], biasM: [r4(rms(bias, 0)), r4(rms(bias, 1))],
            missByAngle: byAngle, missStay: r4(Math.max(0, 1 - 1 / meanRun)), runs: runs.length,
        };
    }
    const sw = ANGLE_BINS.slice(1).map((_, b) => { const n = scores.reduce((a, s) => a + s.swaps.byAngle[b].n, 0), m = scores.reduce((a, s) => a + s.swaps.byAngle[b].swapped, 0); return { n, p: n ? r4(m / n) : null }; });
    model.swaps = { byAngle: sw, stay: 0.9 };
    const ln = scores.reduce((a, s) => a + s.labels.n, 0);
    model.handLabelPicture = ln ? r4(scores.reduce((a, s) => a + s.labels.picture, 0) / ln) : null;
    return model;
}

/* ---- The noise model: applied -------------------------------------------------------------------------------------------------------- */

/** A bin's rate with no samples falls back to the nearest bin that has some (then 0). */
function rateAt(list, b) {
    for (let d = 0; d < list.length; d += 1) for (const x of [b - d, b + d]) if (list[x] && list[x].p != null) return list[x].p;
    return 0;
}

/**
 * A camera's noise as it plays: per joint a constant bias (drawn once), per frame jitter, misses that come in runs (a two-state chain whose
 * long-run share is the measured miss at that view angle), misreads, side swaps in runs. `noise(key, group, angle)` → { miss, misread,
 * dx, dy } in metres at the joint's depth; `swap(angle)` → whether this frame's sides are swapped.
 */
/** A run's stay chance for a stationary share p: s, or longer where s would need an entry chance past 1 (s ≥ 2 - 1/p). */
const stayFor = (p, s) => (p > 0.5 ? Math.max(s, 2 - 1 / p) : s);

function makeNoise(model, seed) {
    const R = rng(seed);
    const joints = new Map();
    let swapped = false;
    return {
        noise(key, group, angle, canMiss = true) {
            const G = model.groups[group];
            if (!joints.has(key)) joints.set(key, { bias: [R.gauss() * G.biasM[0], R.gauss() * G.biasM[1]], miss: false });
            const J = joints.get(key);
            if (!canMiss) J.miss = false;
            const p = rateAt(G.missByAngle, binOf(angle));
            // (Stationary share p with runs that stay with chance s: from a hit, miss with chance p(1-s)/(1-p), which is ≤ 1 only when
            // s ≥ 2 - 1/p: a high share's runs are held longer rather than the entry capped, which would break the share.)
            const s = stayFor(p, G.missStay), enter = p >= 1 ? 1 : (p * (1 - s)) / (1 - p);
            if (canMiss) J.miss = J.miss ? R.next() < s : R.next() < enter;
            const misread = !J.miss && R.next() < G.misread;
            return { miss: J.miss, misread, dx: J.bias[0] + R.gauss() * G.jitM[0], dy: J.bias[1] + R.gauss() * G.jitM[1], u: R.next() };
        },
        swap(angle) {
            const p = rateAt(model.swaps.byAngle, binOf(angle)), s = stayFor(p, model.swaps.stay), enter = p >= 1 ? 1 : (p * (1 - s)) / (1 - p);
            swapped = swapped ? R.next() < s : R.next() < enter;
            return swapped;
        },
        label(side) { return R.next() < (model.handLabelPicture == null ? 1 : model.handLabelPicture) ? (side === 'l' ? 'Right' : 'Left') : (side === 'l' ? 'Left' : 'Right'); },
    };
}

/**
 * A paper reading: what the reader would write for camera `cam` seeing truth `T` at exposure e, through the noise `N`. The reader's frame
 * format (frameOut's: pose img [x, y, z, visibility, presence] in 0..1 of the picture, world in metres about the hips in the camera's axes,
 * hands img / world / label / score); `events` records what the noise did (for later steps' misread and swap checks).
 */
function paperReading(cam, T, N) {
    const angle = viewAngle(cam, T.pose);
    const events = { swapped: false, miss: [], misread: [] };
    const hipMid = T.pose[23] && T.pose[24] ? scale(add(T.pose[23], T.pose[24]), 0.5) : null;
    const hipC = hipMid ? toCamera(cam, hipMid) : null;
    const img = [], world = [];
    for (let j = 0; j < 33; j += 1) {
        const X = T.pose[j], p = j < POSE_USED && X ? project(cam, X) : null;
        if (!p) { img.push([0, 0, 0, 0.01, 0.01]); world.push([0, 0, 0]); continue; }
        const n = N.noise(`p${j}`, groupOf(j), angle);
        let x = p[0] + (n.dx * cam.K.fx) / p[2], y = p[1] + (n.dy * cam.K.fy) / p[2], vis = 0.6 + 0.39 * n.u;
        const thr = (cam.K.fx * HIT_M.pose) / p[2];
        if (n.miss) { vis = 0.05 + 0.4 * n.u; events.miss.push(j); }
        if (n.misread) { const a = n.u * 2 * Math.PI, d = thr * (2 + 4 * n.u); x += d * Math.cos(a); y += d * Math.sin(a); events.misread.push(j); }
        const c = toCamera(cam, X);
        img.push([...toNorm(x, y, cam.w, cam.h), hipC ? (c[2] - hipC[2]) / ((cam.w * p[2]) / cam.K.fx) : 0, vis, Math.min(1, vis + 0.05)]);
        world.push(hipC ? sub(c, hipC) : [0, 0, 0]);
    }
    if (N.swap(angle)) {
        events.swapped = true;
        const a = img.slice(), b = world.slice();
        for (let j = 1; j < POSE_USED; j += 1) { img[j] = a[PARTNER[j]]; world[j] = b[PARTNER[j]]; }
    }
    const hands = [];
    for (const side of ['l', 'r']) {
        const H = T.hands[side];
        if (!H) continue;
        const P = H.map((X) => project(cam, X));
        if (!P[0] || !inPicture(cam, P[0])) continue;
        // (A hand is read whole or not at all: one miss draw a hand, then each point's bias, jitter and misread.)
        if (N.noise(`h${side}`, 'hand', angle).miss) { events.miss.push(`hand-${side}`); continue; }
        const pts = [], wpts = [];
        const wristC = toCamera(cam, H[0]);
        for (let i = 0; i < 21; i += 1) {
            const n = N.noise(`h${side}${i}`, 'hand', angle, false), p = P[i];
            let x = p[0] + (n.dx * cam.K.fx) / p[2], y = p[1] + (n.dy * cam.K.fy) / p[2];
            if (n.misread) { const a = n.u * 2 * Math.PI, d = ((cam.K.fx * HIT_M.hand) / p[2]) * (2 + 4 * n.u); x += d * Math.cos(a); y += d * Math.sin(a); events.misread.push(`h${side}${i}`); }
            pts.push([...toNorm(x, y, cam.w, cam.h), (toCamera(cam, H[i])[2] - wristC[2]) / ((cam.w * p[2]) / cam.K.fx)]);
            wpts.push(sub(toCamera(cam, H[i]), wristC));
        }
        hands.push({ img: pts, world: wpts, label: N.label(side), score: 0.9 });
    }
    return { pose: { img, world }, hands, angle, events };
}

module.exports = {
    POSE_NAMES, HAND_NAMES, POSE_USED, GROUPS, PARTNER, ANGLE_BINS, HIT_M, groupOf, binOf,
    lookAt, makeCamera, project, inPicture, toCamera, truthAt, frontOf, viewAngle, rng,
    toPx, toNorm, readingPoints, scoreCamera, fitNoise, rateAt, makeNoise, paperReading,
};
