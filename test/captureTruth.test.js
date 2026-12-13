'use strict';

/* CAP-5: 3D from the views (tools/captureTruth.js) against hand-worked cases: exact two- and three-view points, a weighted case, a planted
   misread, a planted swap, a spline holding a bone, a pair against three, and the truth format (its lines, its id, and that nothing is
   written outside the session: risk 11). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../tools/captureCalib');
const S = require('../tools/captureScene');
const T = require('../tools/captureTruth');

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);
const W = 1920, H = 1080;

/** A solver camera at `pos` looking at `target` (world y up; the camera's x right, y down, z forward). */
function look(pos, target, f, extra = {}) {
    const z = C.unit(C.sub(target, pos)), x = C.unit(C.cross([0, -1, 0], z)), y = C.cross(z, x);
    const R = [...x, ...y, ...z];
    return { R, t: C.scale(C.mulRv(R, pos), -1), f, cx: (W - 1) / 2, cy: (H - 1) / 2, k1: 0, k2: 0, w: W, h: H, d: 0, sig: [2, 2, 2, 2, 2, 2], ...extra };
}
const CAMS = [
    look([0, 1.4, -1.2], [0, 1.35, 0], 1300, { k: 0, name: 'front', fps: 30 }),
    look([-0.9, 1.45, -0.85], [0, 1.35, 0], 1200, { k: 1, name: 'left', fps: 30 }),
    look([0.9, 1.4, -0.85], [0, 1.35, 0], 1250, { k: 2, name: 'right', fps: 30 }),
    look([0.1, 2.0, -1.0], [0, 1.35, 0], 1000, { k: 3, name: 'high', fps: 60, d: 7 }),
];

/** A body facing the front camera (its left on -x, the nose toward -z), each joint drifting on its own (ms in, metres out). */
function bodyAt(t) {
    const X = new Array(T.POSE_N);
    for (let a = 0; a < T.POSE_N; a += 1) {
        const b = T.PARTNER[a];
        if (b < a) continue;
        const p = b === a ? [0, 1.62, -0.1] : [0.06 + 0.012 * a, 1.68 - 0.022 * a, -0.01 * (a % 4)];
        const left = S.POSE_NAMES[a].startsWith('left');
        X[a] = [left ? -p[0] : p[0], p[1], p[2]];
        if (b !== a) X[b] = [-X[a][0], p[1], p[2]];
    }
    return X.map((p, j) => C.add(p, [0.08 * Math.sin(0.002 * t + 0.3 * j), 0.05 * Math.sin(0.003 * t + j), 0.05 * Math.sin(0.0017 * t + 2 * j)]));
}

/** Gaussian noise from a seeded stream. */
const gauss = (rnd) => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

/** A camera's reader rows over `ms` (its own session clock; the instant seen is at - d), with `noise` px, joints in `skip` never read. */
function rowsOf(cam, { ms = 4000, noise = 0.6, seed = 5, skip = [] } = {}) {
    const rnd = C.rng(seed + cam.k * 101), P = C.newProj(false), out = [], dt = 1000 / cam.fps;
    for (let i = 0, at = 0; at <= ms; i += 1, at = i * dt) {
        const X = bodyAt(at - cam.d);
        const img = X.map((p, j) => {
            if (skip.includes(j) || !C.projJ(cam, p, P)) return null;
            return [(P.u + noise * gauss(rnd) + 0.5) / W, (P.v + noise * gauss(rnd) + 0.5) / H, 0, 1, 1];
        });
        out.push({ at, n: i, w: W, h: H, pose: { img }, hands: [] });
    }
    return out;
}
const tracksOf = (cams, opts = {}) => cams.map((cam) => T.readTrack(rowsOf(cam, { ...opts, skip: (opts.skipBy && opts.skipBy[cam.k]) || [] }), cam));
const viewAt = (cam, X, du = 0, dv = 0, w = 1) => { const P = C.newProj(false); assert.ok(C.projJ(cam, X, P)); return { c: cam.k, cam, u: P.u + du, v: P.v + dv, w, dist: 0 }; };

test('exact two- and three-view points come back exactly, and a third view tightens σ', () => {
    const X = [0.12, 1.21, 0.07];
    const two = T.pointOf([viewAt(CAMS[0], X), viewAt(CAMS[1], X)]);
    const three = T.pointOf([viewAt(CAMS[0], X), viewAt(CAMS[1], X), viewAt(CAMS[2], X)]);
    for (const [q, what] of [[two, 'two views'], [three, 'three views']]) {
        for (let a = 0; a < 3; a += 1) near(q.X[a], X[a], 1e-7, `${what}, axis ${a}`);
        assert.ok(Math.max(...q.err) < 1e-4, `${what}: reprojection ${q.err}`);
        assert.ok(Number.isFinite(q.sigma) && q.sigma > 0, `${what}: σ ${q.sigma}`);
    }
    assert.ok(three.sigma < two.sigma, `σ: three ${three.sigma} vs two ${two.sigma}`);
});

