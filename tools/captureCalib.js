'use strict';

/**
 * Sync and calibration from the person the cameras see (HANDOFF-vtuber-capture CAP-4, capture-plan.md §2.2, §2.3). Plain Node, our own
 * maths (all decades-old prior art, §2.10; no solver library): the small linear algebra, motion sync, the normalised eight-point first
 * guess with RANSAC, the bundle adjustment (Levenberg-Marquardt, each frame's points eliminated by Schur), resection, the drift check,
 * the clap detector and the wand's dot finder. test/captureCalib.test.js holds the hand-worked cases; tools/capture-calib.js runs it.
 *
 * Conventions are captureScene.js's: a camera's R (row-major), t take world to camera (OpenCV: x right, y down, z forward), pixel centres
 * at whole numbers, radial k1, k2 on the normalised point, one focal length (square pixels), the principal point at the picture's centre.
 * The first part (the linear algebra, the camera model, motion sync, the first guess, the bundle adjustment, scale) is in
 * src/shared/twoView/calib.js, where the app can use it too; it's handed on from here as before (VT-35).
 * Times are session ms. A camera's offset d is how much later its session time is than the front camera's for the same instant.
 */

const calib = require('../src/shared/twoView/calib');

const {
    nullVector, cholesky, cholSolve, sub, add, scale, dot, norm, orthonormal, projJ, newProj, triangulate, HAND_BASE, GROUP_NAMES, groupOfJoint,
    sampleAt, newSample, shoulderPx, quantile, speedGrid, corrAt, normaliser, rng, focalOfFov, fovOfFocal, epipolarSync, bundle, residuals,
    sigmaFrom,
} = calib;

/* ---- The camera model ---------------------------------------------------------------------------------------------------------------- */

/** A solver camera from a scene's (captureScene) or a calibration's: { R, t, f, cx, cy, k1, k2, w, h }. */
const solverCam = (c) => ({ R: c.R.slice(), t: c.t.slice(), f: c.f || c.K.fx, cx: c.cx != null ? c.cx : c.K ? c.K.cx : (c.w - 1) / 2, cy: c.cy != null ? c.cy : c.K ? c.K.cy : (c.h - 1) / 2, k1: c.k1 != null ? c.k1 : (c.K && c.K.k1) || 0, k2: c.k2 != null ? c.k2 : (c.K && c.K.k2) || 0, w: c.w, h: c.h, d: c.d || 0 });

/* ---- A camera that keeps its own clock (CAP-7p): an offset and a rate ------------------------------------------------------------------ */

/*
 * A phone's own video is placed on the session clock by its file's date (seconds off), and its clock runs at its own rate (about 50 ppm,
 * ~45 ms over 15 minutes). Its offset against the front is then a line in time, d(a) = d0 + rate·(a - pivot) (a: front session ms), not
 * a constant. The fit: a wide coarse search over the whole session, the offset in windows along it (motion, then again within ±60 ms of
 * the first line), and a robust line through them; the camera's track is then re-timed onto the front's clock (the line taken out; the motion
 * rate only when its standard error is small), and the solve runs as for any camera. After the solve, two passes by the epipolar geometry
 * (sharper; 120 ms then 30 ms windows) fit what's left of the line, the track re-timed and the solve refined after each. Cameras on the session's own clock never pass through here: their sync is CAP-4's, unchanged.
 */
const SYNC_JOINTS = [0, 13, 14, 15, 16, HAND_BASE.l, HAND_BASE.r];

/** The best lag of b against a over lags [0, nLag) (b[q + l] against a[q]): { l (fractional, by a parabola), peak }. */
function bestLag(ga, gb, nLag) {
    const score = new Float64Array(nLag);
    for (let l = 0; l < nLag; l += 1) {
        let s = 0, w = 0;
        ga.forEach((a, ji) => { const r = corrAt(a, gb[ji], l); if (Number.isFinite(r.r)) { s += r.r * Math.sqrt(r.n); w += Math.sqrt(r.n); } });
        score[l] = w ? s / w : -1;
    }
    let best = 0;
    for (let i = 1; i < nLag; i += 1) if (score[i] > score[best]) best = i;
    let frac = 0;
    if (best > 0 && best < nLag - 1) { const a = score[best - 1], b = score[best], e = score[best + 1], den = a - 2 * b + e; if (Number.isFinite(a) && Number.isFinite(e) && den < 0) frac = (0.5 * (a - e)) / den; }
    // (The runner-up away from the peak: a near tie means a repeated move fooled the search.)
    let second = -1;
    const away = Math.max(3, Math.round(nLag / 50));
    for (let i = 0; i < nLag; i += 1) if (Math.abs(i - best) > away && score[i] > second) second = score[i];
    return { l: best + frac, peak: score[best], second, edge: best === 0 || best === nLag - 1 };
}

/**
 * Camera c's offset against ref in front-clock window [from, to), searched within ±span of centre (ms), on a g ms grid: { d, peak, second,
 * edge }, or null when the window has too little motion in both.
 */
function windowOffset(tracks, c, from, to, centre, { ref = 0, span = 200, g = 4, smoothMs = 40, joints = SYNC_JOINTS } = {}) {
    const len = Math.floor((to - from) / g), L = Math.round(span / g);
    if (len < 50) return null;
    const smooth = Math.max(1, Math.round(smoothMs / g)) | 1;
    const js = tracks[ref].J === 1 ? [0] : joints;
    const ga = js.map((j) => speedGrid(tracks[ref], j, from, len, g, smooth));
    const gb = js.map((j) => speedGrid(tracks[c], j, from + centre - L * g, len + 2 * L, g, smooth));
    const b = bestLag(ga, gb, 2 * L + 1);
    if (!(b.peak > -1)) return null;
    return { d: centre + (b.l - L) * g, peak: b.peak, second: b.second, edge: b.edge };
}

