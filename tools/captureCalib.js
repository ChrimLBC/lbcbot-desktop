'use strict';

/**
 * Sync and calibration from the person the cameras see (HANDOFF-vtuber-capture CAP-4, capture-plan.md §2.2, §2.3). Plain Node, our own
 * maths (all decades-old prior art, §2.10; no solver library): the small linear algebra, motion sync, the normalised eight-point first
 * guess with RANSAC, the bundle adjustment (Levenberg-Marquardt, each frame's points eliminated by Schur), resection, the drift check,
 * the clap detector and the wand's dot finder. test/captureCalib.test.js holds the hand-worked cases; tools/capture-calib.js runs it.
 *
 * Conventions are captureScene.js's: a camera's R (row-major), t take world to camera (OpenCV: x right, y down, z forward), pixel centres
 * at whole numbers, radial k1, k2 on the normalised point, one focal length (square pixels), the principal point at the picture's centre.
 * Times are session ms. A camera's offset d is how much later its session time is than the front camera's for the same instant.
 */

/* ---- Small linear algebra ------------------------------------------------------------------------------------------------------------ */

const identity = (n) => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));

/** A symmetric matrix's eigen-decomposition (cyclic Jacobi): { values (largest first), vectors (vectors[i] belongs to values[i], unit) }. */
function symEig(M) {
    const n = M.length, A = M.map((r) => r.slice()), V = identity(n);
    for (let sweep = 0; sweep < 80; sweep += 1) {
        let off = 0, all = 0;
        for (let p = 0; p < n; p += 1) for (let q = 0; q < n; q += 1) { all += A[p][q] * A[p][q]; if (q > p) off += A[p][q] * A[p][q]; }
        if (off <= 1e-28 * all) break;
        for (let p = 0; p < n - 1; p += 1) for (let q = p + 1; q < n; q += 1) {
            const apq = A[p][q];
            if (apq === 0) continue;
            const th = (A[q][q] - A[p][p]) / (2 * apq);
            const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1));
            const c = 1 / Math.sqrt(t * t + 1), s = t * c;
            for (let k = 0; k < n; k += 1) { const a = A[k][p], b = A[k][q]; A[k][p] = c * a - s * b; A[k][q] = s * a + c * b; }
            for (let k = 0; k < n; k += 1) { const a = A[p][k], b = A[q][k]; A[p][k] = c * a - s * b; A[q][k] = s * a + c * b; }
            for (let k = 0; k < n; k += 1) { const a = V[k][p], b = V[k][q]; V[k][p] = c * a - s * b; V[k][q] = s * a + c * b; }
        }
    }
    const order = A.map((_, i) => i).sort((a, b) => A[b][b] - A[a][a]);
    return { values: order.map((i) => A[i][i]), vectors: order.map((i) => V.map((r) => r[i])) };
}

/** The unit vector x minimising |A x| for the rows of A (the least eigenvector of AᵀA). */
function nullVector(rows) {
    const n = rows[0].length, M = Array.from({ length: n }, () => new Array(n).fill(0));
    for (const r of rows) for (let i = 0; i < n; i += 1) { if (r[i] === 0) continue; for (let j = i; j < n; j += 1) M[i][j] += r[i] * r[j]; }
    for (let i = 0; i < n; i += 1) for (let j = 0; j < i; j += 1) M[i][j] = M[j][i];
    const e = symEig(M);
    return e.vectors[n - 1];
}