test('a weighted case: three cameras in a row, the middle view 6 px off, moves the point by its weight\'s share', () => {
    // (Cameras at x = -0.5, 0, 0.5 looking along +z, f = 1000, the point 2 m out. Linearised, X and Z decouple (Σ w x = 0), so the
    // middle view's δ moves the point across by (Z/f)·δ·w0/(2w + w0) and not in depth: 4 mm at equal weights, 8 at 4×, 1.33 at ¼.)
    const row = [-0.5, 0, 0.5].map((x, k) => look([x, 0, 0], [x, 0, 1], 1000, { k }));
    const X = [0, 0, 2];
    for (const [w0, mm] of [[1, 4], [4, 8], [0.25, 4 / 3]]) {
        const q = T.pointOf([viewAt(row[0], X), viewAt(row[1], X, 6, 0, w0), viewAt(row[2], X)], Infinity);
        near(Math.abs(q.X[0] - X[0]) * 1000, mm, 0.05, `across, middle weight ${w0}`);
        near(q.X[1], 0, 1e-6, `height, middle weight ${w0}`);
        near(q.X[2], 2, 5e-4, `depth, middle weight ${w0}`);
    }
    // (A view sampled between frames of a moving joint weighs less than one on a frame: its distance to a real frame.)
    const tracks = tracksOf(CAMS.slice(0, 2), { noise: 0 }), dt = 1000 / 30;
    const on = T.viewsAt(tracks, CAMS, 15, 20 * dt), between = T.viewsAt(tracks, CAMS, 15, 20.5 * dt);
    assert.ok(on[0].dist === 0 && between[0].dist > 0, 'distance to a frame');
    assert.ok(between[0].w < on[0].w, `weight between frames ${between[0].w} vs on a frame ${on[0].w}`);
});

test('the leave-one-view-out catch finds a planted misread and drops nothing else (four cameras, 30 and 60 fps)', () => {
    const tracks = tracksOf(CAMS), J = T.NJ, i = 60, j = 15, tr = tracks[1];
    tr.pos[(i * J + j) * 2] += 45; tr.pos[(i * J + j) * 2 + 1] -= 30;
    const grid = T.gridOf(tracks, CAMS);
    const lines = T.sessionLines(tracks, CAMS, grid, T.POSE_JOINTS);
    assert.equal(lines.loo[1][3], 15, 'the line: 3× a clean session\'s median is under 15 px, so 15');
    const count = T.catchPass(tracks, CAMS, lines, T.POSE_JOINTS);
    assert.equal(tr.state[i * J + j], T.R.MISREAD);
    assert.deepEqual(count, { misread: 1, conflict: 0 });
    // (With two views only, the same misread is an epipolar conflict: both readings out, neither called the misread.)
    const pair = tracksOf(CAMS.slice(0, 2));
    pair[1].pos[(i * J + j) * 2] += 45; pair[1].pos[(i * J + j) * 2 + 1] -= 30;
    const g2 = T.gridOf(pair, CAMS), l2 = T.sessionLines(pair, CAMS, g2, T.POSE_JOINTS);
    const c2 = T.catchPass(pair, CAMS, l2, T.POSE_JOINTS);
    assert.deepEqual(c2, { misread: 0, conflict: 2 });
    assert.equal(pair[0].state[i * J + j], T.R.CONFLICT);
    assert.equal(pair[1].state[i * J + j], T.R.CONFLICT);
});

test('the left-right swap test finds a planted swap, undoes it, and swaps nothing else', () => {
    const tracks = tracksOf(CAMS), J = T.NJ, i = 40, tr = tracks[2];
    const truthL = tr.pos.slice((i * J + 15) * 2, (i * J + 15) * 2 + 2);
    T.swapPose(tr, i); tr.swapped[i] = 0;
    assert.ok(Math.hypot(tr.pos[(i * J + 15) * 2] - truthL[0], tr.pos[(i * J + 15) * 2 + 1] - truthL[1]) > 50, 'planted');
    const grid = T.gridOf(tracks, CAMS), lines = T.sessionLines(tracks, CAMS, grid, T.POSE_JOINTS);
    const found = T.swapPass(tracks, CAMS, lines);
    assert.equal(found[2][i], 1);
    assert.equal(found.reduce((a, f) => a + f.reduce((s, x) => s + x, 0), 0), 1, 'one swap found in all');
    assert.equal(tr.swapped[i], 1);
    near(tr.pos[(i * J + 15) * 2], truthL[0], 1e-3, 'left wrist u back');
    near(tr.pos[(i * J + 15) * 2 + 1], truthL[1], 1e-3, 'left wrist v back');
});