/** A robust line y = a + b·x through points (Tukey's biweight, reweighted): { a, b, n (points kept), rms (ms) }. */
function robustLine(pts, { floor = 0.5, iters = 8 } = {}) {
    let w = pts.map((p) => p.w || 1), a = 0, b = 0;
    for (let it = 0; it < iters; it += 1) {
        let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
        pts.forEach((p, i) => { const v = w[i]; sw += v; sx += v * p.x; sy += v * p.y; sxx += v * p.x * p.x; sxy += v * p.x * p.y; });
        if (!(sw > 0)) break;
        const mx = sx / sw, my = sy / sw, vxx = sxx / sw - mx * mx;
        b = vxx > 1e-9 ? (sxy / sw - mx * my) / vxx : 0;
        a = my - b * mx;
        const res = pts.map((p) => p.y - a - b * p.x);
        const s = Math.max(floor, 1.4826 * quantile(res.map(Math.abs), 0.5));
        w = pts.map((p, i) => { const u = res[i] / (4.685 * s); return Math.abs(u) < 1 ? (p.w || 1) * (1 - u * u) ** 2 : 0; });
    }
    const kept = pts.filter((_, i) => w[i] > 0);
    const rms = kept.length ? Math.sqrt(kept.reduce((m, p) => m + (p.y - a - b * p.x) ** 2, 0) / kept.length) : null;
    return { a, b, n: kept.length, rms };
}

/** Windows along the overlap of ref and camera c (front clock): [{ from, to, mid }]. */
function windowsOf(tracks, c, d, { ref = 0, winMs = null, hopMs = null } = {}) {
    const a0 = Math.max(tracks[ref].at[0], tracks[c].at[0] - d), a1 = Math.min(tracks[ref].at[tracks[ref].n - 1], tracks[c].at[tracks[c].n - 1] - d);
    const span = a1 - a0;
    if (!(span > 0)) return [];
    const win = winMs || Math.min(60000, Math.max(20000, span / 6)), hop = hopMs || win / 2;
    const out = [];
    for (let f = a0; f + win <= a1 + 1e-6; f += hop) out.push({ from: f, to: f + win, mid: f + win / 2 });
    if (!out.length) out.push({ from: a0, to: a1, mid: (a0 + a1) / 2 });
    return out;
}

/**
 * Camera c's own clock against ref, by motion: { d0 (ms at pivot), rate (camera ms per front ms, less 1), pivot, coarse, windows, line }.
 * searchMs: how far the file's placing may be off.
 */
function clockFit(tracks, c, { ref = 0, searchMs = 30000, coarseG = 40, minPeak = 0.3, maxSePpm = 25 } = {}) {
    const tr = tracks[ref], tc = tracks[c];
    // The coarse search: the whole overlap, ±searchMs.
    const T0 = tr.at[0], len = Math.floor((tr.at[tr.n - 1] - T0) / coarseG) + 1, L = Math.round(searchMs / coarseG);
    const smooth = Math.max(1, Math.round(160 / coarseG)) | 1;
    const ga = SYNC_JOINTS.map((j) => speedGrid(tr, j, T0, len, coarseG, smooth));
    const gb = SYNC_JOINTS.map((j) => speedGrid(tc, j, T0 - L * coarseG, len + 2 * L, coarseG, smooth));
    const cb = bestLag(ga, gb, 2 * L + 1);
    const coarse = { d: (cb.l - L) * coarseG, peak: cb.peak, second: cb.second, edge: cb.edge };
    // Windows, twice: about the coarse offset (wide), then about the first line (narrow).
    const pivot = tr.at[0] + (tr.at[tr.n - 1] - tr.at[0]) / 2;
    let line = { a: coarse.d, b: 0 }, wins = [];
    for (const span of [300, 60]) {
        wins = windowsOf(tracks, c, line.a, { ref }).map((w) => ({ ...w, ...(windowOffset(tracks, c, w.from, w.to, line.a + line.b * (w.mid - pivot), { ref, span }) || { d: null }) }));
        const pts = wins.filter((w) => w.d != null && w.peak >= minPeak && !w.edge).map((w) => ({ x: w.mid - pivot, y: w.d, w: w.peak }));
        if (pts.length < 2) break;
        line = robustLine(pts);
        // (Motion's windows wander by tens of ms with what the person does: a rate is taken only when the windows pin it, its standard
        // error under maxSePpm. Otherwise the offset alone, and the epipolar windows after the solve find the rate.)
        const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length, sxx = pts.reduce((s, p) => s + (p.x - mx) ** 2, 0);
        line.se = sxx > 0 && Number.isFinite(line.rms) ? line.rms / Math.sqrt(sxx) : Infinity;
        if (!(line.se * 1e6 <= maxSePpm)) { line.b = 0; line.used = false; } else line.used = true;
    }
    return { d0: line.a, rate: line.b, pivot, coarse, windows: wins.map((w) => ({ mid: w.mid, d: w.d, peak: w.peak })), line: { n: line.n, rms: line.rms, sePpm: Number.isFinite(line.se) ? line.se * 1e6 : null, rateUsed: !!line.used } };
}

/**
 * The same windows by the epipolar geometry of a solve (cams, camera c's track already re-timed): what's left of the line, { e0 (ms at
 * pivot), rate, n, rms, windows }. Each window's offset within ±span of cams[c].d.
 */
function clockFitEpipolar(tracks, cams, c, pivot, { span = 30, g = 1 } = {}) {
    const wins = windowsOf(tracks, c, cams[c].d).map((w) => {
        const e = epipolarSync(tracks, cams, c, { span, g, from: w.from, to: w.to });
        return { ...w, d: Number.isFinite(e.cost) && !e.edge && e.n >= 30 ? e.d : null, n: e.n };
    });
    const pts = wins.filter((w) => w.d != null).map((w) => ({ x: w.mid - pivot, y: w.d }));
    const line = pts.length >= 2 ? robustLine(pts, { floor: 0.2 }) : { a: cams[c].d, b: 0, n: pts.length, rms: null };
    return { e0: line.a, rate: line.b, n: line.n, rms: line.rms, windows: wins.map((w) => ({ mid: w.mid, d: w.d, n: w.n })) };
}