/** A 3×3 (flat, row-major) as U diag(s) Vᵀ, s largest first; U's and V's columns are lists, each a right-handed basis. */
function svd3(M) {
    const A = [[M[0], M[1], M[2]], [M[3], M[4], M[5]], [M[6], M[7], M[8]]];
    const AtA = [0, 1, 2].map((i) => [0, 1, 2].map((j) => A[0][i] * A[0][j] + A[1][i] * A[1][j] + A[2][i] * A[2][j]));
    const e = symEig(AtA);
    const s = e.values.map((v) => Math.sqrt(Math.max(0, v)));
    const V = e.vectors.map((v) => v.slice());
    const Av = (v) => [A[0][0] * v[0] + A[0][1] * v[1] + A[0][2] * v[2], A[1][0] * v[0] + A[1][1] * v[1] + A[1][2] * v[2], A[2][0] * v[0] + A[2][1] * v[1] + A[2][2] * v[2]];
    const U = [unit(Av(V[0])), null, null];
    let u1 = Av(V[1]);
    u1 = sub(u1, scale(U[0], dot(u1, U[0])));
    U[1] = norm(u1) > 1e-300 ? unit(u1) : unit(cross(U[0], Math.abs(U[0][0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
    U[2] = cross(U[0], U[1]);
    if (dot(cross(V[0], V[1]), V[2]) < 0) V[2] = scale(V[2], -1);
    // (U's third column follows from the first two; with det V = +1 the sign of s[2] carries det M.)
    if (dot(Av(V[2]), U[2]) < 0) s[2] = -s[2];
    return { U, s, V };
}

/** Cholesky in place (n × n, row-major, lower kept): false when not positive definite. */
function cholesky(A, n) {
    for (let j = 0; j < n; j += 1) {
        let s = A[j * n + j];
        for (let k = 0; k < j; k += 1) s -= A[j * n + k] * A[j * n + k];
        if (!(s > 0)) return false;
        const d = Math.sqrt(s);
        A[j * n + j] = d;
        for (let i = j + 1; i < n; i += 1) {
            let t = A[i * n + j];
            for (let k = 0; k < j; k += 1) t -= A[i * n + k] * A[j * n + k];
            A[i * n + j] = t / d;
        }
    }
    return true;
}

/** Solve L Lᵀ x = b (b overwritten with x). */
function cholSolve(L, n, b, off = 0) {
    for (let i = 0; i < n; i += 1) { let s = b[off + i]; for (let k = 0; k < i; k += 1) s -= L[i * n + k] * b[off + k]; b[off + i] = s / L[i * n + i]; }
    for (let i = n - 1; i >= 0; i -= 1) { let s = b[off + i]; for (let k = i + 1; k < n; k += 1) s -= L[k * n + i] * b[off + k]; b[off + i] = s / L[i * n + i]; }
    return b;
}

/* ---- Vectors and rotations ---------------------------------------------------------------------------------------------------------- */

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const n = norm(a); return n > 0 ? scale(a, 1 / n) : [0, 0, 0]; };
const mulRv = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
const mulRtv = (R, v) => [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];
const mul3 = (A, B) => { const C = new Array(9); for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) C[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j]; return C; };
const tr3 = (A) => [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];
const fromCols = (a, b, c) => [a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2]];

/** Rodrigues: the rotation by |w| radians about w. */
function rotExp(w) {
    const th = Math.hypot(w[0], w[1], w[2]);
    if (th < 1e-12) return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
    const k0 = w[0] / th, k1 = w[1] / th, k2 = w[2] / th, c = Math.cos(th), s = Math.sin(th), C = 1 - c;
    return [c + k0 * k0 * C, k0 * k1 * C - k2 * s, k0 * k2 * C + k1 * s,
        k1 * k0 * C + k2 * s, c + k1 * k1 * C, k1 * k2 * C - k0 * s,
        k2 * k0 * C - k1 * s, k2 * k1 * C + k0 * s, c + k2 * k2 * C];
}

/** The angle (degrees) between two rotations. */
function rotAngleDeg(A, B) {
    const M = mul3(A, tr3(B));
    return (Math.acos(Math.max(-1, Math.min(1, (M[0] + M[4] + M[8] - 1) / 2))) * 180) / Math.PI;
}

/** The nearest rotation to a 3×3 (its polar part). */
function orthonormal(M) {
    const { U, V } = svd3(M);
    const R = mul3(fromCols(U[0], U[1], U[2]), tr3(fromCols(V[0], V[1], V[2])));
    return R;
}

/** A camera's centre in its world: -Rᵀ t. */
const centreOf = (cam) => scale(mulRtv(cam.R, cam.t), -1);

/* ---- The camera model ---------------------------------------------------------------------------------------------------------------- */

/**
 * A world point through a solver camera { R, t, f, cx, cy, k1, k2 }: out.u, out.v; with out.J set, the derivatives: Jx (2×3, the point),
 * Jc (2×9: the turn δ (R ← exp(δ) R), t, f, k1, k2). False when behind the camera.
 */
function projJ(cam, X, out) {
    const R = cam.R;
    const q0 = R[0] * X[0] + R[1] * X[1] + R[2] * X[2], q1 = R[3] * X[0] + R[4] * X[1] + R[5] * X[2], q2 = R[6] * X[0] + R[7] * X[1] + R[8] * X[2];
    const p0 = q0 + cam.t[0], p1 = q1 + cam.t[1], p2 = q2 + cam.t[2];
    if (!(p2 > 1e-6)) return false;
    const iz = 1 / p2, x = p0 * iz, y = p1 * iz, r2 = x * x + y * y, k1 = cam.k1 || 0, k2 = cam.k2 || 0, s = 1 + k1 * r2 + k2 * r2 * r2, f = cam.f;
    out.u = f * s * x + cam.cx;
    out.v = f * s * y + cam.cy;
    if (!out.J) return true;
    const g = 2 * (k1 + 2 * k2 * r2);
    const a00 = s + g * x * x, a01 = g * x * y, a11 = s + g * y * y;
    const du0 = f * a00 * iz, du1 = f * a01 * iz, du2 = -f * (a00 * x + a01 * y) * iz;
    const dv0 = f * a01 * iz, dv1 = f * a11 * iz, dv2 = -f * (a01 * x + a11 * y) * iz;
    const Jx = out.Jx, Jc = out.Jc;
    Jx[0] = du0 * R[0] + du1 * R[3] + du2 * R[6]; Jx[1] = du0 * R[1] + du1 * R[4] + du2 * R[7]; Jx[2] = du0 * R[2] + du1 * R[5] + du2 * R[8];
    Jx[3] = dv0 * R[0] + dv1 * R[3] + dv2 * R[6]; Jx[4] = dv0 * R[1] + dv1 * R[4] + dv2 * R[7]; Jx[5] = dv0 * R[2] + dv1 * R[5] + dv2 * R[8];
    // (The turn: d(exp(δ) q)/dδ = -[q]×.)
    Jc[0] = -du1 * q2 + du2 * q1; Jc[1] = du0 * q2 - du2 * q0; Jc[2] = -du0 * q1 + du1 * q0;
    Jc[3] = du0; Jc[4] = du1; Jc[5] = du2; Jc[6] = s * x; Jc[7] = f * x * r2; Jc[8] = f * x * r2 * r2;
    Jc[9] = -dv1 * q2 + dv2 * q1; Jc[10] = dv0 * q2 - dv2 * q0; Jc[11] = -dv0 * q1 + dv1 * q0;
    Jc[12] = dv0; Jc[13] = dv1; Jc[14] = dv2; Jc[15] = s * y; Jc[16] = f * y * r2; Jc[17] = f * y * r2 * r2;
    return true;
}
const newProj = (J = false) => ({ u: 0, v: 0, J, Jx: new Float64Array(6), Jc: new Float64Array(18) });

/** A pixel to the camera's undistorted normalised point (the radial term inverted by fixed point). */
function undistort(cam, u, v) {
    const xd = (u - cam.cx) / cam.f, yd = (v - cam.cy) / cam.f;
    let x = xd, y = yd;
    if (cam.k1 || cam.k2) for (let i = 0; i < 20; i += 1) { const r2 = x * x + y * y, s = 1 + (cam.k1 || 0) * r2 + (cam.k2 || 0) * r2 * r2; x = xd / s; y = yd / s; }
    return [x, y];
}

/** A solver camera from a scene's (captureScene) or a calibration's: { R, t, f, cx, cy, k1, k2, w, h }. */
const solverCam = (c) => ({ R: c.R.slice(), t: c.t.slice(), f: c.f || c.K.fx, cx: c.cx != null ? c.cx : c.K ? c.K.cx : (c.w - 1) / 2, cy: c.cy != null ? c.cy : c.K ? c.K.cy : (c.h - 1) / 2, k1: c.k1 != null ? c.k1 : (c.K && c.K.k1) || 0, k2: c.k2 != null ? c.k2 : (c.K && c.K.k2) || 0, w: c.w, h: c.h, d: c.d || 0 });

/**
 * A point from its views [{ cam, u, v, w? }] (≥ 2): the linear solve on undistorted normalised points, then a few robust Gauss-Newton
 * steps on the pixels (Cauchy at `c` px). null when it fails or lands behind a camera.
 */
function triangulate(views, { refine = 6, c = 6 } = {}) {
    if (views.length < 2) return null;
    const rows = [];
    for (const o of views) {
        const [x, y] = undistort(o.cam, o.u, o.v), R = o.cam.R, t = o.cam.t, w = o.w == null ? 1 : Math.sqrt(o.w);
        rows.push([w * (x * R[6] - R[0]), w * (x * R[7] - R[1]), w * (x * R[8] - R[2]), w * (x * o.cam.t[2] - t[0])]);
        rows.push([w * (y * R[6] - R[3]), w * (y * R[7] - R[4]), w * (y * R[8] - R[5]), w * (y * o.cam.t[2] - t[1])]);
    }
    const h = nullVector(rows);
    if (Math.abs(h[3]) < 1e-12) return null;
    let X = [h[0] / h[3], h[1] / h[3], h[2] / h[3]];
    const P = newProj(true);
    for (let it = 0; it < refine; it += 1) {
        const H = [0, 0, 0, 0, 0, 0, 0, 0, 0], b = [0, 0, 0];
        for (const o of views) {
            if (!projJ(o.cam, X, P)) return null;
            const ru = P.u - o.u, rv = P.v - o.v, wt = (o.w == null ? 1 : o.w) / (1 + (ru * ru + rv * rv) / (c * c));
            const J = P.Jx;
            for (let a = 0; a < 3; a += 1) {
                b[a] -= wt * (J[a] * ru + J[3 + a] * rv);
                for (let e = 0; e < 3; e += 1) H[a * 3 + e] += wt * (J[a] * J[e] + J[3 + a] * J[3 + e]);
            }
        }
        for (let a = 0; a < 3; a += 1) H[a * 4] += 1e-9 + 1e-6 * H[a * 4];
        if (!cholesky(H, 3)) break;
        cholSolve(H, 3, b);
        X = add(X, b);
        if (norm(b) < 1e-9) break;
    }
    for (const o of views) if (!projJ(o.cam, X, P)) return null;
    return X;
}

/* ---- Tracks: a camera's readings, joints over its frames ---------------------------------------------------------------------------- */

/** Joints: pose 0-22 (MediaPipe's; legs and hips left out), then the left hand's 21 (23-43), then the right's (44-64). */
const POSE_J = 23, HAND_BASE = Object.freeze({ l: 23, r: 44 }), JOINTS = 65;
const GROUP_NAMES = Object.freeze(['head', 'shoulder', 'elbow', 'wrist', 'knuckle', 'hand']);
const groupOfJoint = (j) => (j >= POSE_J ? 5 : j <= 10 ? 0 : j <= 12 ? 1 : j <= 14 ? 2 : j <= 16 ? 3 : 4);
/** The bones held constant when the session shows them rigid: shoulders, upper arms, forearms; each palm. */
const BONES = Object.freeze([[11, 12], [11, 13], [12, 14], [13, 15], [14, 16],
    ...['l', 'r'].flatMap((s) => [[0, 5], [0, 9], [0, 13], [0, 17], [5, 9], [9, 13], [13, 17]].map(([a, b]) => [HAND_BASE[s] + a, HAND_BASE[s] + b]))]);

/**
 * A camera's readings (the reader's rows) as a track: at (session ms), each joint's pixel and whether it was read (pose visibility ≥
 * minVis; a hand whole). Hands are sided by the nearer pose wrist (the picture label when neither wrist is read). `dot`: one joint, the
 * row's dot (the wand).
 */
function trackOf(rows, cam, { minVis = 0.7, dot = false, despike = 0.35 } = {}) {
    const list = rows.filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
    const n = list.length, J = dot ? 1 : JOINTS;
    const at = new Float64Array(n), pos = new Float32Array(n * J * 2), ok = new Uint8Array(n * J);
    list.forEach((fr, i) => {
        at[i] = fr.at;
        const W = fr.w || cam.w, H = fr.h || cam.h;
        const put = (j, x, y) => { pos[(i * J + j) * 2] = x * W - 0.5; pos[(i * J + j) * 2 + 1] = y * H - 0.5; ok[i * J + j] = 1; };
        if (dot) { if (fr.dot) put(0, fr.dot[0], fr.dot[1]); return; }
        const img = fr.pose && fr.pose.img;
        if (img) for (let j = 0; j < POSE_J; j += 1) if (img[j] && img[j][3] >= minVis) put(j, img[j][0], img[j][1]);
        const hands = (fr.hands || []).filter((hd) => hd.img && hd.img.length === 21 && !(hd.score < 0.5));
        if (!hands.length) return;
        const wristOf = (j) => (img && img[j] && img[j][3] >= 0.3 ? [img[j][0] * W, img[j][1] * H] : null);
        const wl = wristOf(15), wr = wristOf(16);
        const d = (hd, p) => (p ? Math.hypot(hd.img[0][0] * W - p[0], hd.img[0][1] * H - p[1]) : 1e6);
        let sides;
        if (hands.every((hd) => hd.side)) sides = hands.map((hd) => [hd, hd.side]); // (read from following squares: sided by the body already, captureFollow.js)
        else if (wl || wr) {
            if (hands.length >= 2) { const [a, b] = hands; sides = d(a, wl) + d(b, wr) <= d(a, wr) + d(b, wl) ? [[a, 'l'], [b, 'r']] : [[a, 'r'], [b, 'l']]; }
            else sides = [[hands[0], d(hands[0], wl) <= d(hands[0], wr) ? 'l' : 'r']];
        } else {
            sides = hands.slice(0, 2).map((hd) => [hd, hd.label === 'Right' ? 'r' : 'l']); // (the reader's word is the person's own side on the camera's own, unmirrored picture: 87-90% of frames, 2026-12-24)
            if (sides.length === 2 && sides[0][1] === sides[1][1]) sides = [sides[0]];
        }
        for (const [hd, side] of sides) hd.img.forEach((q, i2) => put(HAND_BASE[side] + i2, q[0], q[1]));
    });
    const gaps = [];
    for (let i = 1; i < n; i += 1) gaps.push(at[i] - at[i - 1]);
    gaps.sort((a, b) => a - b);
    const dt = gaps.length ? gaps[gaps.length >> 1] : 1000 / (cam.fps || 30);
    // (A recorded session's camera may not name its size: the rows do.)
    const w = cam.w || (list[0] && list[0].w), h = cam.h || (list[0] && list[0].h);
    const tr = { k: cam.k, name: cam.name, fps: cam.fps || 1000 / dt, w, h, n, J, at, pos, ok, dt };
    // (The claps read the readings as they came: hands reverse too fast at a clap for the neighbours' median.)
    if (despike > 0 && !dot) { tr.okRaw = Uint8Array.from(ok); tr.spikes = despiked(tr, despike); }
    return tr;
}

/**
 * Drops each reading that sits more than `k` shoulder widths from the median of its neighbours (two frames each side, at least three
 * read): a misread is a jump the next frames don't follow, while for steady motion the neighbours' median is the reading itself.
 * Returns how many were dropped.
 */
function despiked(tr, k) {
    const { n, J, at, pos, ok, dt } = tr, thr = k * shoulderPx(tr), drop = [];
    const us = [], vs = [], med = (a) => { a.sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    for (let j = 0; j < J; j += 1) {
        for (let i = 0; i < n; i += 1) {
            if (!ok[i * J + j]) continue;
            us.length = 0; vs.length = 0;
            for (let o = -2; o <= 2; o += 1) {
                const q = i + o;
                if (!o || q < 0 || q >= n || !ok[q * J + j] || Math.abs(at[q] - at[i]) > 2.6 * dt) continue;
                us.push(pos[(q * J + j) * 2]); vs.push(pos[(q * J + j) * 2 + 1]);
            }
            if (us.length < 3) continue;
            if (Math.hypot(pos[(i * J + j) * 2] - med(us), pos[(i * J + j) * 2 + 1] - med(vs)) > thr) drop.push(i * J + j);
        }
    }
    for (const x of drop) ok[x] = 0;
    return drop.length;
}

/** The track's frame at or before t (binary search), or -1. */
function frameAt(tr, t) {
    const { at, n } = tr;
    if (!(n > 0) || t < at[0]) return -1;
    let lo = 0, hi = n - 1;
    if (t >= at[hi]) return hi;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at[mid] <= t) lo = mid; else hi = mid; }
    return lo;
}