test('the spline track holds a bone to its session length, and still follows the joint', () => {
    const grid = { hz: 60, step: 1000 / 60, t0: 0, n: 240 }, raw = T.newSeries(grid.n), rnd = C.rng(9);
    const sh = (i) => [0.2 + 0.03 * Math.sin(i / 30), 1.4, 0.05 * Math.cos(i / 40)];
    const el = (i) => { const a = i / 25; return C.add(sh(i), C.scale(C.unit([Math.sin(a), -Math.cos(a), 0.3 * Math.sin(a / 2)]), 0.3)); };
    for (let i = 0; i < grid.n; i += 1) {
        T.set3(raw, i, 11, sh(i).map((x) => x + 0.003 * gauss(rnd)), 0.003);
        T.set3(raw, i, 13, el(i).map((x) => x + 0.003 * gauss(rnd)), 0.003);
    }
    const bones = T.sessionBones(raw, { bones: [[11, 13]] });
    near(bones[0].len, 0.3, 0.003, 'the session\'s length');
    assert.ok(bones[0].spread > 0.001, `raw spread ${bones[0].spread}`);
    const free = T.trackOf(raw, grid, [11, 13], null), held = T.trackOf(raw, grid, [11, 13], [{ a: 11, b: 13, len: 0.3 }]);
    let worstFree = 0, worstHeld = 0, sq = 0;
    for (let i = 0; i < grid.n; i += 1) {
        const lf = C.norm(C.sub(T.at3(free, i, 13), T.at3(free, i, 11))), lh = C.norm(C.sub(T.at3(held, i, 13), T.at3(held, i, 11)));
        worstFree = Math.max(worstFree, Math.abs(lf - 0.3)); worstHeld = Math.max(worstHeld, Math.abs(lh - 0.3));
        sq += C.norm(C.sub(T.at3(held, i, 13), el(i))) ** 2;
    }
    assert.ok(worstHeld < 1e-6, `held: ${worstHeld}`);
    assert.ok(worstFree > 1e-3, `free: ${worstFree}`);
    assert.ok(Math.sqrt(sq / grid.n) < 0.003, `the held elbow against the true one: ${Math.sqrt(sq / grid.n)} m RMS`);
});

test('a pair against three: what only the third camera adds is "seen by one" in the pair, the rest within millimetres', () => {
    const three = CAMS.slice(0, 3), skipBy = { 0: [16] };
    const all = T.buildTruth(tracksOf(three, { skipBy }), three), pair = T.buildTruth(tracksOf(three.slice(0, 2), { skipBy }), three.slice(0, 2));
    const covAll = T.coverage(all.raw, [15, 16]), covPair = T.coverage(pair.raw, [15, 16]);
    assert.ok(covAll.left_wrist > 0.97 && covAll.right_wrist > 0.97, JSON.stringify(covAll));
    assert.ok(covPair.left_wrist > 0.97, JSON.stringify(covPair));
    assert.equal(covPair.right_wrist, 0, 'one view in the pair: no truth');
    let ones = 0, n = 0, worst = 0;
    for (let i = 0; i < pair.raw.n; i += 1) {
        if (pair.raw.flags[i * T.NJ + 16] & T.F.ONE) ones += 1;
        if (T.isTruth(pair.raw, i, 15) && T.isTruth(all.raw, i, 15)) { n += 1; worst = Math.max(worst, C.norm(C.sub(T.at3(pair.raw, i, 15), T.at3(all.raw, i, 15)))); }
    }
    assert.ok(ones > 0.97 * pair.raw.n, `flagged seen by one: ${ones}/${pair.raw.n}`);
    assert.ok(n > 0.97 * pair.raw.n && worst < 0.004, `pair against three: ${n} samples, worst ${worst} m`);
    // (The one-view guess: on its ray, wide σ.)
    const g = pair.raw.sig[100 * T.NJ + 16];
    near(g, T.ONE_SIGMA_M, 1e-6, 'a one-view sample\'s σ');
});

