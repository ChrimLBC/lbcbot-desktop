'use strict';

/* CAP-4: sync and calibration's maths (tools/captureCalib.js) against hand-worked cases: the small linear algebra, a shifted signal, a
   known two-camera geometry, exact points for resection, a toy bundle adjustment, a made clap and a made dot. */

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../tools/captureCalib');

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);

/** A solver camera at `pos` looking at `target` (world y up; the camera's x right, y down, z forward). */
function look(pos, target, f, { w = 1920, h = 1080, k1 = 0, k2 = 0, d = 0 } = {}) {
    const z = C.unit(C.sub(target, pos)), x = C.unit(C.cross([0, -1, 0], z)), y = C.cross(z, x);
    const R = [...x, ...y, ...z];
    return { R, t: C.scale(C.mulRv(R, pos), -1), f, cx: (w - 1) / 2, cy: (h - 1) / 2, k1, k2, w, h, d };
}

/** Points that move smoothly about the chest, none in step with another (ms in, metres out). */
const moving = (j, t) => [0.3 * Math.sin(0.0021 * t + j) + 0.08 * Math.sin(0.0067 * t + 2 * j), 1.3 + 0.25 * Math.sin(0.0013 * t + 3 * j) + 0.05 * Math.cos(0.0051 * t + j), 0.2 * Math.sin(0.0031 * t + 1.7 * j)];

/** A camera's track of J points: frames at its own session times (the instant seen is time - d), the joints in `read` (all by default). */
function track(cam, k, times, J, Xof, read = null) {
    const n = times.length, at = Float64Array.from(times), pos = new Float32Array(n * J * 2), ok = new Uint8Array(n * J), P = C.newProj(false);
    const js = read || Array.from({ length: J }, (_, j) => j);
    times.forEach((tt, i) => {
        for (const j of js) {
            const X = Xof(j, tt - cam.d);
            if (!X || !C.projJ(cam, X, P)) continue;
            pos[(i * J + j) * 2] = P.u; pos[(i * J + j) * 2 + 1] = P.v; ok[i * J + j] = 1;
        }
    });
    return { k, name: `cam${k}`, fps: 1000 / (times[1] - times[0]), w: cam.w, h: cam.h, n, J, at, pos, ok, dt: times[1] - times[0] };
}
const frames = (fps, ms, phase = 0) => Array.from({ length: Math.floor((ms * fps) / 1000) }, (_, i) => phase + (i * 1000) / fps);

test('the small linear algebra: svd3 and symEig rebuild their matrices, rotations stay rotations', () => {
    const M = [2, -1, 0.5, 0.3, 4, -2, 1, 1, 3];
    const { U, s, V } = C.svd3(M);
    for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) near(s.reduce((a, sk, k) => a + sk * U[k][i] * V[k][j], 0), M[i * 3 + j], 1e-9, `M[${i}][${j}]`);
    assert.ok(Math.abs(s[0]) >= Math.abs(s[1]) && Math.abs(s[1]) >= Math.abs(s[2]));
    near(C.dot(C.cross(U[0], U[1]), U[2]), 1, 1e-9, 'U right-handed');
    const e = C.symEig([[4, 1, 0], [1, 3, 1], [0, 1, 2]]);
    e.vectors.forEach((v, i) => { const Av = [4 * v[0] + v[1], v[0] + 3 * v[1] + v[2], v[1] + 2 * v[2]]; for (let a = 0; a < 3; a += 1) near(Av[a], e.values[i] * v[a], 1e-9, 'Av = λv'); });
    const R = C.rotExp([0.3, -0.2, 0.5]);
    near(C.rotAngleDeg(R, [1, 0, 0, 0, 1, 0, 0, 0, 1]), (Math.hypot(0.3, 0.2, 0.5) * 180) / Math.PI, 1e-9, 'angle');
    const bent = R.map((x, i) => x + (i === 4 ? 0.01 : 0));
    near(C.rotAngleDeg(C.orthonormal(bent), R), 0, 0.5, 'the polar part is the nearest rotation');
    const L = Float64Array.from([4, 2, 2, 3]);
    assert.ok(C.cholesky(L, 2));
    const x = C.cholSolve(L, 2, Float64Array.from([2, 1]));
    near(4 * x[0] + 2 * x[1], 2, 1e-12, 'row 1'); near(2 * x[0] + 3 * x[1], 1, 1e-12, 'row 2');
});