/**
 * Joint j of a track at session time t: cubic Hermite through its frames (tangents from the neighbours, plain slope at a gap), into
 * out { u, v, du, dv (px a ms), dist (ms to the nearer real frame) }. False when the two frames around t aren't both read or are a gap apart.
 */
function sampleAt(tr, j, t, out) {
    const { at, n, J, pos, ok } = tr, gap = 1.6 * tr.dt;
    const k = frameAt(tr, t);
    if (k < 0) return false;
    const OK = (i) => i >= 0 && i < n && ok[i * J + j] === 1;
    const P = (i, c) => pos[(i * J + j) * 2 + c];
    const slope = (a, b, c) => (P(b, c) - P(a, c)) / (at[b] - at[a]);
    const vel = (i, c) => (OK(i - 1) && OK(i + 1) && at[i + 1] - at[i - 1] <= 2 * gap ? slope(i - 1, i + 1, c) : OK(i + 1) && at[i + 1] - at[i] <= gap ? slope(i, i + 1, c) : OK(i - 1) && at[i] - at[i - 1] <= gap ? slope(i - 1, i, c) : 0);
    if (t - at[k] < 1e-6 && OK(k)) { out.u = P(k, 0); out.v = P(k, 1); out.du = vel(k, 0); out.dv = vel(k, 1); out.dist = 0; return true; }
    const k1 = k + 1;
    if (!OK(k) || !OK(k1) || at[k1] - at[k] > gap) return false;
    const h = at[k1] - at[k], s = (t - at[k]) / h;
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    const d00 = 6 * s2 - 6 * s, d10 = 3 * s2 - 4 * s + 1, d01 = -6 * s2 + 6 * s, d11 = 3 * s2 - 2 * s;
    for (let c = 0; c < 2; c += 1) {
        const p0 = P(k, c), p1 = P(k1, c);
        const m0 = OK(k - 1) && at[k] - at[k - 1] <= gap ? slope(k - 1, k1, c) : (p1 - p0) / h;
        const m1 = OK(k1 + 1) && at[k1 + 1] - at[k1] <= gap ? slope(k, k1 + 1, c) : (p1 - p0) / h;
        const val = h00 * p0 + h10 * h * m0 + h01 * p1 + h11 * h * m1, der = (d00 * p0 + d10 * h * m0 + d01 * p1 + d11 * h * m1) / h;
        if (c === 0) { out.u = val; out.du = der; } else { out.v = val; out.dv = der; }
    }
    out.dist = Math.min(t - at[k], at[k1] - t);
    return true;
}
const newSample = () => ({ u: 0, v: 0, du: 0, dv: 0, dist: 0 });

/** A track's median shoulder width in pixels (its scale for motion), or 1 when it has none. */
function shoulderPx(tr) {
    if (tr.J < 13) return 1;
    const v = [];
    for (let i = 0; i < tr.n; i += 1) if (tr.ok[i * tr.J + 11] && tr.ok[i * tr.J + 12]) v.push(Math.hypot(tr.pos[(i * tr.J + 11) * 2] - tr.pos[(i * tr.J + 12) * 2], tr.pos[(i * tr.J + 11) * 2 + 1] - tr.pos[(i * tr.J + 12) * 2 + 1]));
    return v.length ? quantile(v, 0.5) : 1;
}

const quantile = (list, q) => { if (!list.length) return null; const s = Float64Array.from(list).sort(); const x = q * (s.length - 1), i = Math.floor(x); return i + 1 < s.length ? s[i] + (s[i + 1] - s[i]) * (x - i) : s[i]; };

/* ---- Motion sync (§2.2 step 1) ------------------------------------------------------------------------------------------------------- */

/** A joint's scale-free speed (shoulder widths a second) on a uniform grid from T0, step g ms (NaN where unread), box-smoothed. */
function speedGrid(tr, j, T0, len, g, smooth, signal = 'speed') {
    const sc = shoulderPx(tr), raw = new Float64Array(len).fill(NaN);
    const { at, J, pos, ok, n } = tr;
    const t = [], s = [];
    for (let i = 1; i < n; i += 1) {
        if (!ok[i * J + j] || !ok[(i - 1) * J + j] || at[i] - at[i - 1] > 1.6 * tr.dt) continue;
        const du = pos[(i * J + j) * 2] - pos[((i - 1) * J + j) * 2], dv = pos[(i * J + j) * 2 + 1] - pos[((i - 1) * J + j) * 2 + 1];
        t.push((at[i] + at[i - 1]) / 2); s.push(((signal === 'vy' ? dv : Math.hypot(du, dv)) / (at[i] - at[i - 1])) * (1000 / sc));
    }
    let m = 0;
    for (let q = 0; q < len; q += 1) {
        const x = T0 + q * g;
        while (m + 1 < t.length && t[m + 1] <= x) m += 1;
        if (m + 1 >= t.length || t[m] > x || t[m + 1] - t[m] > 2.2 * tr.dt) continue;
        raw[q] = s[m] + ((s[m + 1] - s[m]) * (x - t[m])) / (t[m + 1] - t[m]);
    }
    if (smooth <= 1) return raw;
    const out = new Float64Array(len).fill(NaN), half = smooth >> 1;
    let sum = 0, cnt = 0;
    for (let q = 0; q < len + half; q += 1) {
        if (q < len && Number.isFinite(raw[q])) { sum += raw[q]; cnt += 1; }
        const o = q - 2 * half - 1;
        if (o >= 0 && Number.isFinite(raw[o])) { sum -= raw[o]; cnt -= 1; }
        const c = q - half;
        if (c >= 0 && c < len && Number.isFinite(raw[c]) && cnt > half) out[c] = sum / cnt;
    }
    return out;
}

/** Pearson correlation of a against b shifted by `lag` grid steps (b[q + lag] against a[q]), over the steps both have. */
function corrAt(a, b, lag) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    const from = Math.max(0, -lag), to = Math.min(a.length, b.length - lag);
    for (let q = from; q < to; q += 1) {
        const x = a[q], y = b[q + lag];
        if (x !== x || y !== y) continue;
        n += 1; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
    }
    if (n < 50) return { r: NaN, n };
    const va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
    return { r: va > 0 && vb > 0 ? (sab - (sa * sb) / n) / Math.sqrt(va * vb) : NaN, n };
}

/**
 * Each camera's offset against the reference (ms; + is later), from its joints' scale-free speeds cross-correlated with the reference's
 * (summed over joints, weighted by overlap), the peak refined by a parabola. { offsets, peaks }.
 */