/**
 * An own clock as a map of the camera's times onto the front camera's: retimed = scale·t + shift, so the instant at front time a sits at
 * a (offset 0). From a line d(a) = d0 + rate·(a - pivot): t = a + d0 + rate·(a - pivot), so a = (t - d0 + rate·pivot) / (1 + rate).
 */
const clockOfLine = (d0, rate, pivot) => ({ scale: 1 / (1 + rate), shift: (rate * pivot - d0) / (1 + rate) });

/** Two maps, the first then the second. */
const clockThen = (m1, m2) => ({ scale: m2.scale * m1.scale, shift: m2.scale * m1.shift + m2.shift });

const clockAt = (m, t) => m.scale * t + m.shift;

/** A track's copy on a re-timed clock (its readings shared). */
function retimed(tr, m) {
    const at = Float64Array.from(tr.at, (t) => clockAt(m, t));
    return { ...tr, at, dt: tr.dt * m.scale, fps: tr.fps / m.scale };
}

/* ---- Residuals, leave-one-camera-out, the bones' spread --------------------------------------------------------------------------- */

/** p50 and p95 of a list of lists. */
function pcts(lists) {
    const all = [].concat(...lists);
    return { n: all.length, p50: quantile(all, 0.5), p95: quantile(all, 0.95) };
}

/* ---- Adding a camera by resection (§2.3 step 5) ------------------------------------------------------------------------------------ */

/** P (flat 3×4) from ≥ 6 [X, u, v], normalised both sides. */
function dltResect(corr) {
    let m = [0, 0, 0];
    for (const c of corr) m = add(m, c[0]);
    m = scale(m, 1 / corr.length);
    let d = 0;
    for (const c of corr) d += norm(sub(c[0], m));
    const s3 = Math.sqrt(3) / (d / corr.length);
    const T2 = normaliser(corr.map((c) => [c[1], c[2]]));
    const rows = [];
    for (const c of corr) {
        const X = scale(sub(c[0], m), s3), u = T2[0] * c[1] + T2[2], v = T2[4] * c[2] + T2[5];
        rows.push([X[0], X[1], X[2], 1, 0, 0, 0, 0, -u * X[0], -u * X[1], -u * X[2], -u]);
        rows.push([0, 0, 0, 0, X[0], X[1], X[2], 1, -v * X[0], -v * X[1], -v * X[2], -v]);
    }
    const p = nullVector(rows);
    // Undo the normalisations: P = T2⁻¹ Pn T3, T3 = [s3 I | -s3 m].
    const Pn = [p.slice(0, 4), p.slice(4, 8), p.slice(8, 12)];
    const T3 = [[s3, 0, 0, -s3 * m[0]], [0, s3, 0, -s3 * m[1]], [0, 0, s3, -s3 * m[2]], [0, 0, 0, 1]];
    const PT = Pn.map((r) => [0, 1, 2, 3].map((j) => r[0] * T3[0][j] + r[1] * T3[1][j] + r[2] * T3[2][j] + r[3] * T3[3][j]));
    const si = 1 / T2[0];
    const Ti = [[si, 0, -T2[2] * si], [0, si, -T2[5] * si], [0, 0, 1]];
    return Ti.map((r) => [0, 1, 2, 3].map((j) => r[0] * PT[0][j] + r[1] * PT[1][j] + r[2] * PT[2][j])).flat();
}

/** P = K [R | t] split (RQ by Gram-Schmidt from the bottom row): { f, cx, cy, R, t }, P's sign chosen so det R = +1. */
function decomposeP(P) {
    let M = [P[0], P[1], P[2], P[4], P[5], P[6], P[8], P[9], P[10]], p4 = [P[3], P[7], P[11]];
    const det = M[0] * (M[4] * M[8] - M[5] * M[7]) - M[1] * (M[3] * M[8] - M[5] * M[6]) + M[2] * (M[3] * M[7] - M[4] * M[6]);
    if (det < 0) { M = M.map((x) => -x); p4 = p4.map((x) => -x); }
    const m1 = M.slice(0, 3), m2 = M.slice(3, 6), m3 = M.slice(6, 9);
    const k33 = norm(m3), r3 = scale(m3, 1 / k33);
    const k23 = dot(m2, r3), r2p = sub(m2, scale(r3, k23)), k22 = norm(r2p), r2 = scale(r2p, 1 / k22);
    const k13 = dot(m1, r3), k12 = dot(m1, r2), r1p = sub(sub(m1, scale(r2, k12)), scale(r3, k13)), k11 = norm(r1p), r1 = scale(r1p, 1 / k11);
    const K = [k11 / k33, k12 / k33, k13 / k33, 0, k22 / k33, k23 / k33, 0, 0, 1], q = scale(p4, 1 / k33);
    // t = K⁻¹ q (upper triangular).
    const t2 = q[2], t1 = (q[1] - K[5] * t2) / K[4], t0 = (q[0] - K[1] * t1 - K[2] * t2) / K[0];
    return { f: (K[0] + K[4]) / 2, fx: K[0], fy: K[4], skew: K[1], cx: K[2], cy: K[5], R: [...r1, ...r2, ...r3], t: [t0, t1, t2] };
}

/** A resection's reprojection error for one [X, u, v] (∞ at the camera's plane). */
function resectErr(P, c) {
    const X = c[0], w = P[8] * X[0] + P[9] * X[1] + P[10] * X[2] + P[11];
    if (!(Math.abs(w) > 1e-12)) return Infinity;
    return Math.hypot((P[0] * X[0] + P[1] * X[1] + P[2] * X[2] + P[3]) / w - c[1], (P[4] * X[0] + P[5] * X[1] + P[6] * X[2] + P[7]) / w - c[2]);
}