test('the projection\'s derivatives match finite differences, lens terms included; undistort inverts it', () => {
    const cam = { ...look([0.4, 1.5, -1.1], [0, 1.3, 0], 1100, { k1: -0.08, k2: 0.02 }) };
    const X = [0.25, 1.1, -0.1], P = C.newProj(true), Q = C.newProj(false);
    assert.ok(C.projJ(cam, X, P));
    const h = 1e-6;
    for (let a = 0; a < 3; a += 1) {
        const Xp = X.slice(); Xp[a] += h;
        C.projJ(cam, Xp, Q);
        near((Q.u - P.u) / h, P.Jx[a], 1e-3 * (1 + Math.abs(P.Jx[a])), `du/dX${a}`); near((Q.v - P.v) / h, P.Jx[3 + a], 1e-3 * (1 + Math.abs(P.Jx[3 + a])), `dv/dX${a}`);
    }
    const bump = [(c) => ({ ...c, R: C.mul3(C.rotExp([h, 0, 0]), c.R) }), (c) => ({ ...c, R: C.mul3(C.rotExp([0, h, 0]), c.R) }), (c) => ({ ...c, R: C.mul3(C.rotExp([0, 0, h]), c.R) }),
        (c) => ({ ...c, t: [c.t[0] + h, c.t[1], c.t[2]] }), (c) => ({ ...c, t: [c.t[0], c.t[1] + h, c.t[2]] }), (c) => ({ ...c, t: [c.t[0], c.t[1], c.t[2] + h] }),
        (c) => ({ ...c, f: c.f + h }), (c) => ({ ...c, k1: c.k1 + h }), (c) => ({ ...c, k2: c.k2 + h })];
    bump.forEach((b, p) => {
        C.projJ(b(cam), X, Q);
        near((Q.u - P.u) / h, P.Jc[p], 2e-3 * (1 + Math.abs(P.Jc[p])), `du/dc${p}`); near((Q.v - P.v) / h, P.Jc[9 + p], 2e-3 * (1 + Math.abs(P.Jc[9 + p])), `dv/dc${p}`);
    });
    const [x, y] = C.undistort(cam, P.u, P.v), q = C.mulRv(cam.R, X).map((v, i) => v + cam.t[i]);
    near(x, q[0] / q[2], 1e-9, 'x'); near(y, q[1] / q[2], 1e-9, 'y');
});

test('motion sync finds a shifted signal to a fraction of a frame (30 fps against 60 fps)', () => {
    const front = look([0, 1.35, -1.0], [0, 1.3, 0], 1371), side = look([-0.75, 1.35, -0.75], [0, 1.3, 0], 1185, { d: 37.3 });
    const fast = look([0.7, 1.3, -0.7], [0, 1.3, 0], 1536, { d: -61.7 });
    const T = 40000;
    const tr = [track(front, 0, frames(30, T, 3), 6, moving), track(side, 1, frames(30, T, 17), 6, moving), track(fast, 2, frames(60, T, 5), 6, moving)];
    const s = C.motionSync(tr, { joints: [0, 1, 2, 3, 4, 5] });
    near(s.offsets[1], 37.3, 2, 'the 30 fps side');
    near(s.offsets[2], -61.7, 2, 'the 60 fps side');
    assert.ok(s.peaks[1] > 0.4, `a clear peak ${s.peaks[1]}`);
});

test('epipolar sync times a camera from its geometry, from a guess 150 ms out, at 30 fps against 60 fps', () => {
    const front = look([0, 1.35, -1.0], [0, 1.3, 0], 1371), side = look([-0.75, 1.35, -0.75], [0, 1.3, 0], 1185, { d: 37.3 });
    const T = 20000, tr = [track(front, 0, frames(30, T, 3), 12, moving), track(side, 1, frames(60, T, 11), 12, moving)];
    // (The solver's cameras: the front one at the origin.)
    const Rr = C.mul3(side.R, C.tr3(front.R)), tr0 = C.sub(side.t, C.mulRv(Rr, front.t));
    const cams = [{ ...front, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], d: 0 }, { ...side, R: Rr, t: tr0, d: 37.3 + 150 }];
    const e = C.epipolarSync(tr, cams, 1, { span: 250 });
    near(e.d, 37.3, 2, 'the offset');
    assert.ok(!e.edge, 'inside the span');
});