function motionSync(tracks, { ref = 0, maxLagMs = 600, g = 4, smoothMs = 40, signal = 'speed', joints = [0, 13, 14, 15, 16, HAND_BASE.l, HAND_BASE.r] } = {}) {
    const T0 = Math.min(...tracks.map((t) => t.at[0])), T1 = Math.max(...tracks.map((t) => t.at[t.n - 1]));
    const len = Math.floor((T1 - T0) / g) + 1, smooth = Math.max(1, Math.round(smoothMs / g)) | 1;
    const js = tracks[ref].J === 1 ? [0] : joints;
    const grids = tracks.map((tr) => js.map((j) => speedGrid(tr, j, T0, len, g, smooth, signal)));
    const L = Math.round(maxLagMs / g);
    const offsets = [], peaks = [];
    tracks.forEach((tr, c) => {
        if (c === ref) { offsets.push(0); peaks.push(1); return; }
        const score = new Float64Array(2 * L + 1);
        for (let l = -L; l <= L; l += 1) {
            let s = 0, w = 0;
            js.forEach((_, ji) => { const r = corrAt(grids[ref][ji], grids[c][ji], l); if (Number.isFinite(r.r)) { s += r.r * Math.sqrt(r.n); w += Math.sqrt(r.n); } });
            score[l + L] = w ? s / w : -1;
        }
        let best = 0;
        for (let i = 1; i < score.length; i += 1) if (score[i] > score[best]) best = i;
        let frac = 0;
        if (best > 0 && best < score.length - 1) { const a = score[best - 1], b = score[best], e = score[best + 1], den = a - 2 * b + e; if (Number.isFinite(a) && Number.isFinite(e) && den < 0) frac = (0.5 * (a - e)) / den; }
        offsets.push((best - L + frac) * g);
        peaks.push(score[best]);
    });
    return { offsets, peaks };
}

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

/* ---- The first guess (§2.3 step 2): the normalised eight-point method with RANSAC ------------------------------------------------- */

/** Hartley's normalisation of 2D points: the matrix T (flat 3×3) that centres them with mean distance √2. */
function normaliser(pts) {
    let mx = 0, my = 0;
    for (const p of pts) { mx += p[0]; my += p[1]; }
    mx /= pts.length; my /= pts.length;
    let d = 0;
    for (const p of pts) d += Math.hypot(p[0] - mx, p[1] - my);
    const s = Math.SQRT2 / (d / pts.length || 1);
    return [s, 0, -s * mx, 0, s, -s * my, 0, 0, 1];
}

/** F (flat 3×3, x1ᵀ F x0 = 0) from ≥ 8 pairs [u0, v0, u1, v1]: normalised, least squares, rank 2. */
function fundamental(pairs, wts = null) {
    const T0 = normaliser(pairs.map((p) => [p[0], p[1]])), T1 = normaliser(pairs.map((p) => [p[2], p[3]]));
    const rows = pairs.map((p, i) => {
        const x0 = T0[0] * p[0] + T0[2], y0 = T0[4] * p[1] + T0[5], x1 = T1[0] * p[2] + T1[2], y1 = T1[4] * p[3] + T1[5];
        const r = [x1 * x0, x1 * y0, x1, y1 * x0, y1 * y0, y1, x0, y0, 1];
        return wts ? r.map((x) => x * Math.sqrt(wts[i])) : r;
    });
    const f = nullVector(rows);
    const { U, s, V } = svd3(f);
    const F2 = new Array(9).fill(0);
    for (let k = 0; k < 2; k += 1) for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) F2[i * 3 + j] += s[k] * U[k][i] * V[k][j];
    const F = mul3(tr3(T1), mul3(F2, T0));
    const n = Math.hypot(...F);
    return F.map((x) => x / n);
}

/** The Sampson distance (px²) of a pair from F. */
function sampson(F, p) {
    const x0 = [p[0], p[1], 1], x1 = [p[2], p[3], 1];
    const Fx0 = mulRv(F, x0), Ftx1 = mulRtv(F, x1), e = dot(x1, Fx0);
    return (e * e) / (Fx0[0] * Fx0[0] + Fx0[1] * Fx0[1] + Ftx1[0] * Ftx1[0] + Ftx1[1] * Ftx1[1]);
}

/** A seeded random source (captureScene's xorshift). */
function rng(seed = 1) {
    let s = seed >>> 0 || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** F by RANSAC over eight-point samples (Sampson ≤ thr²), refit on the inliers: { F, inliers (indices) }. */
function ransacF(pairs, { iters = 600, thr = 6, seed = 11 } = {}) {
    const R = rng(seed), t2 = thr * thr;
    let bestN = -1, bestIn = null;
    for (let it = 0; it < iters; it += 1) {
        const pick = new Set();
        while (pick.size < 8) pick.add(Math.floor(R() * pairs.length));
        let F;
        try { F = fundamental([...pick].map((i) => pairs[i])); } catch { continue; }
        if (!F.every(Number.isFinite)) continue;
        const inl = [];
        for (let i = 0; i < pairs.length; i += 1) if (sampson(F, pairs[i]) <= t2) inl.push(i);
        if (inl.length > bestN) { bestN = inl.length; bestIn = inl; }
    }
    let F = fundamental(bestIn.map((i) => pairs[i]));
    // (Once more on the refit's own inliers.)
    const inl = [];
    for (let i = 0; i < pairs.length; i += 1) if (sampson(F, pairs[i]) <= t2) inl.push(i);
    if (inl.length >= 8) F = fundamental(inl.map((i) => pairs[i]));
    return { F, inliers: inl.length >= 8 ? inl : bestIn };
}

const Kmat = (f, cx, cy) => [f, 0, cx, 0, f, cy, 0, 0, 1];

/** How far E = K1ᵀ F K0 is from an essential matrix: (σ1 - σ2) / σ1 (0 for the right focal lengths). */
function essentialGap(F, K0, K1) {
    const { s } = svd3(mul3(tr3(K1), mul3(F, K0)));
    return (Math.abs(s[0]) - Math.abs(s[1])) / Math.abs(s[0]);
}

/** Horizontal field (degrees) ↔ focal length (px) for a picture `w` wide. */
const focalOfFov = (w, deg) => w / 2 / Math.tan((deg * Math.PI) / 360);
const fovOfFocal = (w, f) => (2 * Math.atan(w / 2 / f) * 180) / Math.PI;

/**
 * The four poses an essential matrix allows for camera 1 against camera 0 (X1 = R X0 + t, |t| = 1), each with how many of the normalised
 * pairs land in front of both cameras.
 */
function posesFromE(E, normPairs) {
    const { U, V } = svd3(E);
    const Um = fromCols(U[0], U[1], U[2]), Vt = tr3(fromCols(V[0], V[1], V[2]));
    const W = [0, -1, 0, 1, 0, 0, 0, 0, 1];
    const out = [];
    for (const Rw of [mul3(Um, mul3(W, Vt)), mul3(Um, mul3(tr3(W), Vt))]) for (const sg of [1, -1]) {
        const R = Rw, t = scale(U[2], sg);
        const c0 = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], f: 1, cx: 0, cy: 0, k1: 0, k2: 0 }, c1 = { R, t, f: 1, cx: 0, cy: 0, k1: 0, k2: 0 };
        let front = 0;
        const step = Math.max(1, Math.floor(normPairs.length / 300));
        for (let i = 0; i < normPairs.length; i += step) {
            const p = normPairs[i];
            const X = triangulate([{ cam: c0, u: p[0], v: p[1] }, { cam: c1, u: p[2], v: p[3] }], { refine: 0 });
            if (X && X[2] > 0 && dot(R.slice(6, 9), X) + t[2] > 0) front += 1;
        }
        out.push({ R, t, front });
    }
    return out;
}

/**
 * The stated placement's direction from the front camera, in its axes: a camera `yawDeg` round the person (+ toward the person's left,
 * which is the front picture's right), about as far from the person as the front one.
 */
function placementDir(yawDeg) {
    const a = (yawDeg * Math.PI) / 180;
    return [Math.sin(a), 0, 1 - Math.cos(a)];
}

/** Of the poses with nearly the most points in front, the one nearest the stated placement (or simply the most in front). */
function pickPose(poses, yawDeg) {
    const most = Math.max(...poses.map((p) => p.front));
    const ok = poses.filter((p) => p.front >= 0.8 * most);
    if (yawDeg == null || Math.abs(yawDeg) < 5 || ok.length === 1) return ok.sort((a, b) => b.front - a.front)[0];
    const dir = unit(placementDir(yawDeg));
    return ok.map((p) => ({ p, cos: dot(unit(scale(mulRtv(p.R, p.t), -1)), dir) })).sort((a, b) => b.cos - a.cos)[0].p;
}

/** The front's frames paired with camera c's readings at the same instant (front time + d): [u0, v0, uc, vc, front frame, joint]. */
function pairsWith(ref, tr, d, { step = 2, joints = null, from = -Infinity, to = Infinity } = {}) {
    const out = [], S = newSample(), js = joints || Array.from({ length: ref.J }, (_, j) => j);
    for (let i = 0; i < ref.n; i += step) for (const j of js) {
        if (!ref.ok[i * ref.J + j]) continue;
        if (ref.at[i] < from || ref.at[i] >= to) continue;
        if (!sampleAt(tr, j, ref.at[i] + d, S)) continue;
        out.push([ref.pos[(i * ref.J + j) * 2], ref.pos[(i * ref.J + j) * 2 + 1], S.u, S.v, i, j]);
    }
    return out;
}

/**
 * The first guess for every camera against the front one (index 0): RANSAC F per pair, focal lengths (known or swept), the pose from E
 * (front of both cameras, then the stated placement), and the pairs' scales chained by the front camera's depths. Returns solver cameras
 * with the motion offsets, and per camera the pair's numbers.
 */