/**
 * Whether a P can be a real camera (review H1: on a flat or wrongly timed cloud a six-point solve can fit with a camera no lens makes):
 * square pixels (fx, fy within 15%), little skew, the principal point near the middle, the focal length in `fRange`, and ≥ 95% of the
 * points `idx` in front of it.
 */
function plausibleP(P, corr, idx, { w, h, fRange }) {
    const dp = decomposeP(P);
    if (!(dp.fx > 0 && dp.fy > 0) || Math.abs(dp.fx / dp.fy - 1) > 0.15 || Math.abs(dp.skew) > 0.1 * dp.f) return false;
    if (!(dp.f >= fRange[0] && dp.f <= fRange[1])) return false;
    if (Math.abs(dp.cx - (w - 1) / 2) > 0.25 * w || Math.abs(dp.cy - (h - 1) / 2) > 0.25 * h) return false;
    return inFront(P, corr, idx);
}

/** Whether ≥ 95% of the points `idx` are in front of P (det M's sign times P's third row is the depth's). */
function inFront(P, corr, idx) {
    const M = [P[0], P[1], P[2], P[4], P[5], P[6], P[8], P[9], P[10]];
    const sg = Math.sign(M[0] * (M[4] * M[8] - M[5] * M[7]) - M[1] * (M[3] * M[8] - M[5] * M[6]) + M[2] * (M[3] * M[7] - M[4] * M[6]));
    let front = 0;
    for (const i of idx) { const X = corr[i][0]; if (sg * (P[8] * X[0] + P[9] * X[1] + P[10] * X[2] + P[11]) > 0) front += 1; }
    return front >= 0.95 * idx.length;
}

/** Up to n of a list, picked at random (seeded) and kept in order: a fixed stride can land on one joint every time. */
function spreadPick(list, n, seed = 7) {
    if (list.length <= n) return list;
    const R = rng(seed), idx = Array.from({ length: list.length }, (_, i) => i);
    for (let i = 0; i < n; i += 1) { const j = i + Math.floor(R() * (list.length - i)); const t = idx[i]; idx[i] = idx[j]; idx[j] = t; }
    return idx.slice(0, n).sort((a, b) => a - b).map((i) => list[i]);
}

/**
 * Resection by RANSAC over six-point linear solves, refit on the inliers (reprojection ≤ thr px): { P, inliers }. With `camera`
 * ({ w, h, fRange }) a hypothesis counts only when it can be a real camera (plausibleP); none that can → { P: null, inliers: [] }. (A
 * six-point solve's lens is too noisy to judge: it need only have its inliers in front, and each new best is refitted on its inliers and
 * judged whole, locally optimised RANSAC.)
 * With `strata` (a key per point, e.g. its joint), each of the six is drawn from a stratum picked evenly, so a joint read far more often
 * than the rest (the face, from the side) doesn't fill every sample with one small, flat cloud.
 */
function resectRansac(corr, { iters = 400, thr = 15, seed = 5, camera = null, strata = null } = {}) {
    const R = rng(seed);
    const ok = (P, idx) => !camera || plausibleP(P, corr, idx, camera);
    const inliersOf = (P) => { const inl = []; for (let i = 0; i < corr.length; i += 1) if (resectErr(P, corr[i]) <= thr) inl.push(i); return inl; };
    let groups = null;
    if (strata) { const m = new Map(); strata.forEach((k, i) => { if (!m.has(k)) m.set(k, []); m.get(k).push(i); }); groups = [...m.values()]; }
    const draw = groups && groups.length >= 3 ? () => { const g = groups[Math.floor(R() * groups.length)]; return g[Math.floor(R() * g.length)]; } : () => Math.floor(R() * corr.length);
    let best = [], bestP = null;
    for (let it = 0; it < iters; it += 1) {
        const pick = new Set();
        for (let tries = 0; pick.size < 6 && tries < 200; tries += 1) pick.add(draw());
        if (pick.size < 6) continue;
        const P = dltResect([...pick].map((i) => corr[i]));
        const inl = inliersOf(P);
        if (inl.length <= best.length || inl.length < 6) continue;
        if (!camera) { best = inl; bestP = P; continue; }
        if (!inFront(P, corr, inl)) continue;
        const P2 = dltResect(inl.map((i) => corr[i])), inl2 = inliersOf(P2);
        if (inl2.length > best.length && inl2.length >= 6 && ok(P2, inl2)) { best = inl2; bestP = P2; } else if (ok(P, inl)) { best = inl; bestP = P; }
    }
    if (!bestP) return { P: null, inliers: [] };
    let P = dltResect(best.map((i) => corr[i]));
    let inl = inliersOf(P);
    if (inl.length >= 6) { const P2 = dltResect(inl.map((i) => corr[i])); if (ok(P2, inl)) P = P2; }
    if (!ok(P, inl)) { P = bestP; inl = best; }
    return { P, inliers: inl };
}

/**
 * A new camera's offset against the front one by resection (review H2: motion sync and the epipolar refit can settle 200 ms out on a
 * camera at a new place): for each candidate offset on a grid, the frozen points against its readings there, resected; the offset
 * whose resection fits them best (`frac`: 1 less the mean truncated squared miss over thr²) wins, then a finer grid about it and a
 * parabola. Throws when the best sits at the grid's edge or doesn't stand clear of the rest (no offset fits). Returns { d, frac, median,
 * grid }.
 */