test('despiking drops the readings that jump and keeps steady motion', () => {
    const cam = look([0, 1.35, -1.0], [0, 1.3, 0], 1371), tr = track(cam, 0, frames(30, 20000, 3), 13, moving);
    const J = tr.J, spiked = new Set();
    for (let i = 5; i < tr.n; i += 10) { const x = (i * J + 4) * 2; tr.pos[x] += 300; tr.pos[x + 1] -= 200; spiked.add(i * J + 4); }
    const readBefore = tr.ok.reduce((a, b) => a + b, 0);
    C.despiked(tr, 0.35);
    for (const x of spiked) assert.equal(tr.ok[x], 0, 'a jump is dropped');
    const kept = tr.ok.reduce((a, b) => a + b, 0);
    assert.ok(kept >= 0.99 * (readBefore - spiked.size), `steady readings kept: ${kept} of ${readBefore - spiked.size}`);
});

test('a known two-camera geometry: F holds the pairs, E gives the pose back, the stated side picks it', () => {
    const c0 = look([0, 1.35, -1.0], [0, 1.3, 0], 1371), c1 = look([-0.75, 1.35, -0.75], [0, 1.3, 0], 1185);
    const P0 = C.newProj(false), P1 = C.newProj(false), pairs = [];
    for (let i = 0; i < 200; i += 1) {
        const X = moving(i % 7, i * 97);
        C.projJ(c0, X, P0); C.projJ(c1, X, P1);
        pairs.push([P0.u, P0.v, P1.u, P1.v]);
    }
    const F = C.fundamental(pairs);
    for (const p of pairs) assert.ok(C.sampson(F, p) < 1e-6, `Sampson ${C.sampson(F, p)}`);
    const K0 = C.Kmat(1371, c0.cx, c0.cy), K1 = C.Kmat(1185, c1.cx, c1.cy);
    near(C.essentialGap(F, K0, K1), 0, 1e-6, 'the right focal lengths make E essential');
    assert.ok(C.essentialGap(F, K0, C.Kmat(1500, c1.cx, c1.cy)) > 1e-3, 'a wrong one does not');
    const E = C.mul3(C.tr3(K1), C.mul3(F, K0));
    const np = pairs.map((p) => [(p[0] - c0.cx) / 1371, (p[1] - c0.cy) / 1371, (p[2] - c1.cx) / 1185, (p[3] - c1.cy) / 1185]);
    const pose = C.pickPose(C.posesFromE(E, np), 45);
    const Rrel = C.mul3(c1.R, C.tr3(c0.R)), trel = C.sub(c1.t, C.mulRv(Rrel, c0.t));
    near(C.rotAngleDeg(pose.R, Rrel), 0, 1e-4, 'the turn');
    near(C.dot(C.unit(pose.t), C.unit(trel)), 1, 1e-9, 'the direction of the place');
    // With RANSAC: a fifth of the pairs wrong.
    const R = C.rng(3), bad = pairs.map((p, i) => (i % 5 === 0 ? [p[0], p[1], p[2] + 200 * (R() - 0.5), p[3] + 200 * (R() - 0.5)] : p));
    const r = C.ransacF(bad, { thr: 2 });
    assert.ok(r.inliers.length >= 155 && r.inliers.length <= 165, `inliers ${r.inliers.length}`);
});

test('resection from exact points gives the camera back, and RANSAC throws out wrong ones', () => {
    const cam = look([0.7, 1.5, -0.6], [0, 1.25, 0], 1240);
    const P = C.newProj(false), corr = [];
    for (let i = 0; i < 60; i += 1) { const X = moving(i % 9, i * 131); C.projJ(cam, X, P); corr.push([X, P.u, P.v]); }
    const d = C.decomposeP(C.dltResect(corr));
    near(d.f, 1240, 1e-4, 'focal'); near(d.cx, cam.cx, 1e-4, 'cx'); near(d.skew, 0, 1e-6, 'skew');
    near(C.rotAngleDeg(d.R, cam.R), 0, 1e-6, 'turn');
    near(C.norm(C.sub(C.centreOf(d), C.centreOf(cam))), 0, 1e-7, 'place');
    const wrong = corr.map((c, i) => (i % 6 === 0 ? [c[0], c[1] + 80, c[2] - 50] : c));
    const r = C.resectRansac(wrong, { thr: 1 });
    assert.equal(r.inliers.length, 50);
    near(C.decomposeP(r.P).f, 1240, 1e-3, 'focal through RANSAC');
});