function firstGuess(tracks, offsets, { focal = [], place = [], sweep = [55, 100], seed = 11 } = {}) {
    const ref = tracks[0], C = tracks.length;
    const pairs = [], Fs = [], info = [];
    for (let c = 1; c < C; c += 1) {
        let P = pairsWith(ref, tracks[c], offsets[c]);
        // (At most 6000 pairs into RANSAC, spread over the session.)
        if (P.length > 6000) { const st = P.length / 6000; P = Array.from({ length: 6000 }, (_, i) => P[Math.floor(i * st)]); }
        if (P.length < 30) throw new Error(`camera ${tracks[c].k}: too few pairs with the front camera (${P.length})`);
        const r = ransacF(P, { seed: seed + c });
        pairs[c] = r.inliers.map((i) => P[i]); Fs[c] = r.F;
        info[c] = { pairs: P.length, inliers: r.inliers.length };
    }
    // Focal lengths: known, else the sweep that makes each E most essential (the front's from all pairs together).
    const f = tracks.map((tr, c) => (focal[c] ? focal[c] : null));
    const grid = [];
    for (let deg = sweep[0]; deg <= sweep[1] + 1e-9; deg += 1) grid.push(deg);
    if (!f[0]) {
        const cost = grid.map((d0) => {
            let s = 0;
            for (let c = 1; c < C; c += 1) {
                const K0 = Kmat(focalOfFov(ref.w, d0), (ref.w - 1) / 2, (ref.h - 1) / 2);
                s += Math.min(...(f[c] ? [f[c]] : grid.map((d1) => focalOfFov(tracks[c].w, d1))).map((fc) => essentialGap(Fs[c], K0, Kmat(fc, (tracks[c].w - 1) / 2, (tracks[c].h - 1) / 2))));
            }
            return s;
        });
        f[0] = focalOfFov(ref.w, grid[cost.indexOf(Math.min(...cost))]);
    }
    const K0 = Kmat(f[0], (ref.w - 1) / 2, (ref.h - 1) / 2);
    for (let c = 1; c < C; c += 1) {
        if (f[c]) continue;
        const cost = grid.map((d1) => essentialGap(Fs[c], K0, Kmat(focalOfFov(tracks[c].w, d1), (tracks[c].w - 1) / 2, (tracks[c].h - 1) / 2)));
        f[c] = focalOfFov(tracks[c].w, grid[cost.indexOf(Math.min(...cost))]);
    }
    const cams = tracks.map((tr, c) => ({ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], f: f[c], cx: (tr.w - 1) / 2, cy: (tr.h - 1) / 2, k1: 0, k2: 0, w: tr.w, h: tr.h, d: offsets[c] }));
    const depth = []; // per camera: Map(front frame·J + joint → depth in the front camera, at that pair's |t| = 1)
    for (let c = 1; c < C; c += 1) {
        const Kc = Kmat(f[c], cams[c].cx, cams[c].cy);
        const E = mul3(tr3(Kc), mul3(Fs[c], K0));
        const norm0 = (u, v) => [(u - cams[0].cx) / f[0], (v - cams[0].cy) / f[0]], normC = (u, v) => [(u - cams[c].cx) / f[c], (v - cams[c].cy) / f[c]];
        const np = pairs[c].map((p) => [...norm0(p[0], p[1]), ...normC(p[2], p[3])]);
        const poses = posesFromE(E, np);
        const pose = pickPose(poses, place[c]);
        cams[c].R = orthonormal(pose.R); cams[c].t = pose.t.slice();
        info[c].front = pose.front; info[c].fovDeg = fovOfFocal(tracks[c].w, f[c]);
        const m = new Map();
        const c0 = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], f: 1, cx: 0, cy: 0 }, c1 = { R: cams[c].R, t: cams[c].t, f: 1, cx: 0, cy: 0 };
        np.forEach((p, i) => { const X = triangulate([{ cam: c0, u: p[0], v: p[1] }, { cam: c1, u: p[2], v: p[3] }], { refine: 0 }); if (X && X[2] > 0) m.set(pairs[c][i][4] * ref.J + pairs[c][i][5], X[2]); });
        depth[c] = m;
    }
    // Scale: the first pair is the unit; each other pair's depths in the front camera matched to it.
    for (let c = 2; c < C; c += 1) {
        const ratios = [];
        for (const [key, z] of depth[c]) { const z1 = depth[1].get(key); if (z1) ratios.push(z1 / z); }
        const s = ratios.length >= 10 ? quantile(ratios, 0.5) : 1;
        cams[c].t = scale(cams[c].t, s);
        info[c].scale = s; info[c].scalePairs = ratios.length;
    }
    return { cams, info, f0Deg: fovOfFocal(ref.w, f[0]) };
}

/**
 * A camera's offset found by its epipolar geometry against the front camera (cams[0] at the origin): each candidate offset within ±span of
 * cams[c].d pairs the readings, and the one whose pairs sit nearest their epipolar lines (a mean of squared pixel distances, each capped at
 * tau) wins, refined by a parabola. Slow motion leaves speed curves too smooth to time, but any motion across the epipolar lines shows an
 * offset's error at once. { d, cost, n }.
 */
function epipolarSync(tracks, cams, c, { span = 200, g = 4, step = 3, tau = 8, joints = null, maxPairs = 4000, from = -Infinity, to = Infinity } = {}) {
    const ref = tracks[0], c0 = cams[0], cc = cams[c];
    const Ki0 = [1 / c0.f, 0, -c0.cx / c0.f, 0, 1 / c0.f, -c0.cy / c0.f, 0, 0, 1], Kic = [1 / cc.f, 0, -cc.cx / cc.f, 0, 1 / cc.f, -cc.cy / cc.f, 0, 0, 1];
    const t = cc.t, tx = [0, -t[2], t[1], t[2], 0, -t[0], -t[1], t[0], 0];
    const F0 = mul3(tr3(Kic), mul3(mul3(tx, cc.R), Ki0));
    const tau2 = tau * tau, costs = [];
    // (Each candidate's F is fitted to its own pairs (a robust reweighted eight-point from the guess's F), so the guess's own offset
    // has no pull: the offset whose pairs fit any one geometry best wins.)
    for (let k = -Math.round(span / g); k <= Math.round(span / g); k += 1) {
        const d = cc.d + k * g;
        let P = pairsWith(ref, tracks[c], d, { step, joints, from, to });
        if (P.length > maxPairs) { const st = P.length / maxPairs; P = Array.from({ length: maxPairs }, (_, i) => P[Math.floor(i * st)]); }
        if (P.length < 30) { costs.push({ d, cost: Infinity, n: P.length }); continue; }
        let F = F0, e2 = P.map((p) => sampson(F, p));
        for (let it = 0; it < 4; it += 1) { F = fundamental(P, e2.map((x) => 1 / (1 + x / tau2))); e2 = P.map((p) => sampson(F, p)); }
        let s = 0;
        for (const x of e2) s += Math.min(x, tau2);
        costs.push({ d, cost: s / P.length, n: P.length });
    }
    let b = 0;
    for (let i = 1; i < costs.length; i += 1) if (costs[i].cost < costs[b].cost) b = i;
    let d = costs[b].d;
    if (b > 0 && b < costs.length - 1) { const a = costs[b - 1].cost, m = costs[b].cost, e = costs[b + 1].cost, den = a - 2 * m + e; if (Number.isFinite(a) && Number.isFinite(e) && Number.isFinite(m) && den > 0) d += (0.5 * (a - e) / den) * g; }
    return { d, cost: costs[b].cost, n: costs[b].n, edge: b === 0 || b === costs.length - 1 };
}

/* ---- The bundle adjustment (§2.3 step 3) --------------------------------------------------------------------------------------------- */

/**
 * Levenberg-Marquardt over every camera's turn, place, focal length, k1, k2 and offset, each frame's 3D points and the bones' lengths,
 * with a Cauchy loss on every reading. Each frame's points (joined by its held bones) are one block, eliminated by Schur, so the reduced
 * system is the cameras' and bones' alone.
 *
 * tracks[c] are the readings; cams[c] = { R, t, f, cx, cy, k1, k2, d, fix: { pose, lens, k2, d } }; frames = [{ a (front session ms), X:
 * Float64Array(J·3), has: Uint8Array(J) }]. Options: sigma[c][group] (px), bones [[a, b]] with boneLen and boneSigma, cauchy (in σ),
 * kappa (an interpolated reading's extra spread, × its speed × ms from a real frame), gauge { c, s } (|t_c| held near s: the free scale),
 * fixPoints, iters. Changes cams, frames' X and boneLen in place; returns { cost, iters, obs, history }.
 */