function timeByResection(pts, tr, camera, { span = 600, g = 20, fine = 4, maxPts = 1500, minFrac = 0.5, clear = 0.15, thr = 15 } = {}) {
    const S = newSample();
    const use = spreadPick(pts, maxPts);
    const at = (d, iters) => {
        const corr = [];
        for (const p of use) if (sampleAt(tr, p.j, p.a + d, S)) corr.push([p.X, S.u, S.v, p.j]);
        if (corr.length < 30) return { d, frac: 0, n: corr.length };
        const rs = resectRansac(corr, { iters, camera, strata: corr.map((c) => c[3]) });
        if (!rs.P) return { d, frac: 0, n: corr.length };
        // (The fit: 1 less the mean truncated squared miss over thr², so 1 is every point exact and 0 none within thr; smooth in d,
        // where an inlier count is flat across the offsets whose misses all sit under thr.)
        let s = 0;
        for (const c of corr) s += Math.min(resectErr(rs.P, c) ** 2, thr * thr);
        return { d, frac: 1 - s / (corr.length * thr * thr), n: corr.length };
    };
    const grid = [];
    for (let d = -span; d <= span + 1e-9; d += g) grid.push(at(d, 150));
    let b = 0;
    for (let i = 1; i < grid.length; i += 1) if (grid[i].frac > grid[b].frac) b = i;
    const median = quantile(grid.map((x) => x.frac), 0.5);
    const summary = grid.map((x) => [x.d, Math.round(x.frac * 1000) / 1000]);
    if (grid[b].frac < minFrac || grid[b].frac < median + clear) throw new Error(`no offset fits the new camera (the best, ${grid[b].d} ms, fits ${grid[b].frac.toFixed(2)}; the median offset ${median.toFixed(2)})`);
    if (b === 0 || b === grid.length - 1) throw new Error(`the new camera's offset is at the search's edge (${grid[b].d} ms of ±${span})`);
    const near = [];
    for (let d = grid[b].d - g; d <= grid[b].d + g + 1e-9; d += fine) near.push(at(d, 300));
    let c = 0;
    for (let i = 1; i < near.length; i += 1) if (near[i].frac > near[c].frac) c = i;
    let d = near[c].d;
    if (c > 0 && c < near.length - 1) { const a = near[c - 1].frac, m = near[c].frac, e = near[c + 1].frac, den = a - 2 * m + e; if (den < 0) d += ((0.5 * (a - e)) / den) * fine; }
    return { d, frac: near[c].frac, median, grid: summary };
}

/**
 * A new camera placed against frozen ones (§2.3 step 5): the frozen cameras' points (triangulated where ≥ 2 of them read a joint and
 * agree), its offset by resection over a grid (timeByResection), a linear resection with RANSAC that keeps only cameras a lens can make,
 * then LM on its own readings over its turn, place, focal, k1, k2 and offset (or its turn, place and offset when its lens is stored). The
 * frozen cameras aren't touched. Its fit is checked: `ok` is false (with `why`) when its readings' median miss is over `maxP50` px or its
 * field of view is outside 40-120°; a caller never keeps such a camera.
 * tracks: the frozen cameras' tracks then the new one's last; frozen: their solver cameras.
 */
function addCamera(tracks, frozen, { lens = null, step = 2, sigma = 4, frozenSigma = null, from = -Infinity, to = Infinity, d: dKnown = null, maxP50 = 8, span = 600 } = {}) {
    const n = tracks.length - 1, ref = tracks[0], J = ref.J, S = newSample(), Pp = newProj(false), tr = tracks[n];
    const fovRange = [focalOfFov(tr.w, 120), focalOfFov(tr.w, 40)];
    const camera = { w: tr.w, h: tr.h, fRange: lens ? [lens.f / 1.25, lens.f * 1.25] : fovRange };
    // The frozen points: every `step` front frame, each joint the frozen cameras read twice or more and agree on (≤ 3σ, σ the solve's
    // own spread for that camera and the joint's group when given: one σ for all keeps the precise face and hands and throws out the
    // body, which leaves a camera at the side a small, flat cloud of face points).
    const sigOf = (c, j) => (frozenSigma && frozenSigma[c] ? frozenSigma[c][J === 1 ? 0 : groupOfJoint(j)] || sigma : sigma);
    const pts = [];
    for (let i = 0; i < ref.n; i += step) for (let j = 0; j < J; j += 1) {
        if (ref.at[i] < from || ref.at[i] >= to) continue;
        const views = [];
        frozen.forEach((cam, c) => { if (sampleAt(tracks[c], j, ref.at[i] + cam.d, S)) views.push({ cam, c, u: S.u, v: S.v }); });
        if (views.length < 2) continue;
        const X = triangulate(views);
        if (!X) continue;
        const worst = Math.max(...views.map((o) => (projJ(o.cam, X, Pp) ? Math.hypot(Pp.u - o.u, Pp.v - o.v) / sigOf(o.c, j) : Infinity)));
        if (worst > 3 * (views.length > 2 ? 1 : 0.5)) continue;
        pts.push({ i, a: ref.at[i], j, X });
    }
    if (pts.length < 30) throw new Error(`the frozen cameras agree on too few points (${pts.length})`);
    const timing = dKnown == null ? timeByResection(pts, tr, camera, { span }) : null;
    const d = dKnown == null ? timing.d : dKnown;
    const corr = [];
    for (const p of pts) if (sampleAt(tr, p.j, p.a + d, S)) corr.push([p.X, S.u, S.v, p]);
    if (corr.length < 30) throw new Error(`the new camera reads too few of the frozen points (${corr.length})`);
    const sample = spreadPick(corr, 4000);
    const rs = resectRansac(sample, { camera, strata: sample.map((c) => c[3].j) });
    if (!rs.P) throw new Error('no resection of the new camera is a camera a lens can make');
    const dp = decomposeP(rs.P);
    const cam = { R: orthonormal(dp.R), t: dp.t, f: lens ? lens.f : dp.f, cx: (tr.w - 1) / 2, cy: (tr.h - 1) / 2, k1: lens ? lens.k1 : 0, k2: lens ? lens.k2 : 0, w: tr.w, h: tr.h, d };
    // LM on the new camera alone, the frozen points held: one frame per front frame, its points fixed.
    const byFrame = new Map();
    for (const p of pts) {
        if (!byFrame.has(p.i)) byFrame.set(p.i, { i: p.i, a: p.a, X: new Float64Array(J * 3), has: new Uint8Array(J) });
        const f = byFrame.get(p.i); f.X.set(p.X, p.j * 3); f.has[p.j] = 1;
    }
    const frames = [...byFrame.values()];
    const solo = [{ ...cam, fix: { lens: !!lens } }];
    const one = [tr];
    const misses = () => {
        const res = { reproj: [GROUP_NAMES.map(() => [])] };
        for (const f of frames) for (let j = 0; j < J; j += 1) if (f.has[j] && sampleAt(tr, j, f.a + solo[0].d, S) && projJ(solo[0], [f.X[j * 3], f.X[j * 3 + 1], f.X[j * 3 + 2]], Pp)) res.reproj[0][J === 1 ? 0 : groupOfJoint(j)].push(Math.hypot(Pp.u - S.u, Pp.v - S.v));
        return res;
    };
    const r1 = bundle(one, solo, frames, { fixPoints: true, sigma: [GROUP_NAMES.map(() => sigma)], iters: 60 });
    // Again with its own spreads.
    const r2 = bundle(one, solo, frames, { fixPoints: true, sigma: sigmaFrom(misses()), iters: 60 });
    const out = { ...solo[0] };
    delete out.fix;
    // Its fit: the median and p95 miss over every frozen point it reads (points behind it aren't read: a fit that loses half fails).
    const all = misses().reproj[0].flat(), seen = frames.reduce((s, f) => s + f.has.reduce((a, x) => a + x, 0), 0);
    const p50 = quantile(all, 0.5), p95 = quantile(all, 0.95), fovDeg = fovOfFocal(out.w, out.f);
    let why = null;
    if (p50 == null || !(p50 <= maxP50)) why = `its readings miss the frozen points by ${p50 == null ? '?' : p50.toFixed(1)} px (median; the bound is ${maxP50})`;
    else if (!(fovDeg >= 40 && fovDeg <= 120)) why = `its field of view comes out at ${fovDeg.toFixed(1)}°`;
    else if (all.length < 0.5 * corr.length) why = `it reads only ${all.length} of the ${corr.length} points it read before the fit`;
    return {
        cam: out, ok: !why, why, sync: d, timing, dlt: { f: dp.f, inliers: rs.inliers.length, of: sample.length }, points: pts.length,
        fit: { p50, p95, n: all.length, of: seen, fovDeg }, rounds: [r1, r2].map((r) => ({ cost: r.cost, iters: r.iters, obs: r.obs })),
    };
}