test('resection keeps only cameras a lens can make: a focal outside the range, or the points behind it, is refused', () => {
    const cam = look([0.7, 1.5, -0.6], [0, 1.25, 0], 1240), lensOk = { w: 1920, h: 1080, fRange: [900, 1600] };
    const P = C.newProj(false), corr = [];
    for (let i = 0; i < 60; i += 1) { const X = moving(i % 9, i * 131); C.projJ(cam, X, P); corr.push([X, P.u, P.v]); }
    const all = corr.map((_, i) => i), M = C.dltResect(corr);
    assert.ok(C.plausibleP(M, corr, all, lensOk));
    assert.ok(!C.plausibleP(M, corr, all, { ...lensOk, fRange: [200, 800] }));
    // (The same pictures from points mirrored through the camera's centre: the same P, every point behind it.)
    const centre = C.centreOf(cam), behind = corr.map((c) => [C.sub(C.scale(centre, 2), c[0]), c[1], c[2]]);
    assert.ok(!C.plausibleP(C.dltResect(behind), behind, all, lensOk));
    assert.equal(C.resectRansac(behind, { thr: 1, camera: lensOk }).P, null);
    assert.equal(C.resectRansac(corr, { thr: 1, camera: lensOk }).inliers.length, 60);
});

test('a small, noisy cloud (the face from the side) still resects to a camera its stored lens allows', () => {
    const cam = look([1.1, 1.45, -0.3], [0, 1.4, 0], 1100), R = C.rng(4), P = C.newProj(false), corr = [];
    for (let i = 0; i < 400; i += 1) {
        const X = [0.09 * (2 * R() - 1), 1.4 + 0.09 * (2 * R() - 1), 0.09 * (2 * R() - 1)];
        C.projJ(cam, X, P);
        corr.push([X.map((x) => x + 0.005 * (R() - 0.5)), P.u + 2 * (R() - 0.5), P.v + 2 * (R() - 0.5)]);
    }
    const r = C.resectRansac(corr, { camera: { w: 1920, h: 1080, fRange: [1100 / 1.25, 1100 * 1.25] } });
    assert.ok(r.P, 'a camera');
    near(C.decomposeP(r.P).f, 1100, 110, 'focal');
});

test('a new camera timed by resection against frozen points to a few ms; an offset past the search, or none, throws', () => {
    const J = 9, T = 20000, camera = { w: 1920, h: 1080, fRange: [C.focalOfFov(1920, 120), C.focalOfFov(1920, 40)] };
    const pts = [];
    for (let a = 700; a < T - 700; a += 250) for (let j = 0; j < J; j += 1) pts.push({ a, j, X: moving(j, a) });
    const timed = (d) => C.timeByResection(pts, track(look([-0.9, 1.4, 0.3], [0, 1.3, 0], 1100, { d }), 3, frames(30, T, 5), J, moving), camera);
    near(timed(87).d, 87, 3, 'offset');
    near(timed(-212).d, -212, 3, 'offset');
    assert.throws(() => timed(640), /edge|no offset/);
    // (Points that don't move: every offset fits as well as any other.)
    const still = pts.map((p) => ({ ...p, X: moving(p.j, 0) }));
    const tr = track(look([-0.9, 1.4, 0.3], [0, 1.3, 0], 1100, { d: 50 }), 3, frames(30, T, 5), J, (j) => moving(j, 0));
    assert.throws(() => C.timeByResection(still, tr, camera), /no offset/);
});