function bundle(tracks, cams, frames, opt = {}) {
    const C = cams.length, J = tracks[0].J;
    const cauchy = opt.cauchy || 3, kappa = opt.kappa == null ? 0.05 : opt.kappa, sigma = opt.sigma || cams.map(() => GROUP_NAMES.map(() => 4));
    const bones = opt.bones || [], boneLen = opt.boneLen || new Float64Array(bones.length), boneSigma = opt.boneSigma || bones.map(() => 0.01);
    const fixPoints = !!opt.fixPoints;
    // The free globals: each camera's [δ0 δ1 δ2 t0 t1 t2 f k1 k2 d], then the bones.
    let G = 0;
    const gi = cams.map((cam) => {
        const fx = cam.fix || {}, a = new Int32Array(10).fill(-1);
        for (let p = 0; p < 10; p += 1) {
            const fixed = (p < 6 && fx.pose) || (p >= 6 && p <= 8 && fx.lens) || (p === 8 && fx.k2) || (p === 7 && fx.k1) || (p === 9 && fx.d);
            if (!fixed) { a[p] = G; G += 1; }
        }
        return a;
    });
    const bi = bones.map(() => { G += 1; return G - 1; });
    // Observations: (frame, joint, camera) read at the start (front time + the camera's offset); fixed for the run.
    const S = newSample();
    const blocks = [];
    frames.forEach((fr, i) => {
        const pts = [];
        for (let j = 0; j < J; j += 1) {
            if (!fr.has[j]) continue;
            const obs = [], kept = [];
            for (let c = 0; c < C; c += 1) if (sampleAt(tracks[c], j, fr.a + cams[c].d, S)) { obs.push(c); kept.push([S.u, S.v, S.du, S.dv, S.dist, cams[c].d]); }
            if (obs.length >= (fixPoints ? 1 : 2)) pts.push({ j, obs, kept });
            else if (!fixPoints) fr.has[j] = 0;
        }
        // Blocks: points joined by held bones (union-find over this frame's bones).
        const at = new Map(pts.map((p, q) => [p.j, q])), parent = pts.map((_, q) => q);
        const find = (q) => (parent[q] === q ? q : (parent[q] = find(parent[q])));
        const fb = [];
        bones.forEach(([a, b], k) => { if (at.has(a) && at.has(b)) { fb.push(k); parent[find(at.get(a))] = find(at.get(b)); } });
        const groups = new Map();
        pts.forEach((p, q) => { const r = find(q); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(q); });
        for (const qs of groups.values()) {
            const bp = qs.map((q) => pts[q]), local = new Map(bp.map((p, q) => [p.j, q]));
            const bb = fb.filter((k) => local.has(bones[k][0])).map((k) => ({ k, a: local.get(bones[k][0]), b: local.get(bones[k][1]) }));
            // The globals this block touches, and each camera's params' places among them.
            const cols = [];
            const camCols = new Map();
            for (const p of bp) for (const c of p.obs) if (!camCols.has(c)) camCols.set(c, null);
            for (const c of camCols.keys()) { const pos = new Int32Array(10).fill(-1); for (let q = 0; q < 10; q += 1) if (gi[c][q] >= 0) { pos[q] = cols.length; cols.push(gi[c][q]); } camCols.set(c, pos); }
            for (const b of bb) { b.col = cols.length; cols.push(bi[b.k]); }
            blocks.push({ fr, pts: bp, bones: bb, cols, camCols });
        }
    });
    const nObs = blocks.reduce((a, b) => a + b.pts.reduce((x, p) => x + p.obs.length, 0), 0);
    const P = newProj(true), Pn = newProj(false);
    const gauge = opt.gauge || null;
    const priorK = opt.priorK || 0.3;
    const C2 = cauchy * cauchy;

    // One pass: the robust cost, and with `H` the normal equations (blocks' own parts kept on each block).
    function pass(H) {
        let cost = 0;
        const Hg = H ? new Float64Array(G * G) : null, bg = H ? new Float64Array(G) : null;
        for (const B of blocks) {
            const m = 3 * B.pts.length, nc = B.cols.length;
            if (H) { B.H = new Float64Array(m * m); B.b = new Float64Array(m); B.Hc = new Float64Array(m * nc); }
            B.pts.forEach((p, q) => {
                const X = [B.fr.X[p.j * 3], B.fr.X[p.j * 3 + 1], B.fr.X[p.j * 3 + 2]], g = groupOfJoint(p.j);
                for (let oi = 0; oi < p.obs.length; oi += 1) {
                    const c = p.obs[oi], cam = cams[c], pr = H ? P : Pn;
                    // (A reading the offset has moved off its frames (a gap, a miss next door) goes on from where it was read at the
                    // start, along its speed then: the cost stays smooth in the offset. With every frame on one grid, a whole camera's
                    // readings can cross a frame at once, and a penalty there would stop every step.)
                    if (!sampleAt(tracks[c], p.j, B.fr.a + cam.d, S)) { const k = p.kept[oi]; S.u = k[0] + k[2] * (cam.d - k[5]); S.v = k[1] + k[3] * (cam.d - k[5]); S.du = k[2]; S.dv = k[3]; S.dist = k[4]; }
                    if (!projJ(cam, X, pr)) { cost += C2 * Math.log(1 + 100); continue; }
                    const ru = pr.u - S.u, rv = pr.v - S.v;
                    const sp = Math.hypot(S.du, S.dv) * S.dist * kappa, sg2 = sigma[c][g] * sigma[c][g] + sp * sp;
                    const e2 = (ru * ru + rv * rv) / sg2;
                    cost += C2 * Math.log(1 + e2 / C2);
                    if (!H) continue;
                    const w = 1 / (1 + e2 / C2) / sg2;
                    const Jx = pr.Jx, Jc = pr.Jc, pos = B.camCols.get(c);
                    // Jc rows with the offset: d(reading)/dd = (du, dv), so the residual's is minus that.
                    const jc = (row, prm) => (prm < 9 ? Jc[row * 9 + prm] : row === 0 ? -S.du : -S.dv);
                    if (!fixPoints) {
                        const o = 3 * q;
                        for (let a = 0; a < 3; a += 1) {
                            B.b[o + a] -= w * (Jx[a] * ru + Jx[3 + a] * rv);
                            for (let e = 0; e < 3; e += 1) B.H[(o + a) * m + o + e] += w * (Jx[a] * Jx[e] + Jx[3 + a] * Jx[3 + e]);
                            for (let prm = 0; prm < 10; prm += 1) if (pos[prm] >= 0) B.Hc[(o + a) * nc + pos[prm]] += w * (Jx[a] * jc(0, prm) + Jx[3 + a] * jc(1, prm));
                        }
                    }
                    const gc = gi[c];
                    for (let p1 = 0; p1 < 10; p1 += 1) {
                        if (gc[p1] < 0) continue;
                        const a0 = jc(0, p1), a1 = jc(1, p1);
                        bg[gc[p1]] -= w * (a0 * ru + a1 * rv);
                        for (let p2 = 0; p2 < 10; p2 += 1) if (gc[p2] >= 0) Hg[gc[p1] * G + gc[p2]] += w * (a0 * jc(0, p2) + a1 * jc(1, p2));
                    }
                }
            });
            for (const bn of B.bones) {
                const ja = B.pts[bn.a].j, jb = B.pts[bn.b].j, X = B.fr.X;
                const dv = [X[ja * 3] - X[jb * 3], X[ja * 3 + 1] - X[jb * 3 + 1], X[ja * 3 + 2] - X[jb * 3 + 2]], len = norm(dv), sb = boneSigma[bn.k];
                const r = (len - boneLen[bn.k]) / sb;
                cost += C2 * Math.log(1 + (r * r) / C2);
                if (!H) continue;
                const w = 1 / (1 + (r * r) / C2), n = scale(dv, 1 / (len * sb)), jl = -1 / sb, gb = bi[bn.k];
                if (!fixPoints) {
                    const oa = 3 * bn.a, ob = 3 * bn.b;
                    for (let a = 0; a < 3; a += 1) {
                        B.b[oa + a] -= w * n[a] * r; B.b[ob + a] += w * n[a] * r;
                        for (let e = 0; e < 3; e += 1) {
                            const v = w * n[a] * n[e];
                            B.H[(oa + a) * m + oa + e] += v; B.H[(ob + a) * m + ob + e] += v; B.H[(oa + a) * m + ob + e] -= v; B.H[(ob + a) * m + oa + e] -= v;
                        }
                        B.Hc[(oa + a) * nc + bn.col] += w * n[a] * jl; B.Hc[(ob + a) * nc + bn.col] -= w * n[a] * jl;
                    }
                }
                bg[gb] -= w * jl * r; Hg[gb * G + gb] += w * jl * jl;
            }
        }
        // Priors: the lens terms near 0 (σ priorK); the free scale held by one camera's distance.
        cams.forEach((cam, c) => {
            for (const [p, v] of [[7, cam.k1], [8, cam.k2]]) {
                const g = gi[c][p];
                cost += (v / priorK) ** 2;
                if (H && g >= 0) { Hg[g * G + g] += 1 / priorK ** 2; bg[g] -= v / priorK ** 2; }
            }
        });
        if (gauge) {
            const t = cams[gauge.c].t, n = norm(t), r = (n - gauge.s) * 1e3;
            cost += r * r;
            if (H) { const Jt = scale(t, 1e3 / n); for (let a = 0; a < 3; a += 1) { const g = gi[gauge.c][3 + a]; if (g < 0) continue; bg[g] -= Jt[a] * r; for (let e = 0; e < 3; e += 1) { const g2 = gi[gauge.c][3 + e]; if (g2 >= 0) Hg[g * G + g2] += Jt[a] * Jt[e]; } } }
        }
        return { cost, Hg, bg };
    }

    // A step at damping λ: Schur over the blocks, then the globals, then each block's points. null when a system isn't positive.
    function step(sys, lambda) {
        const Sg = Float64Array.from(sys.Hg), rg = Float64Array.from(sys.bg);
        for (let g = 0; g < G; g += 1) Sg[g * G + g] = Sg[g * G + g] * (1 + lambda) + 1e-9;
        if (!fixPoints) for (const B of blocks) {
            const m = 3 * B.pts.length, nc = B.cols.length;
            const L = Float64Array.from(B.H);
            for (let a = 0; a < m; a += 1) L[a * m + a] = L[a * m + a] * (1 + lambda) + 1e-9;
            if (!cholesky(L, m)) return null;
            const Y = new Float64Array(m * nc), col = new Float64Array(m);
            for (let k = 0; k < nc; k += 1) { for (let a = 0; a < m; a += 1) col[a] = B.Hc[a * nc + k]; cholSolve(L, m, col); for (let a = 0; a < m; a += 1) Y[a * nc + k] = col[a]; }
            const z = Float64Array.from(B.b); cholSolve(L, m, z);
            for (let k1 = 0; k1 < nc; k1 += 1) {
                const g1 = B.cols[k1];
                let sr = 0;
                for (let a = 0; a < m; a += 1) sr += B.Hc[a * nc + k1] * z[a];
                rg[g1] -= sr;
                for (let k2 = 0; k2 < nc; k2 += 1) { let s = 0; for (let a = 0; a < m; a += 1) s += B.Hc[a * nc + k1] * Y[a * nc + k2]; Sg[g1 * G + B.cols[k2]] -= s; }
            }
            B.Y = Y; B.z = z;
        }
        if (G && !cholesky(Sg, G)) return null;
        const dg = G ? cholSolve(Sg, G, rg) : rg;
        const dx = fixPoints ? null : blocks.map((B) => {
            const m = 3 * B.pts.length, nc = B.cols.length, d = Float64Array.from(B.z);
            for (let a = 0; a < m; a += 1) { let s = 0; for (let k = 0; k < nc; k += 1) s += B.Y[a * nc + k] * dg[B.cols[k]]; d[a] -= s; }
            return d;
        });
        return { dg, dx };
    }

    const save = () => ({ cams: cams.map((c) => ({ R: c.R.slice(), t: c.t.slice(), f: c.f, k1: c.k1, k2: c.k2, d: c.d })), X: frames.map((f) => Float64Array.from(f.X)), L: Float64Array.from(boneLen) });
    const restore = (s) => { s.cams.forEach((v, c) => Object.assign(cams[c], { R: v.R, t: v.t, f: v.f, k1: v.k1, k2: v.k2, d: v.d })); frames.forEach((f, i) => f.X.set(s.X[i])); boneLen.set(s.L); };
    const apply = (d) => {
        cams.forEach((cam, c) => {
            const g = gi[c], v = (p) => (g[p] >= 0 ? d.dg[g[p]] : 0);
            if (g[0] >= 0 || g[1] >= 0 || g[2] >= 0) cam.R = orthonormal(mul3(rotExp([v(0), v(1), v(2)]), cam.R));
            cam.t = [cam.t[0] + v(3), cam.t[1] + v(4), cam.t[2] + v(5)];
            cam.f += v(6); cam.k1 += v(7); cam.k2 += v(8); cam.d += v(9);
        });
        bi.forEach((g, k) => { boneLen[k] += d.dg[g]; });
        if (d.dx) blocks.forEach((B, q) => B.pts.forEach((p, r) => { for (let a = 0; a < 3; a += 1) B.fr.X[p.j * 3 + a] += d.dx[q][3 * r + a]; }));
    };

    let lambda = opt.lambda || 1e-3, iters = 0;
    let sys = pass(true);
    const history = [sys.cost];
    const maxIt = opt.iters || 40;
    for (; iters < maxIt; iters += 1) {
        let accepted = false;
        for (let tries = 0; tries < 12; tries += 1) {
            const d = step(sys, lambda);
            if (!d) { if (opt.debug) opt.debug({ iters, lambda, null: true }); lambda *= 10; continue; }
            const was = save();
            apply(d);
            const c = pass(false).cost;
            if (opt.debug) opt.debug({ iters, lambda, was: sys.cost, now: c });
            if (c < sys.cost) { lambda = Math.max(1e-9, lambda / 3); accepted = true; const rel = (sys.cost - c) / sys.cost; sys = pass(true); history.push(sys.cost); if (rel < 1e-7) iters = maxIt; break; }
            restore(was);
            lambda *= 4;
        }
        if (!accepted) break;
    }
    return { cost: sys.cost, iters, obs: nObs, G, blocks: blocks.length, history };
}