/* ---- The drift check (§2.3 step 6) ------------------------------------------------------------------------------------------------- */

/**
 * Each camera's leave-one-out residual per window (median dx, dy, |r|), then per camera the one split that best divides its windows' mean
 * residual into two steady parts. A camera is flagged when that step is larger than `minPx` and `k`× the windows' own scatter.
 * Returns { windows, cameras: [{ k, split (ms), jump (px), scatter, flagged }] , found (the flagged camera with the largest jump) }.
 */
function driftCheck(tracks, cams, { windowMs = 10000, step = 3, minPx = 4, k = 4 } = {}) {
    const ref = tracks[0], T0 = ref.at[0], T1 = ref.at[ref.n - 1];
    const res = residuals(tracks, cams, { step, loo: true });
    const nW = Math.max(1, Math.ceil((T1 - T0) / windowMs));
    const per = cams.map((_, c) => {
        const wins = Array.from({ length: nW }, () => ({ dx: [], dy: [], r: [] }));
        for (const [a, dx, dy] of res.vec[c]) { const w = Math.min(nW - 1, Math.floor((a - T0) / windowMs)); wins[w].dx.push(dx); wins[w].dy.push(dy); wins[w].r.push(Math.hypot(dx, dy)); }
        return wins.map((w, q) => ({ t: T0 + q * windowMs, n: w.r.length, dx: quantile(w.dx, 0.5), dy: quantile(w.dy, 0.5), r: quantile(w.r, 0.5) }));
    });
    const cameras = per.map((wins, c) => {
        const W = wins.filter((w) => w.n >= 20);
        if (c === 0 && cams.length < 3) return { k: c, flagged: false };
        let best = null;
        for (let s = 2; s <= W.length - 2; s += 1) {
            const L = W.slice(0, s), R = W.slice(s);
            const mean = (l, key) => l.reduce((x, w) => x + w[key], 0) / l.length;
            const mL = [mean(L, 'dx'), mean(L, 'dy')], mR = [mean(R, 'dx'), mean(R, 'dy')];
            const ss = L.reduce((x, w) => x + (w.dx - mL[0]) ** 2 + (w.dy - mL[1]) ** 2, 0) + R.reduce((x, w) => x + (w.dx - mR[0]) ** 2 + (w.dy - mR[1]) ** 2, 0);
            if (!best || ss < best.ss) best = { s, ss, at: W[s].t, jump: Math.hypot(mL[0] - mR[0], mL[1] - mR[1]), scatter: Math.sqrt(ss / Math.max(1, W.length - 2)) };
        }
        if (!best) return { k: c, flagged: false };
        // (The split to the second: the readings' own vectors, 30 s each side, the split that parts their medians most.)
        const v = res.vec[c];
        let fine = best.at, most = -1;
        for (let s = best.at - windowMs; s <= best.at + windowMs; s += 1000) {
            const Lv = v.filter((x) => x[0] < s && x[0] >= s - 30000), Rv = v.filter((x) => x[0] >= s && x[0] < s + 30000);
            if (Lv.length < 30 || Rv.length < 30) continue;
            const jump = Math.hypot(quantile(Lv.map((x) => x[1]), 0.5) - quantile(Rv.map((x) => x[1]), 0.5), quantile(Lv.map((x) => x[2]), 0.5) - quantile(Rv.map((x) => x[2]), 0.5));
            if (jump > most) { most = jump; fine = s; }
        }
        return { k: c, split: fine, coarse: best.at, jump: best.jump, scatter: best.scatter, flagged: best.jump > minPx && best.jump > k * best.scatter };
    });
    const flagged = cameras.filter((c) => c.flagged).sort((a, b) => b.jump - a.jump);
    return { windowMs, windows: per, cameras, found: flagged[0] || null };
}