test('the truth format: frame lines round-trip, the id names its inputs, and nothing is written outside the session (risk 11)', () => {
    const grid = { hz: 60, step: 1000 / 60, t0: 12.5, n: 3 }, s = T.newSeries(3);
    T.set3(s, 0, 15, [0.12345, -1.2, 2.5], 0.0042); s.mask[15] = 0b101; s.flags[15] = T.F.MISREAD;
    T.set3(s, 2, 40, [0.5, 0.25, 1], T.ONE_SIGMA_M); s.mask[2 * T.NJ + 40] = 0b10; s.flags[2 * T.NJ + 40] = T.F.ONE;
    const text = T.frameLines(s, grid), back = T.parseLines(text, 3);
    assert.equal(text.trim().split('\n').length, 3);
    assert.deepEqual(JSON.parse(text.split('\n')[0]), { i: 0, t: 12.5, j: [[15, 1235, -12000, 25000, 42, 5, T.F.MISREAD]] });
    for (const [i, j] of [[0, 15], [2, 40]]) {
        const x = i * T.NJ + j;
        for (let a = 0; a < 3; a += 1) near(back.X[x * 3 + a], s.X[x * 3 + a], 5e-5, `round trip ${j}`);
        assert.equal(back.mask[x], s.mask[x]); assert.equal(back.flags[x], s.flags[x]);
    }
    assert.equal(T.has(back, 1, 15), false);
    const id = T.truthId('paper/1', 'c2-x', { a: 1, b: [2] });
    assert.equal(id, T.truthId('paper/1', 'c2-x', { b: [2], a: 1 }), 'settings in any order');
    assert.notEqual(id, T.truthId('paper/1', 'c2-x', { a: 2, b: [2] }), 'other settings, another id');
    assert.match(id, new RegExp(`^t${T.TRUTH_V}-paper_1--c2-x-[0-9a-f]{8}$`));

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap5-truth-')), sess = path.join(root, 'session'), outside = path.join(root, 'outside');
    fs.mkdirSync(sess); fs.mkdirSync(outside);
    const listing = () => {
        const out = [];
        const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); out.push(path.relative(root, p)); if (e.isDirectory() && !e.isSymbolicLink()) walk(p); } };
        walk(root);
        return out.sort();
    };
    try {
        const dir = T.writeTruth(sess, id, { 'meta.json': '{}', 'raw.jsonl.gz': Buffer.from([1, 2]) });
        assert.equal(dir, path.join(fs.realpathSync(sess), 'truth', id));
        assert.equal(fs.statSync(path.join(dir, 'meta.json')).mode & 0o777, 0o600);
        const before = listing();
        for (const [badId, files, what] of [
            ['../escape', { 'meta.json': '{}' }, 'an id with a path'], ['..', { 'meta.json': '{}' }, 'a dot id'],
            ['ok-id', { '../../outside/x': '1' }, 'a file name with a path'], ['ok-id2', { '..': '1' }, 'a dot file name'],
            [id, { 'meta.json': '{}' }, 'an id written already'],
        ]) assert.throws(() => T.writeTruth(sess, badId, files), undefined, what);
        assert.deepEqual(listing(), before, 'nothing written by the refusals');
        // (A session whose truth folder leads elsewhere is refused before anything is written.)
        const sess2 = path.join(root, 'session2');
        fs.mkdirSync(sess2); fs.symlinkSync(outside, path.join(sess2, 'truth'));
        assert.throws(() => T.writeTruth(sess2, 'x1', { 'meta.json': '{}' }), /leads out/);
        assert.deepEqual(fs.readdirSync(outside), [], 'nothing outside');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('hands: a misread knuckle never re-sides a lone hand, and a lone hand read on the wrong side is put right', () => {
    const lookAt = (pos, f, k) => {
        const z = C.unit(C.sub([0, 1.35, 0], pos)), x = C.unit(C.cross([0, -1, 0], z)), y = C.cross(z, x), R = [...x, ...y, ...z];
        return { k, fps: 30, R, t: C.scale(C.mulRv(R, pos), -1), f, cx: (W - 1) / 2, cy: (H - 1) / 2, k1: 0, k2: 0, w: W, h: H, d: 0, sig: [2, 2, 2, 2, 2, 2] };
    };
    const cams = [lookAt([0, 1.4, -1.2], 1300, 0), lookAt([-0.9, 1.45, -0.85], 1200, 1), lookAt([0.9, 1.4, -0.85], 1250, 2)];
    const hand = (t) => Array.from({ length: 21 }, (_, p) => [-0.2 + 0.01 * p + 0.02 * Math.sin(0.002 * t), 1.2 + 0.005 * p, -0.1]);
    // (`seen(k)`: the true hands camera k sees and the side it reads each as; the right hand is 0.4 m to the left hand's right.)
    const make = (seen) => cams.map((cam) => {
        const rows = [];
        for (let i = 0; i < 60; i += 1) rows.push({ at: i * 33.333, n: i, w: W, h: H, pose: { img: [] }, hands: [] });
        const tr = T.readTrack(rows, cam), P = C.newProj(false);
        for (let i = 0; i < tr.n; i += 1) {
            const X = hand(tr.at[i]), map = seen(cam.k);
            for (const [s, slot] of Object.entries(map)) {
                for (let p = 0; p < 21; p += 1) { C.projJ(cam, s === 'l' ? X[p] : C.add(X[p], [0.4, 0, 0]), P); T.put(tr, i, T.HAND0[slot] + p, P.u, P.v, 0.9); }
            }
        }
        return tr;
    });
    const L = cams.map(() => [15, 15, 15, 15, 15, 15, 15]), lines = { loo: L, agree: L, fit: { 3: L } };
    const grid = { hz: 60, step: 1000 / 60, t0: 0, n: 120 }, pose = T.newSeries(grid.n);
    const frames = (found) => found.map((a) => a.reduce((s, v) => s + v, 0));

    const one = make(() => ({ l: 'l' }));
    one[0].pos[(30 * T.NJ + T.HAND0.l + 5) * 2] += 40; // (one knuckle 40 px off in camera 0)
    assert.deepEqual(frames(T.handPass(one, cams, lines, pose, grid)), [0, 0, 0], 'a misread knuckle re-sides nothing');

    const wrong = make((k) => ({ l: k === 0 ? 'r' : 'l' }));
    const n = frames(T.handPass(wrong, cams, lines, pose, grid));
    assert.ok(n[0] >= 55, `camera 0's lone hand put back on the left: ${n[0]} of 60`);
    assert.deepEqual(n.slice(1), [0, 0], 'the cameras that read it right are left alone');

    const two = make((k) => (k === 0 ? { l: 'r' } : k === 1 ? { l: 'l' } : {}));
    assert.deepEqual(frames(T.handPass(two, cams, lines, pose, grid)), [0, 0, 0], 'two cameras that disagree, nothing to judge them: left alone');

    const both = make((k) => (k === 0 ? { l: 'r', r: 'l' } : { l: 'l' }));
    const nb = frames(T.handPass(both, cams, lines, pose, grid));
    assert.ok(nb[0] >= 55, `camera 0's two hands, exchanged, put back: ${nb[0]} of 60`);
    assert.deepEqual(nb.slice(1), [0, 0], 'and the cameras that read them right left alone (CAP-5c)');

    // (CAP-5b, the review low: cameras 1 and 2 read the left hand as their right, and agree; camera 0's lone left hand is right. On the
    // views alone the two outvote it: its left keys have no other view, its right keys cost the cap as read and nothing exchanged. With
    // the pose's wrists there, the exchange would put its wrist nearer the pose's right wrist than its left in its own picture: it doesn't.)
    const outvoted = make((k) => (k === 0 ? { l: 'l' } : { l: 'r' }));
    assert.ok(frames(T.handPass(outvoted, cams, lines, pose, grid))[0] >= 55, 'with no pose wrists the views outvote camera 0');
    const posed = T.newSeries(grid.n);
    for (let g = 0; g < grid.n; g += 1) { const X = hand(g * grid.step)[0]; T.set3(posed, g, 15, X, 0.01); T.set3(posed, g, 16, C.add(X, [0.4, 0, 0]), 0.01); }
    const kept = make((k) => (k === 0 ? { l: 'l' } : { l: 'r' }));
    assert.equal(frames(T.handPass(kept, cams, lines, posed, grid))[0], 0, 'the pose\'s wrists keep camera 0\'s correct lone hand');
    const fixed = make((k) => ({ l: k === 0 ? 'r' : 'l' }));
    assert.ok(frames(T.handPass(fixed, cams, lines, posed, grid))[0] >= 55, 'and a lone hand truly on the wrong side is still put right');
});

test('CAP-5b (--two-view): two views and a misread: the misread is off its own camera\'s path, so it alone is dropped and the other view kept', () => {
    // (Hand-worked: two cameras, camera 1's left wrist at frame 60 moved 45 px right and 30 px up. Without the path both readings are a
    // conflict (the CAP-5 test above); each camera's path through its neighbouring frames puts camera 0's reading on its path (≤ 15 px)
    // and camera 1's 54 px off, so camera 1's is the misread and camera 0's stays: the joint keeps a reading at the crossing.)
    const pair = tracksOf(CAMS.slice(0, 2)), J = T.NJ, i = 60, j = 15;
    pair[1].pos[(i * J + j) * 2] += 45; pair[1].pos[(i * J + j) * 2 + 1] -= 30;
    const grid = T.gridOf(pair, CAMS), lines = T.sessionLines(pair, CAMS, grid, T.POSE_JOINTS, { pairs: true });
    T.pathPass(pair, T.POSE_JOINTS);
    assert.ok(pair[0].path[i * J + j] < 15, `camera 0 on its path: ${pair[0].path[i * J + j]}`);
    near(pair[1].path[i * J + j], Math.hypot(45, 30), 3, 'camera 1 off its path by what was planted');
    assert.deepEqual(T.catchPass(pair, CAMS, lines, T.POSE_JOINTS), { misread: 1, conflict: 0 });
    assert.equal(pair[1].state[i * J + j], T.R.MISREAD);
    assert.ok(pair[0].ok[i * J + j], 'camera 0\'s reading kept');
    // (Each pair learns its own two-view line: the lines object carries one per ordered pair.)
    assert.ok(T.pairLine(lines, 0, 1, 3) >= 15 && T.pairLine(lines, 1, 0, 3) >= 15);
});

test('CAP-5b: a swap planted where only one other camera sees the frame is found by the pair\'s own line and undone', () => {
    // (Hand-worked: cameras 0 and 2 only (the left and right of the body, ±45° apart from the front's side), camera 2's frame 40 swapped:
    // each left joint triangulated with camera 0's left misses by the shoulder's width (> 100 px), the swapped labelling by the noise.)
    const cams = [CAMS[0], CAMS[2]], tracks = tracksOf(cams), J = T.NJ, i = 40, tr = tracks[1];
    const truthL = tr.pos.slice((i * J + 11) * 2, (i * J + 11) * 2 + 2);
    T.swapPose(tr, i); tr.swapped[i] = 0;
    const grid = T.gridOf(tracks, cams), lines = T.sessionLines(tracks, cams, grid, T.POSE_JOINTS, { pairs: true });
    const found = T.swapPass(tracks, cams, lines);
    assert.equal(found[1][i], 1, 'the swap found');
    assert.equal(found.reduce((a, f) => a + f.reduce((s, x) => s + x, 0), 0), 1, 'and nothing else');
    near(tr.pos[(i * J + 11) * 2], truthL[0], 1e-3, 'left shoulder u back');
});

test('CAP-5b: the truth refuses a calibration whose added camera no lens makes, or that was added without passing its fit', () => {
    const { checkCalib } = require('../tools/capture-truth');
    const cam = (k, f) => ({ k, w: W, h: H, f, cx: (W - 1) / 2, cy: (H - 1) / 2, k1: 0, k2: 0, R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 1], d: 0 });
    const good = { id: 'c-good', cameras: [cam(0, 1300), cam(1, 1200), cam(2, 1250)] };
    assert.doesNotThrow(() => checkCalib(good, [0, 1, 2]));
    // (The add scene's stale calibration: camera 3 at a 17 px focal, 2·atan(959.5 / 17) = 178°, and no fit recorded.)
    const stale = { id: 'c-stale', cameras: [...good.cameras, cam(3, 17)], added: { k: 3, sync: 235 } };
    assert.throws(() => checkCalib(stale, [0, 1, 2, 3]), /camera 3's field of view comes out at 178\.0°.*camera 3 was added without passing/);
    assert.doesNotThrow(() => checkCalib(stale, [0, 1, 2]), 'left out with --cams, the rest is truth');
    const fitted = { ...stale, cameras: [...good.cameras, cam(3, 960)], added: { k: 3, fit: { p50: 3.2 } } };
    assert.doesNotThrow(() => checkCalib(fitted, [0, 1, 2, 3]), 'a 90° camera added with a passed fit');
    assert.throws(() => checkCalib({ ...fitted, added: { k: 3, fit: { p50: 10.7 } } }, [0, 1, 2, 3]), /median miss 10\.7 px/);
});

/* ---- CAP-5c: the swap run decision -------------------------------------------------------------------------------------------------------- */

const sum = (found) => found.reduce((a, f) => a + f.reduce((s, x) => s + x, 0), 0);
const ones = (f) => [...f].map((x, i) => (x ? i : -1)).filter((i) => i >= 0);

test('CAP-5c: the path, hand-worked: a run pays its two switches, a weak frame inside it is carried, a lone flicker under 2S is not', () => {
    const at = (n, dt = 33) => Array.from({ length: n }, (_, i) => i * dt), str = (p) => [...p].join('');
    assert.equal(str(T.swapPath([-5, -5, 10, 4, 10, -5, -5], at(7))), '0011100', 'three frames, 24 > 2 × 6');
    assert.equal(str(T.swapPath([-8, 9, -0.5, 9, -8], at(5))), '01110', 'the weak middle frame carried (17.5 > 12; 9 alone is not)');
    assert.equal(str(T.swapPath([-5, -5, 11, -5, -5], at(5))), '00000', 'a one-frame flicker of 11 < 12 stays as read');
    assert.equal(str(T.swapPath([-5, -5, 13, -5, -5], at(5))), '00100', '13 > 12 switches');
    assert.equal(str(T.swapPath([8, -5, -5, -5], at(4))), '1000', 'the window\'s ends are free: one switch, 8 > 6');
    assert.equal(str(T.swapPath([-1, -1, 4, -1, -1], [0, 33, 400, 800, 833])), '00100', 'a gap over gapMs frees the switch');
    assert.equal(str(T.swapPath([NaN, NaN, 30, NaN, NaN, NaN, NaN, NaN, NaN], at(9))), '111000000', 'frames nothing tells about cost idle: carried to a free end (2 × 1.5 < 6), not past S (6 × 1.5 > 6)');
    const r = T.runsOf(T.swapPath([-5, -5, 10, 4, 10, -5, -5], at(7)), [-5, -5, 10, 4, 10, -5, -5], at(7));
    assert.deepEqual(r, [{ a: 2, b: 4, gain: 12, sw: 2 }]);
});

test('CAP-5c: the paths propose, every view\'s agreement decides: a one-frame flicker under the two switches is proposed and not made', () => {
    // (Hand-set costs, one camera: frame 10 fits exchanged by 11 lines² (under 2 × 6), frame 30 by 13; the rest fit as read by 4.)
    const n = 40, tr = { n, at: Float64Array.from({ length: n }, (_, i) => i * 33), s: new Uint8Array(n) };
    const a0 = new Float32Array(n), a1 = new Float32Array(n).fill(4);
    a0[10] = 11; a1[10] = 0; a0[30] = 13; a1[30] = 0;
    const evidence = (c, i) => (tr.s[i] ? { D: a0[i] - a1[i], cost: a1[i], rule: false } : { D: a0[i] - a1[i], cost: a0[i], rule: a0[i] > 2 * a1[i] });
    const { found, log } = T.runPass([tr], [{ d: 0 }], evidence, (t, i) => { t.s[i] ^= 1; });
    assert.deepEqual(ones(found[0]), [30]);
    assert.deepEqual(ones(tr.s), [30], 'and the trial on frame 10 undone');
    assert.deepEqual({ runs: log.runs, frames: log.frames, runOnly: log.runOnly, ruleOnly: log.ruleOnly }, { runs: 1, frames: 1, runOnly: 0, ruleOnly: 1 }, 'CAP-5\'s rule took frame 10: logged');
});

test('CAP-5c: a planted three-frame swap is found whole and undone, the 60 fps camera beside it is not blamed, and nothing else swaps', () => {
    for (const cams of [CAMS, [CAMS[0], CAMS[1], CAMS[3]]]) {
        const tracks = tracksOf(cams), J = T.NJ, tr = tracks[0], run = [40, 41, 42];
        const truthL = run.map((i) => tr.pos.slice((i * J + 15) * 2, (i * J + 15) * 2 + 2));
        for (const i of run) { T.swapPose(tr, i); tr.swapped[i] = 0; }
        const grid = T.gridOf(tracks, cams), lines = T.sessionLines(tracks, cams, grid, T.POSE_JOINTS);
        const found = T.swapPass(tracks, cams, lines);
        assert.deepEqual(ones(found[0]), run, `${cams.length} cameras: the run`);
        assert.equal(sum(found), 3, `${cams.length} cameras: nothing else`);
        run.forEach((i, k) => near(tr.pos[(i * J + 15) * 2], truthL[k][0], 1e-3, 'left wrist u back'));
        assert.equal(found.log.runs, 1);
    }
});

test('CAP-5c: a camera swapped for the whole segment is put right on every frame (no switch to pay at a window\'s ends)', () => {
    const tracks = tracksOf(CAMS, { ms: 2000 }), tr = tracks[2];
    for (let i = 0; i < tr.n; i += 1) { T.swapPose(tr, i); tr.swapped[i] = 0; }
    const grid = T.gridOf(tracks, CAMS), lines = T.sessionLines(tracks, CAMS, grid, T.POSE_JOINTS);
    const found = T.swapPass(tracks, CAMS, lines);
    assert.equal(ones(found[2]).length, tr.n, 'every frame');
    assert.equal(sum(found), tr.n, 'and no other camera\'s');
});

test('CAP-5c: a swap run across a window seam is found on both sides, to the seam\'s frame (each window\'s end is free)', () => {
    const run = [57, 58, 59, 60, 61, 62, 63]; // (camera 2 at 30 fps: 1900 to 2100 ms; the seam at 2000)
    const halves = [[0, 2000], [2000, 4000]].map(([lo, hi]) => {
        const tracks = CAMS.map((cam) => T.readTrack(rowsOf(cam).filter((r) => r.at >= lo && r.at < hi), cam)), tr = tracks[2];
        for (let i = 0; i < tr.n; i += 1) if (run.includes(tr.row[i])) { T.swapPose(tr, i); tr.swapped[i] = 0; }
        const grid = T.gridOf(tracks, CAMS), lines = T.sessionLines(tracks, CAMS, grid, T.POSE_JOINTS);
        const found = T.swapPass(tracks, CAMS, lines);
        return { rows: ones(found[2]).map((i) => tr.row[i]), all: sum(found) };
    });
    assert.deepEqual(halves[0].rows, [57, 58, 59], 'before the seam');
    assert.deepEqual(halves[1].rows, [60, 61, 62, 63], 'after it');
    assert.deepEqual(halves.map((h) => h.all), [3, 4], 'nothing else');
});

test('CAP-5c: with one other view a joint is judged on that pair\'s own line, not the camera\'s line against all (CAP-5b low)', () => {
    // (Three cameras, camera 1 reading nothing: each side joint of camera 2 has camera 0 alone. Doubling the pair's lines quarters the cost
    // as read; doubling the cameras' lines against all changes nothing.)
    const skipBy = { 1: Array.from({ length: T.POSE_N }, (_, j) => j) }, cams = CAMS.slice(0, 3), tracks = tracksOf(cams, { skipBy });
    const grid = T.gridOf(tracks, cams), lines = T.sessionLines(tracks, cams, grid, T.POSE_JOINTS, { pairs: true }), ctx = T.swapCtx(cams);
    const e1 = T.swapCost(tracks, cams, lines, 2, 40, ctx);
    assert.ok(e1.used >= 6 && e1.multi === 0 && e1.c0 > 0, `judged on one other view: ${JSON.stringify(e1)}`);
    for (const g in lines.agree[2]) { lines.agree[2][g] *= 2; lines.agree[0][g] *= 2; }
    near(T.swapCost(tracks, cams, lines, 2, 40, ctx).c0, e1.c0, 1e-9, 'the lines against all: no change');
    for (const g in lines.pair[2][0]) { lines.pair[2][0][g] *= 2; lines.pair[0][2][g] *= 2; }
    near(T.swapCost(tracks, cams, lines, 2, 40, ctx).c0, e1.c0 / 4, 1e-6 * e1.c0, 'the pair\'s lines: a quarter');
});

test('CAP-5c: windows read a camera\'s rows by the next window\'s clock offset, and a long gap is written a slice at a time (CAP-5b lows)', async () => {
    const { cursorOf, seriesWriter } = require('../tools/capture-truth');
    const zlib = require('zlib'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap5c-cursor-')), file = path.join(dir, 'rows.jsonl.gz');
    try {
        fs.writeFileSync(file, zlib.gzipSync(Array.from({ length: 100 }, (_, k) => JSON.stringify({ n: k, at: k * 10, pose: { img: [] }, hands: [] })).join('\n')));
        const cur = cursorOf(file, 0);
        const a = await cur.take(0, 500, 50, 500, 0), b = await cur.take(500, 1000, 0, 1000, 0);
        cur.close();
        assert.deepEqual([a[0].at, a[a.length - 1].at], [50, 540], 'the first window by its own offset');
        assert.deepEqual([b[0].at, b[b.length - 1].at, b.length], [500, 990, 50], 'the second by its own: rows 500-540 kept for it');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const made = [], orig = T.newSeries, lines = { raw: 0, track: 0 };
    T.newSeries = (n) => { made.push(n); return orig(n); };
    try {
        const out = (k) => ({ write: async (text) => { lines[k] += text ? text.trim().split('\n').length : 0; } });
        const w = seriesWriter({ raw: out('raw'), track: out('track') }), grid = { t0: 0, step: 1000 / 60, hz: 60 };
        const part = (k0) => ({ res: { grid, raw: orig(10), track: orig(10) }, keep: { a: 0, b: 10, k0 } });
        await w.add(part(0)); await w.add(part(10 + 9000));
        assert.equal(w.G.n, 9020);
        assert.deepEqual(made, [3600], 'one slice made for a gap of 9000 samples');
        assert.equal(lines.raw, 9020, 'and every sample written');
    } finally { T.newSeries = orig; }
});