/* ---- Residuals, leave-one-camera-out, the bones' spread --------------------------------------------------------------------------- */

/**
 * Every reading's pixel error against its point triangulated from all the cameras (reprojection), and against its point triangulated from
 * the other cameras alone (leave-one-camera-out), at front frames every `step`. Returns per camera and group lists of errors and the mean
 * residual vectors, and the points.
 */
function residuals(tracks, cams, { step = 3, from = -Infinity, to = Infinity, joints = null, loo = true } = {}) {
    const ref = tracks[0], J = ref.J, S = newSample(), P = newProj(false);
    const out = { reproj: cams.map(() => GROUP_NAMES.map(() => [])), loo: cams.map(() => GROUP_NAMES.map(() => [])), vec: cams.map(() => []), points: [] };
    const js = joints || Array.from({ length: J }, (_, j) => j);
    for (let i = 0; i < ref.n; i += step) {
        const a = ref.at[i];
        if (a < from || a >= to) continue;
        for (const j of js) {
            const views = [];
            cams.forEach((cam, c) => { if (sampleAt(tracks[c], j, a + cam.d, S)) views.push({ cam, c, u: S.u, v: S.v }); });
            if (views.length < 2) continue;
            const X = triangulate(views);
            if (!X) continue;
            out.points.push({ a, j, X, n: views.length });
            const g = J === 1 ? 0 : groupOfJoint(j);
            for (const o of views) {
                if (projJ(o.cam, X, P)) out.reproj[o.c][g].push(Math.hypot(P.u - o.u, P.v - o.v));
                if (!loo || views.length < 3) continue;
                const Y = triangulate(views.filter((x) => x !== o));
                if (Y && projJ(o.cam, Y, P)) { out.loo[o.c][g].push(Math.hypot(P.u - o.u, P.v - o.v)); out.vec[o.c].push([a, P.u - o.u, P.v - o.v]); }
            }
        }
    }
    return out;
}

/** p50 and p95 of a list of lists. */
function pcts(lists) {
    const all = [].concat(...lists);
    return { n: all.length, p50: quantile(all, 0.5), p95: quantile(all, 0.95) };
}

/** Each bone's length in the frames' points: its median and robust spread (1.4826 × the median absolute deviation). */
function boneStats(frames, bones) {
    return bones.map(([a, b]) => {
        const v = [];
        for (const f of frames) if (f.has[a] && f.has[b]) v.push(Math.hypot(f.X[a * 3] - f.X[b * 3], f.X[a * 3 + 1] - f.X[b * 3 + 1], f.X[a * 3 + 2] - f.X[b * 3 + 2]));
        if (v.length < 20) return { n: v.length, med: null, spread: null };
        const med = quantile(v, 0.5);
        return { n: v.length, med, spread: 1.4826 * quantile(v.map((x) => Math.abs(x - med)), 0.5) };
    });
}

/* ---- Frames for the solve, picked for spread ----------------------------------------------------------------------------------------- */

/**
 * About n front frames where at least min(3, cameras) cameras read enough, spread by farthest-point over the front picture's arms and
 * hands, their speeds and the time. Returns front frame indices.
 */
function pickFrames(tracks, cams, n = 300, { minJoints = 6, from = -Infinity, to = Infinity } = {}) {
    const ref = tracks[0], J = ref.J, S = newSample(), need = Math.min(3, cams.length);
    const keys = J === 1 ? [0] : [13, 14, 15, 16, HAND_BASE.l, HAND_BASE.r];
    const cand = [], feats = [];
    const T0 = ref.at[0], T = ref.at[ref.n - 1] - T0 || 1;
    for (let i = 0; i < ref.n; i += 1) {
        const a = ref.at[i];
        if (a < from || a >= to) continue;
        let camsOk = 0;
        for (let c = 0; c < cams.length; c += 1) {
            let m = 0;
            for (let j = 0; j < J && m < minJoints; j += 1) if (sampleAt(tracks[c], j, a + cams[c].d, S)) m += 1;
            if (m >= Math.min(minJoints, J)) camsOk += 1;
        }
        if (camsOk < need) continue;
        const f = [];
        for (const j of keys) {
            if (sampleAt(ref, j, a, S)) f.push(S.u / ref.w, S.v / ref.h, Math.min(1, Math.hypot(S.du, S.dv) * 1000 / ref.w) * 0.5);
            else f.push(-0.5, -0.5, 0);
        }
        f.push(((a - T0) / T) * 0.5);
        cand.push(i); feats.push(f);
    }
    if (cand.length <= n) return cand;
    const dist = new Float64Array(cand.length).fill(Infinity), picked = [];
    let cur = Math.floor(cand.length / 2);
    for (let k = 0; k < n; k += 1) {
        picked.push(cand[cur]);
        let best = -1, bi = -1;
        const fc = feats[cur];
        for (let q = 0; q < cand.length; q += 1) {
            let d = 0;
            for (let e = 0; e < fc.length; e += 1) d += (feats[q][e] - fc[e]) ** 2;
            if (d < dist[q]) dist[q] = d;
            if (dist[q] > best) { best = dist[q]; bi = q; }
        }
        cur = bi;
    }
    return picked.sort((a, b) => a - b);
}