/* ---- Claps (§2.2 step 3) ------------------------------------------------------------------------------------------------------------ */

/** The hands' gap in a track's frames (px): the palms' centres when both hands are read, else the pose's hand points; NaN unread. */
function handGap(tr) {
    const { J, n, pos } = tr, ok = tr.okRaw || tr.ok, g = new Float64Array(n).fill(NaN);
    const centre = (i, list) => { let x = 0, y = 0; for (const j of list) { if (!ok[i * J + j]) return null; x += pos[(i * J + j) * 2]; y += pos[(i * J + j) * 2 + 1]; } return [x / list.length, y / list.length]; };
    const palm = (b) => [0, 5, 9, 13, 17].map((q) => b + q);
    for (let i = 0; i < n; i += 1) {
        let a = centre(i, palm(HAND_BASE.l)), b = centre(i, palm(HAND_BASE.r));
        if (!a || !b) { a = centre(i, [15, 17, 19]); b = centre(i, [16, 18, 20]); }
        if (a && b) g[i] = Math.hypot(a[0] - b[0], a[1] - b[1]);
    }
    return g;
}

/**
 * Claps in a series of hands' gaps at times `t`: sharp minima (the gap falls and rises by `drop` of the scale within `sharpMs` each side,
 * and is under `close` of it), each moment the meeting of the line through the two samples before and the two after.
 */
function vFit(t, gap, i, span) {
    const idx = [];
    for (let q = i; q >= 0 && t[i] - t[q] <= span; q -= 1) if (Number.isFinite(gap[q])) idx.push(q);
    for (let q = i + 1; q < gap.length && t[q] - t[i] <= span; q += 1) if (Number.isFinite(gap[q])) idx.push(q);
    const lo = t[i - 1], hi = t[i + 1];
    const fit = (use) => {
        let best = null;
        for (let tau = lo; tau <= hi; tau += 0.5) {
            // gap = a + bL·(tau − t) before tau, a + bR·(t − tau) after: linear least squares in (a, bL, bR).
            const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
            for (const q of use) { const x = [1, t[q] < tau ? tau - t[q] : 0, t[q] >= tau ? t[q] - tau : 0]; for (let a = 0; a < 3; a += 1) { r[a] += x[a] * gap[q]; for (let b = 0; b < 3; b += 1) M[a][b] += x[a] * x[b]; } }
            const L = Float64Array.from(M.flat()); for (let a = 0; a < 3; a += 1) L[a * 3 + a] += 1e-9;
            if (!cholesky(L, 3)) continue;
            const p = Float64Array.from(r); cholSolve(L, 3, p);
            if (!(p[1] > 0 && p[2] > 0)) continue;
            let e = 0; for (const q of use) { const m = p[0] + (t[q] < tau ? p[1] * (tau - t[q]) : p[2] * (t[q] - tau)); e += (m - gap[q]) ** 2; }
            if (!best || e < best.e) best = { tau, e, p };
        }
        return best;
    };
    const before = idx.filter((q) => t[q] < t[i]).length, after = idx.filter((q) => t[q] > t[i]).length;
    if (before < 2 || after < 2) return null;
    let b = fit(idx);
    if (!b) return null;
    const res = idx.map((q) => Math.abs(b.p[0] + (t[q] < b.tau ? b.p[1] * (b.tau - t[q]) : b.p[2] * (t[q] - b.tau)) - gap[q]));
    const cut = 3 * Math.max(quantile(res, 0.5), 1);
    const keep = idx.filter((_, k) => res[k] <= cut);
    let use = idx;
    if (keep.length >= 4 && keep.length < idx.length) { const b2 = fit(keep); if (b2) { b = b2; use = keep; } }
    // The vertex exactly: each side's own straight line through the grid's split, and where they cross.
    const line = (qs) => { if (qs.length < 2) return null; let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0; for (const q of qs) { n += 1; sx += t[q]; sy += gap[q]; sxx += t[q] * t[q]; sxy += t[q] * gap[q]; } const den = n * sxx - sx * sx; if (!den) return null; const m = (n * sxy - sx * sy) / den; return { m, c: (sy - m * sx) / n }; };
    const A = line(use.filter((q) => t[q] < b.tau)), B = line(use.filter((q) => t[q] >= b.tau));
    if (A && B && A.m < 0 && B.m > 0) { const x = (B.c - A.c) / (A.m - B.m); if (x >= lo && x <= hi) return x; }
    return b.tau;
}

function clapsIn(t, gap, scalePx, { drop = 0.25, close = 0.6, sharpMs = 160, minApartMs = 200, vfitMs = 100 } = {}) {
    const out = [];
    const ok = (i) => i >= 0 && i < gap.length && Number.isFinite(gap[i]);
    for (let i = 1; i < gap.length - 1; i += 1) {
        if (![i - 1, i, i + 1].every(ok)) continue;
        if (!(gap[i] <= gap[i - 1] && gap[i] < gap[i + 1])) continue;
        if (gap[i] > close * scalePx) continue;
        let before = -Infinity, after = -Infinity;
        for (let q = i - 1; q >= 0 && t[i] - t[q] <= sharpMs; q -= 1) if (Number.isFinite(gap[q])) before = Math.max(before, gap[q]);
        for (let q = i + 1; q < gap.length && t[q] - t[i] <= sharpMs; q += 1) if (Number.isFinite(gap[q])) after = Math.max(after, gap[q]);
        if (before - gap[i] < drop * scalePx || after - gap[i] < drop * scalePx) continue;
        // The moment: a V (one vertex, a falling and a rising line) fitted to the samples within vfitMs, its vertex scanned at 0.5 ms
        // between the bottom's neighbours; the samples the first fit puts far off (a misread hand) dropped and the V fitted again.
        const at = vFit(t, gap, i, vfitMs);
        if (at == null) continue;
        if (out.length && at - out[out.length - 1].t < minApartMs) { if (gap[i] < out[out.length - 1].gap) out[out.length - 1] = { t: at, gap: gap[i] }; continue; }
        out.push({ t: at, gap: gap[i] });
    }
    return out;
}