test('a toy bundle adjustment brings turned, moved cameras, a wrong focal and a wrong offset back (a bone held)', () => {
    const truth = [look([0, 1.35, -1.0], [0, 1.3, 0], 1371), look([-0.75, 1.35, -0.75], [0, 1.3, 0], 1185, { d: 40 }), look([0.7, 1.3, -0.7], [0, 1.3, 0], 1536, { d: 110 })];
    const L = 0.25;
    const Xof = (j, t) => (j === 1 ? C.add(moving(0, t), C.scale(C.unit([Math.cos(0.002 * t), 0.6 * Math.sin(0.0017 * t), 0.8]), L)) : moving(j, t));
    const T = 20000, J = 6;
    const tr = [track(truth[0], 0, frames(30, T), J, Xof), track(truth[1], 1, frames(30, T, 11), J, Xof), track(truth[2], 2, frames(60, T, 4), J, Xof)];
    const cams = truth.map((c) => ({ ...c, R: c.R.slice(), t: c.t.slice() }));
    cams[1].R = C.mul3(C.rotExp([0.012, -0.015, 0.01]), cams[1].R); cams[1].t = C.add(cams[1].t, [0.02, -0.01, 0.015]); cams[1].f *= 1.03; cams[1].d += 4;
    cams[2].R = C.mul3(C.rotExp([-0.01, 0.017, 0]), cams[2].R); cams[2].t = C.add(cams[2].t, [-0.015, 0.02, 0]); cams[2].f *= 0.97; cams[2].d -= 3;
    cams.forEach((c, k) => { c.fix = { pose: k === 0, d: k === 0 }; });
    const picks = Array.from({ length: 60 }, (_, i) => i * 9 + 3);
    const fr = C.framesFor(tr, cams, picks);
    const r = C.bundle(tr, cams, fr, { gauge: { c: 1, s: C.norm(truth[1].t) }, bones: [[0, 1]], boneLen: Float64Array.from([0.23]), boneSigma: [0.005], iters: 60 });
    assert.ok(r.history[r.history.length - 1] < r.history[0] * 1e-3, `the cost fell ${r.history[0]} → ${r.history[r.history.length - 1]}`);
    for (const k of [1, 2]) {
        near(C.rotAngleDeg(cams[k].R, truth[k].R), 0, 0.01, `camera ${k} turn`);
        near(C.norm(C.sub(C.centreOf(cams[k]), C.centreOf(truth[k]))), 0, 5e-4, `camera ${k} place`);
        near(cams[k].f / truth[k].f, 1, 5e-4, `camera ${k} focal`);
        near(cams[k].d, truth[k].d, 0.1, `camera ${k} offset`);
    }
});

test('a made clap: the palms meet between frames and the two lines find the moment', () => {
    for (const [tc, inV, outV] of [[1016.4, 2.0, 2.0], [2033.9, 3.1, 1.4]]) {
        const t = frames(30, 4000), gap = Float64Array.from(t, (x) => 25 + (x < tc ? inV * (tc - x) : outV * (x - tc)));
        const found = C.clapsIn(t, gap, 200);
        const near1 = found.filter((c) => Math.abs(c.t - tc) < 50);
        assert.equal(near1.length, 1, JSON.stringify(found));
        near(near1[0].t, tc, 1e-6, 'the clap moment');
    }
    // Hands that only come close and part slowly are not a clap.
    const t = frames(30, 4000), slow = Float64Array.from(t, (x) => 25 + 0.05 * Math.abs(x - 2000));
    assert.equal(C.clapsIn(t, slow, 200).length, 0);
});

test('claps in two cameras\' tracks give their offset without motion sync', () => {
    const J = C.JOINTS, claps = [3000.5, 3611.2, 4230.9, 15400.3];
    const gapM = (t) => Math.min(...claps.map((c) => 0.03 + 0.0012 * Math.abs(t - c)), 0.5);
    const Xof = (j, t) => {
        if (j === 11) return [-0.2, 1.45, 0]; if (j === 12) return [0.2, 1.45, 0];
        const side = j >= C.HAND_BASE.r ? 1 : -1, q = j - (side > 0 ? C.HAND_BASE.r : C.HAND_BASE.l);
        return [side * gapM(t) / 2, 1.2 + 0.01 * q, -0.25 - 0.005 * q];
    };
    const read = [11, 12, ...[0, 5, 9, 13, 17].flatMap((q) => [C.HAND_BASE.l + q, C.HAND_BASE.r + q])];
    const c0 = look([0, 1.35, -1.0], [0, 1.3, 0], 1371), c1 = look([-0.6, 1.35, -0.85], [0, 1.3, 0], 1185, { d: 52.5 });
    const tr = [track(c0, 0, frames(30, 18000), J, Xof, read), track(c1, 1, frames(60, 18000, 9), J, Xof, read)];
    const out = C.clapOffsets(tr, [0, 50]);
    assert.equal(out[1].matched, 4);
    near(out[1].offset, 52.5, 1, 'the clap offset');
});