/** BA frames at the picked front frames: each joint triangulated from the cameras that read it (≥ 2). */
function framesFor(tracks, cams, picks) {
    const ref = tracks[0], J = ref.J, S = newSample();
    return picks.map((i) => {
        const a = ref.at[i], X = new Float64Array(J * 3), has = new Uint8Array(J);
        for (let j = 0; j < J; j += 1) {
            const views = [];
            cams.forEach((cam, c) => { if (sampleAt(tracks[c], j, a + cam.d, S)) views.push({ cam, u: S.u, v: S.v }); });
            const P = views.length >= 2 ? triangulate(views) : null;
            if (P) { X.set(P, j * 3); has[j] = 1; }
        }
        return { i, a, X, has };
    });
}

/* ---- The whole solve -------------------------------------------------------------------------------------------------------------- */

/** Per camera and group, the robust spread of the BA's residuals (px): the median 2D error ÷ 1.1774 (a 2D Gaussian's median radius). */
function sigmaFrom(res, floor = 0.5) {
    return res.reproj.map((byG) => byG.map((list) => (list.length >= 30 ? Math.max(floor, quantile(list, 0.5) / 1.1774) : 4)));
}

/**
 * The calibration from the readings alone: motion sync, the first guess, then three rounds of the bundle adjustment (no bones and even
 * weights; the spreads measured and the bones that the session shows rigid held; once more with the spreads refreshed). The front
 * camera (tracks[0]) is the origin; the result is in the first pair's units (scale is set after, §2.3 step 4).
 * opts: focal (px per camera, null to sweep), place (stated yaw per camera), frames (300), offsets (skip motion sync), bones (true),
 * rigid (a bone is held when its spread is under this share of its length), fixLens (per camera: a stored lens { f, k1, k2 }).
 */
function calibrate(tracks, opts = {}) {
    const t0 = Date.now();
    const sync = opts.offsets ? { offsets: opts.offsets, peaks: null } : motionSync(tracks, opts.sync || {});
    let guess = firstGuess(tracks, sync.offsets, { focal: opts.focal || [], place: opts.place || [], sweep: opts.sweep || [55, 100] });
    // The offsets again from the first guess's epipolar geometry (twice: each pass's geometry is the better for the last's offsets).
    const epi = [];
    if (!opts.offsets && opts.epipolar !== false) {
        for (let pass = 0; pass < 2; pass += 1) {
            const offs = guess.cams.map((cam, c) => (c === 0 ? 0 : epipolarSync(tracks, guess.cams, c, { span: pass ? 60 : 250 })));
            epi.push(offs.map((o) => (o ? Math.round(o.d * 100) / 100 : 0)));
            guess = firstGuess(tracks, offs.map((o) => (o ? o.d : 0)), { focal: opts.focal || [], place: opts.place || [], sweep: opts.sweep || [55, 100] });
        }
        sync.epipolar = epi;
    }
    const cams = guess.cams;
    (opts.fixLens || []).forEach((l, c) => { if (l) Object.assign(cams[c], { f: l.f, k1: l.k1, k2: l.k2 }); });
    cams.forEach((cam, c) => { cam.fix = { pose: c === 0, d: c === 0, lens: !!(opts.fixLens && opts.fixLens[c]) }; });
    const picks = pickFrames(tracks, cams, opts.frames || 300, { from: opts.from, to: opts.to });
    const frames = framesFor(tracks, cams, picks);
    const gauge = cams.length > 1 ? { c: 1, s: norm(cams[1].t) } : null;
    const rounds = [];
    // Round 1: no bones, every reading at 4 px.
    rounds.push(bundle(tracks, cams, frames, { gauge, iters: opts.iters1 || 40 }));
    let res = residuals(tracks, cams, { step: Math.max(1, Math.floor(tracks[0].n / 600)), loo: false });
    let sigma = sigmaFrom(res);
    // The bones: held where this session shows them rigid.
    const tracksJ = tracks[0].J;
    const cand = tracksJ === JOINTS && opts.bones !== false ? BONES : [];
    const bs = boneStats(frames, cand);
    const held = [], boneLen = [], boneSigma = [];
    const scaleNow = norm(cams[1].t);
    bs.forEach((b, k) => {
        if (b.med && b.spread / b.med < (opts.rigid || 0.06)) { held.push(cand[k]); boneLen.push(b.med); boneSigma.push(Math.max(b.spread, 0.004 * scaleNow)); }
    });
    const boneArr = Float64Array.from(boneLen);
    rounds.push(bundle(tracks, cams, frames, { gauge, sigma, bones: held, boneLen: boneArr, boneSigma, iters: opts.iters2 || 40, debug: opts.debugAll }));
    res = residuals(tracks, cams, { step: Math.max(1, Math.floor(tracks[0].n / 600)), loo: false });
    sigma = sigmaFrom(res);
    rounds.push(bundle(tracks, cams, frames, { gauge, sigma, bones: held, boneLen: boneArr, boneSigma, iters: opts.iters3 || 40 }));
    return {
        cams, frames, sigma, sync, guess: guess.info, f0Deg: guess.f0Deg,
        bones: held.map((b, k) => ({ a: b[0], b: b[1], len: boneArr[k], sigma: boneSigma[k] })), boneStats: bs.map((b, k) => ({ bone: cand[k], ...b })),
        rounds: rounds.map((r) => ({ cost: r.cost, iters: r.iters, obs: r.obs, G: r.G, blocks: r.blocks })), ms: Date.now() - t0,
    };
}

/**
 * A solve again over part of the session (a drift split's side), from a solve's cameras, spreads and bones: frames picked in [from, to),
 * the bundle adjustment with the bones held at their lengths so far. The scale is held by `gaugeCam`'s distance (a camera that didn't move).
 */
function refine(tracks, base, { from = -Infinity, to = Infinity, frames = 300, iters = 40, gaugeCam = 1 } = {}) {
    const cams = base.cams.map((c) => ({ ...c, R: c.R.slice(), t: c.t.slice(), fix: { ...(c.fix || {}) } }));
    const picks = pickFrames(tracks, cams, frames, { from, to });
    const fr = framesFor(tracks, cams, picks);
    const bones = base.bones.map((b) => [b.a, b.b]), boneLen = Float64Array.from(base.bones.map((b) => b.len)), boneSigma = base.bones.map((b) => b.sigma);
    const r = bundle(tracks, cams, fr, { gauge: { c: gaugeCam, s: norm(cams[gaugeCam].t) }, sigma: base.sigma, bones, boneLen, boneSigma, iters });
    return { cams, frames: fr, sigma: base.sigma, bones: bones.map((b, k) => ({ a: b[0], b: b[1], len: boneLen[k], sigma: boneSigma[k] })), rounds: [{ cost: r.cost, iters: r.iters, obs: r.obs }], picks: picks.length };
}

/* ---- Scale (§2.3 step 4) ---------------------------------------------------------------------------------------------------------- */

/**
 * The factor that puts the solve in metres: his shoulder width (given, or the median of Pose's world points) over the solve's (its held
 * shoulder bone, or the median over the points triangulated at `step`).
 */
function scaleFactor(tracks, cams, { shoulderM, worldShoulders, bones = [], step = 3 } = {}) {
    const target = shoulderM || (worldShoulders && worldShoulders.length ? quantile(worldShoulders, 0.5) : null);
    if (!target) return { factor: 1, why: 'no shoulder width' };
    const held = bones.find((b) => b.a === 11 && b.b === 12);
    let solved = held ? held.len : null;
    if (!solved) {
        const S = newSample(), ref = tracks[0], v = [];
        for (let i = 0; i < ref.n; i += step) {
            const X = [11, 12].map((j) => { const views = []; cams.forEach((cam, c) => { if (sampleAt(tracks[c], j, ref.at[i] + cam.d, S)) views.push({ cam, u: S.u, v: S.v }); }); return views.length >= 2 ? triangulate(views) : null; });
            if (X[0] && X[1]) v.push(norm(sub(X[0], X[1])));
        }
        solved = quantile(v, 0.5);
    }
    const factor = target / solved;
    if (!(Number.isFinite(factor) && factor > 0)) throw new Error(`no scale: the solve's shoulder width is ${solved}`);
    return { factor, target, solved, from: shoulderM ? 'given' : 'pose world median', bone: !!held };
}

/** A solve's cameras scaled (places and the bones; turns, lenses and offsets don't change). */
function scaled(cams, k) { return cams.map((c) => ({ ...c, t: scale(c.t, k) })); }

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
    epipolarSync, despiked,
    SOLVER_VERSION, calibId,
    symEig, nullVector, svd3, cholesky, cholSolve, rotExp, rotAngleDeg, orthonormal, mul3, tr3, mulRv, mulRtv, centreOf, cross, dot, norm, sub, add, scale, unit,
    projJ, newProj, undistort, solverCam, triangulate,
    POSE_J, HAND_BASE, JOINTS, GROUP_NAMES, groupOfJoint, BONES, trackOf, frameAt, sampleAt, newSample, shoulderPx, quantile,
    motionSync, SYNC_JOINTS, bestLag, windowOffset, robustLine, windowsOf, clockFit, clockFitEpipolar, clockOfLine, clockThen, clockAt, retimed, normaliser, fundamental, sampson, rng, ransacF, Kmat, essentialGap, focalOfFov, fovOfFocal, posesFromE, placementDir, pickPose, pairsWith, firstGuess,
    bundle, residuals, pcts, boneStats, pickFrames, framesFor, sigmaFrom, calibrate, refine, scaleFactor, scaled,
    dltResect, decomposeP, resectErr, plausibleP, inFront, spreadPick, resectRansac, timeByResection, addCamera, driftCheck, handGap, clapsIn, claps, clapOffsets, findDot,
};