/** A track's claps (session ms). */
function claps(tr, opt) {
    return clapsIn(Array.from(tr.at), handGap(tr), shoulderPx(tr), opt);
}

/**
 * Each camera's offset from claps: its claps matched to the front camera's (nearest to front + guess, within `win` ms); per camera the
 * median of the matched differences, and the start's and the end's apart (their difference shows drift).
 */
function clapOffsets(tracks, guess, { win = 120, edgeMs = 30000 } = {}) {
    const lists = tracks.map((tr) => claps(tr));
    const ref = lists[0], T0 = tracks[0].at[0], T1 = tracks[0].at[tracks[0].n - 1];
    return tracks.map((tr, c) => {
        if (c === 0) return { k: tr.k, claps: ref.length, offset: 0 };
        const diffs = [];
        for (const r of ref) {
            let best = null;
            for (const q of lists[c]) { const dd = q.t - r.t - guess[c]; if (Math.abs(dd) <= win && (!best || Math.abs(dd) < Math.abs(best.dd))) best = { dd, d: q.t - r.t }; }
            if (best) diffs.push({ t: r.t, d: best.d });
        }
        const med = (l) => (l.length ? quantile(l.map((x) => x.d), 0.5) : null);
        const start = diffs.filter((x) => x.t - T0 < edgeMs), end = diffs.filter((x) => T1 - x.t < edgeMs);
        return { k: tr.k, claps: lists[c].length, matched: diffs.length, offset: med(diffs), start: med(start), end: med(end), nStart: start.length, nEnd: end.length, all: diffs.map((x) => Math.round(x.d * 100) / 100) };
    });
}

/* ---- The wand's bright dot ------------------------------------------------------------------------------------------------------- */

/**
 * The brightest dot in a picture's luma (w × h, row-major): its sub-pixel centre (pixel centres at whole numbers), the weighted centroid
 * of what stands above the local background by more than `cut` of the peak's height, within r px of the brightest pixel. null when nothing
 * reaches `minPeak` or stands `minRise` above the background.
 */
function findDot(lum, w, h, { minPeak = 120, minRise = 60, r = 8, cut = 0.25 } = {}) {
    let best = -1, at = -1;
    for (let i = 0; i < w * h; i += 1) if (lum[i] > best) { best = lum[i]; at = i; }
    if (best < minPeak) return null;
    // (The first window is centred on the brightest pixel, the first of a saturated plateau, so it cuts the dot unevenly: again on the
    // centroid, up to three times, until the window stays put.)
    let cxi = at % w, cyi = (at - cxi) / w, out = null;
    for (let pass = 0; pass < 3; pass += 1) {
        const xa = Math.max(0, cxi - r), xb = Math.min(w - 1, cxi + r), ya = Math.max(0, cyi - r), yb = Math.min(h - 1, cyi + r);
        // (The background: the window's edge, its median.)
        const edge = [];
        for (let x = xa; x <= xb; x += 1) { edge.push(lum[ya * w + x], lum[yb * w + x]); }
        for (let y = ya + 1; y < yb; y += 1) { edge.push(lum[y * w + xa], lum[y * w + xb]); }
        const bg = quantile(edge, 0.5);
        if (best - bg < minRise) return out;
        const thr = bg + cut * (best - bg);
        let sw = 0, sx = 0, sy = 0, area = 0;
        for (let y = ya; y <= yb; y += 1) for (let x = xa; x <= xb; x += 1) {
            const v = lum[y * w + x] - thr;
            if (v <= 0) continue;
            sw += v; sx += v * x; sy += v * y; area += 1;
        }
        if (!(sw > 0)) return out;
        out = { x: sx / sw, y: sy / sw, peak: best, bg, area };
        if (Math.round(out.x) === cxi && Math.round(out.y) === cyi) break;
        cxi = Math.round(out.x); cyi = Math.round(out.y);
    }
    return out;
}

/* ---- The output's name ------------------------------------------------------------------------------------------------------------ */

/** Bumped when the solver's maths changes what it gives (CAP-4's first version: 1; 2: the checked resection and its timing). */
const SOLVER_VERSION = 2;

/** A calibration's id: the reader's id, the solver's version and a hash of its settings, so a later solve never takes an earlier one's folder. */
function calibId(readerId, settings, version = SOLVER_VERSION) {
    const canon = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? v.map(canon) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))) : v);
    const h = require('crypto').createHash('sha256').update(JSON.stringify(canon(settings || {}))).digest('hex').slice(0, 8);
    return `c${version}-${String(readerId).replace(/[^A-Za-z0-9._-]/g, '_')}-${h}`;
}

module.exports = {
    ...calib,
    SOLVER_VERSION, calibId, solverCam, SYNC_JOINTS, bestLag, windowOffset, robustLine, windowsOf, clockFit, clockFitEpipolar, clockOfLine,
    clockThen, clockAt, retimed, pcts, dltResect, decomposeP, resectErr, plausibleP, inFront, spreadPick, resectRansac, timeByResection, addCamera,
    driftCheck, handGap, clapsIn, claps, clapOffsets, findDot,
};