test('the dot finder finds a made dot to a tenth of a pixel; nothing bright is nothing', () => {
    const w = 320, h = 180, R = C.rng(9);
    for (const [cx, cy] of [[100.37, 57.81], [12.5, 170.2], [300.05, 3.9]]) {
        const lum = new Uint8Array(w * h);
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) lum[y * w + x] = Math.min(255, Math.round(30 + 8 * R() + 210 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * 2.2 * 2.2))));
        const d = C.findDot(lum, w, h);
        near(d.x, cx, 0.1, 'x'); near(d.y, cy, 0.1, 'y');
    }
    assert.equal(C.findDot(new Uint8Array(w * h).fill(60), w, h), null);
});

test('the dot finder centres a saturated dot nearly as wide as its window', () => {
    const w = 120, h = 90;
    for (const [cx, cy] of [[50.3, 40.6], [61.8, 33.2], [40.5, 50.5]]) {
        const lum = new Uint8Array(w * h).fill(30);
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { const r = Math.hypot(x - cx, y - cy); lum[y * w + x] = r < 6 ? 255 : r < 7 ? Math.round(30 + 225 * (7 - r)) : 30; }
        const d = C.findDot(lum, w, h);
        near(d.x, cx, 0.15, 'x'); near(d.y, cy, 0.15, 'y');
    }
});

test('sampleAt: exact on a frame, Hermite between, nothing across a gap or a miss', () => {
    const cam = look([0, 1.35, -1.0], [0, 1.3, 0], 1371);
    const lin = (j, t) => [0.0001 * t, 1.3, 0];
    const tr = track(cam, 0, frames(30, 2000), 1, lin);
    const S = C.newSample(), P = C.newProj(false);
    assert.ok(C.sampleAt(tr, 0, tr.at[10], S)); near(S.dist, 0, 1e-9, 'on a frame'); near(S.u, tr.pos[20], 1e-9, 'its value');
    assert.ok(C.sampleAt(tr, 0, 1000.4, S)); C.projJ(cam, lin(0, 1000.4), P); near(S.u, P.u, 0.01, 'between frames');
    tr.ok[30] = 0;
    assert.equal(C.sampleAt(tr, 0, (tr.at[29] + tr.at[30]) / 2, S), false);
    assert.equal(C.sampleAt(tr, 0, -5, S), false);
});

test('the calibration id names the reader, the version and the settings', () => {
    const a = C.calibId('paper-33ad2ebb-s7', { frames: 300, focal: 'sweep' }), b = C.calibId('paper-33ad2ebb-s7', { focal: 'sweep', frames: 300 });
    assert.equal(a, b);
    assert.match(a, new RegExp(`^c${C.SOLVER_VERSION}-paper-33ad2ebb-s7-[0-9a-f]{8}$`));
    assert.notEqual(a, C.calibId('paper-33ad2ebb-s7', { frames: 200, focal: 'sweep' }));
    assert.notEqual(a, C.calibId('paper-33ad2ebb-s7', { frames: 300, focal: 'sweep' }, C.SOLVER_VERSION + 1));
});

test('a hand read with no wrist beside it goes by the reader\'s word: the person\'s own side', () => {
    const img = Array.from({ length: 21 }, () => [0.25, 0.5, 0]);
    for (const [label, base] of [['Left', 23], ['Right', 44]]) {
        const t = C.trackOf([{ at: 0, w: 100, h: 100, pose: null, hands: [{ img, label, score: 0.9 }] }], { k: 1, fps: 30, w: 100, h: 100 }, { despike: 0 });
        assert.deepStrictEqual([t.ok[23], t.ok[44]], [base === 23 ? 1 : 0, base === 44 ? 1 : 0], label);
    }
});
