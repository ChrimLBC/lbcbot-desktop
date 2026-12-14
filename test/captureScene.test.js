'use strict';

/* CAP-3: the made-up scenes' maths (tools/captureScene.js: cameras, the projection, the reader-noise model) and the reader's plain parts
   (tools/captureReadLib.js: its id, the session clock, the parts, the bitrate check's comparison and pick). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../tools/captureScene');
const L = require('../tools/captureReadLib');

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);

/** A standing body facing -z (the front camera), hips at y 1, as 33 pose points (legs below, the face above). */
function body(turnDeg = 0) {
    const a = (turnDeg * Math.PI) / 180;
    // (Turning the body by +a about y turns its front from -z toward -x, the person's left, so toward a camera at +a.)
    const rot = ([x, y, z]) => [x * Math.cos(a) + z * Math.sin(a), y, -x * Math.sin(a) + z * Math.cos(a)];
    const p = new Array(33).fill(null).map(() => [0, 1.6, -0.08]);
    p[11] = [-0.2, 1.45, 0]; p[12] = [0.2, 1.45, 0]; // left shoulder on -x (the person faces -z: their left is -x)
    p[13] = [-0.25, 1.2, 0]; p[14] = [0.25, 1.2, 0]; p[15] = [-0.27, 0.98, -0.05]; p[16] = [0.27, 0.98, -0.05];
    for (const [l, r] of [[17, 18], [19, 20], [21, 22]]) { p[l] = [-0.28, 0.93, -0.07]; p[r] = [0.28, 0.93, -0.07]; }
    p[23] = [-0.1, 1.0, 0]; p[24] = [0.1, 1.0, 0];
    for (const [l, r, y] of [[25, 26, 0.55], [27, 28, 0.1], [29, 30, 0.05], [31, 32, 0.02]]) { p[l] = [-0.1, y, 0]; p[r] = [0.1, y, 0]; }
    for (let j = 1; j <= 10; j += 1) p[j] = [(j % 2 ? -1 : 1) * 0.03 * (1 + (j % 3)), 1.62, -0.06];
    return p.map(rot);
}
const hand = (w) => Array.from({ length: 21 }, (_, i) => [w[0] + (i % 5) * 0.01, w[1] - Math.floor(i / 5) * 0.02, w[2] - 0.02]);

test('a camera at yaw +45° stands on the person\'s left and sees their front at 45°', () => {
    const c = S.makeCamera({ k: 1, yawDeg: 45, dist: 1, rise: 0, target: [0, 1.45, 0] }); // (level with the shoulders, where the view angle is taken)
    assert.ok(c.pos[0] < 0 && c.pos[2] < 0, 'left (-x) and in front (-z)');
    near(S.viewAngle(c, body()), 45, 0.5, 'view angle');
    near(S.viewAngle(c, body(45)), 0, 0.5, 'body turned to it');
    // The target is at the picture's centre, and R is a rotation.
    const p = S.project(c, [0, 1.45, 0]);
    near(p[0], c.w / 2, 1e-6, 'u'); near(p[1], c.h / 2, 1e-6, 'v'); near(p[2], 1, 1e-9, 'depth');
    const R = c.R, det = R[0] * (R[4] * R[8] - R[5] * R[7]) - R[1] * (R[3] * R[8] - R[5] * R[6]) + R[2] * (R[3] * R[7] - R[4] * R[6]);
    near(det, 1, 1e-9, 'det R');
});

test('the projection: pinhole sizes, sides in the picture, behind the camera, lens distortion', () => {
    const c = S.makeCamera({ k: 0, yawDeg: 0, dist: 2, rise: 0, target: [0, 1, 0], hfovDeg: 90, w: 1000, h: 500 });
    near(c.K.fx, 500, 1e-9, 'fx from a 90° field over 1000 px');
    // 1 m to the person's left (-x) at 2 m: the front camera sees it on the picture's right (u > cx), at fx·0.5 off centre.
    const p = S.project(c, [-1, 1, 0]);
    near(p[0], 500 + 250, 1e-6, 'u'); near(p[1], 250, 1e-6, 'v');
    // Up in the world is up in the picture (v smaller).
    assert.ok(S.project(c, [0, 1.5, 0])[1] < 250);
    assert.equal(S.project(c, [0, 1, -3]), null, 'behind the camera');
    assert.equal(S.inPicture(c, [1000, 10, 1]), false);
    const d = S.makeCamera({ k: 0, yawDeg: 0, dist: 2, rise: 0, target: [0, 1, 0], hfovDeg: 90, w: 1000, h: 500, k1: -0.1 });
    const q = S.project(d, [-1, 1, 0]);
    near(q[0], 500 + 500 * 0.5 * (1 - 0.1 * 0.25), 1e-6, 'barrel distortion pulls it in');
    // Normalised ↔ pixels (MediaPipe's 0..1 ↔ OpenCV's whole-number centres).
    const [u, v] = S.toPx(...S.toNorm(12.25, 7.5, 640, 360), 640, 360);
    near(u, 12.25, 1e-9, 'u back'); near(v, 7.5, 1e-9, 'v back');
    near(S.toPx(0.5, 0.5, 640, 360)[0], 319.5, 1e-9, 'the middle');
});

test('the truth track: linear between samples, a missing point stays missing, out of range is null', () => {
    const track = { hz: 10, t0: 0, samples: [{ pose: [[0, 0, 0], null], hands: { l: null, r: null } }, { pose: [[1, 2, 3], [5, 5, 5]], hands: { l: null, r: null } }] };
    const T = S.truthAt(track, 25);
    assert.deepEqual(T.pose[0].map((x) => Math.round(x * 100) / 100), [0.25, 0.5, 0.75]);
    assert.equal(T.pose[1], null);
    assert.equal(S.truthAt(track, 101), null);
    assert.equal(S.truthAt(track, -1), null);
});

/** Readings made by a noise model, scored against their own truth: the fit gives the model back. */
function roundTrip(model, frames = 2400, turn = (i) => 0) {
    const cam = S.makeCamera({ k: 0, yawDeg: 0, dist: 1.2, rise: 0.1, target: [0, 1.3, 0] });
    const samples = [];
    for (let i = 0; i < frames; i += 1) { const p = body(turn(i)); samples.push({ pose: p, hands: { l: hand(p[15]), r: hand(p[16]) } }); }
    const truth = { track: { hz: 30, t0: 0, samples } };
    const N = S.makeNoise(model, 5);
    const out = [], exposure = new Map();
    for (let i = 0; i < frames; i += 1) {
        const e = (i * 1000) / 30;
        exposure.set(i, e);
        const rd = S.paperReading(cam, S.truthAt(truth.track, e), N);
        out.push({ row: i, w: cam.w, h: cam.h, pose: rd.pose, hands: rd.hands });
    }
    return S.fitNoise([S.scoreCamera(truth, cam, out, exposure)]);
}
const flat = (p) => S.ANGLE_BINS.slice(1).map(() => ({ n: 1, p }));
function modelOf({ jit = 0.004, bias = 0.002, miss = 0.1, stay = 0.8, misread = 0, swap = 0 } = {}) {
    const g = { jitM: [jit, jit], biasM: [bias, bias], missByAngle: flat(miss), missStay: stay, misread };
    return { groups: Object.fromEntries(S.GROUPS.map((k) => [k, g])), swaps: { byAngle: flat(swap), stay: 0.9 }, handLabelPicture: 1 };
}

test('the noise model fitted from readings the model made gives its jitter, bias, misses and runs back', () => {
    const m = roundTrip(modelOf({ jit: 0.004, bias: 0.003, miss: 0.1, stay: 0.8 }));
    const w = m.groups.wrist, h = m.groups.hand;
    near(w.jitM[0], 0.004, 0.0006, 'wrist jitter (m)');
    near(h.jitM[1], 0.004, 0.0006, 'hand jitter (m)');
    near(h.biasM[0], 0.003, 0.0012, 'hand bias across 42 points (m)');
    near(w.missByAngle[0].p, 0.1, 0.03, 'wrist misses at 0-20°');
    near(h.missByAngle[0].p, 0.1, 0.015, 'hand point misses');
    near(h.missStay, 0.8, 0.05, 'a miss is followed by a miss');
    near(w.hitRate + w.missByAngle[0].p, 1, 1e-3, 'no misreads: every point read is a hit');
});

test('misses that grow with the angle come back by angle bin; swaps are counted', () => {
    const model = modelOf({ miss: 0 });
    for (const k of S.GROUPS) model.groups[k] = { ...model.groups[k], missByAngle: S.ANGLE_BINS.slice(1).map((_, b) => ({ n: 1, p: [0.02, 0.05, 0.1, 0.2, 0.4, 0.6][b] })), missStay: 0.5 };
    model.swaps = { byAngle: S.ANGLE_BINS.slice(1).map(() => ({ n: 1, p: 0.05 })), stay: 0.9 };
    // The body turns from 0° to 80° away from the camera over the run.
    const m = roundTrip(model, 3000, (i) => -(i / 3000) * 80);
    const e = m.groups.elbow.missByAngle;
    for (let b = 0; b < 4; b += 1) if (e[b].n > 200 && e[b + 1].n > 200) assert.ok(e[b + 1].p >= e[b].p - 0.02, `bin ${b + 1} misses no fewer (${e[b].p} → ${e[b + 1].p})`);
    near(m.groups.elbow.missByAngle[0].p, 0.02, 0.03, 'near square on');
    const sw = m.swaps.byAngle.reduce((a, x) => a + (x.p || 0) * x.n, 0) / m.swaps.byAngle.reduce((a, x) => a + x.n, 0);
    near(sw, 0.05, 0.04, 'side swaps a frame');
});

test('a paper reading is in the reader\'s format: 33 pose points (x, y, z, visibility, presence), world about the hips, hands of 21', () => {
    const cam = S.makeCamera({ k: 0, yawDeg: 0, dist: 1.2, target: [0, 1.3, 0] });
    const p = body();
    const rd = S.paperReading(cam, { pose: p, hands: { l: hand(p[15]), r: null } }, S.makeNoise(modelOf({ jit: 0, bias: 0, miss: 0 }), 1));
    assert.equal(rd.pose.img.length, 33); assert.equal(rd.pose.img[0].length, 5);
    assert.equal(rd.pose.world.length, 33); assert.equal(rd.hands.length, 1); assert.equal(rd.hands[0].img.length, 21);
    // No noise: the points are the projection, the hips' middle is the world's origin.
    const q = S.project(cam, p[13]);
    const [u, v] = S.toPx(rd.pose.img[13][0], rd.pose.img[13][1], cam.w, cam.h);
    near(u, q[0], 1e-6, 'u'); near(v, q[1], 1e-6, 'v');
    const hipMid = [(rd.pose.world[23][0] + rd.pose.world[24][0]) / 2, (rd.pose.world[23][2] + rd.pose.world[24][2]) / 2];
    near(hipMid[0], 0, 1e-9, 'hips x'); near(hipMid[1], 0, 1e-9, 'hips z');
    assert.equal(rd.hands[0].label, 'Right', 'his left hand carries the picture label MediaPipe gives it');
});

test('the noise model applied: a miss share holds over a long run and the draws repeat with the seed', () => {
    const model = modelOf({ miss: 0.3, stay: 0.9 });
    const a = S.makeNoise(model, 9), b = S.makeNoise(model, 9);
    let miss = 0;
    for (let i = 0; i < 40000; i += 1) {
        const x = a.noise('p13', 'elbow', 5), y = b.noise('p13', 'elbow', 5);
        assert.equal(x.dx, y.dx);
        if (x.miss) miss += 1;
    }
    near(miss / 40000, 0.3, 0.03, 'miss share');
    // (A high share with short runs: the runs are held longer, so the share still holds.)
    const c = S.makeNoise(modelOf({ miss: 0.8, stay: 0.6 }), 3);
    let high = 0;
    for (let i = 0; i < 40000; i += 1) if (c.noise('p15', 'wrist', 5).miss) high += 1;
    near(high / 40000, 0.8, 0.03, 'a high miss share');
    assert.equal(S.rateAt([{ p: null }, { p: 0.2 }, { p: null }], 0), 0.2, 'an empty bin takes its nearest');
});

/* ---- The reader's plain parts ----------------------------------------------------------------------------------------------------- */

test('the reader id names the build and the settings; a later reader never gets the same folder', () => {
    const a = L.readerId({ source: '004fbe60aa', mediapipe: '1.2.3', modelsSha: 'x', delegate: 'CPU' });
    assert.match(a, /^r1-fe004fbe60-mp1\.2\.3-cpu-[0-9a-f]{8}$/);
    assert.notEqual(a, L.readerId({ source: '004fbe60aa', mediapipe: '1.2.3', modelsSha: 'y', delegate: 'CPU' }));
    assert.notEqual(a, L.readerId({ source: '004fbe60aa', mediapipe: '1.2.3', modelsSha: 'x', delegate: 'GPU' }));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capread-'));
    try {
        const out = L.makeReadDir(dir, a);
        assert.equal(fs.statSync(out).mode & 0o777, 0o700);
        assert.throws(() => L.makeReadDir(dir, a), { code: 'EEXIST' });
        assert.throws(() => L.makeReadDir(dir, '../x'), /not a reader id/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('session times: camera time plus the least wait over each run of camera time; a reopened camera starts again', () => {
    const rows = [{ ts: 1e6, inHand: 50 }, { ts: 1.033e6, inHand: 81 }, { ts: 1.066e6, inHand: 120 }, { ts: 5e5, inHand: 900 }, { ts: 5.33e5, inHand: 935 }, { ts: 6e5, inHand: NaN }];
    const t = L.sessionTimes(rows);
    near(t[0].session, 1000 - 952, 1e-9, 'the least wait (the second row) sets the offset');
    assert.deepEqual(t.slice(0, 3).map((x) => Math.round(x.wait * 1000) / 1000), [2, 0, 6]);
    near(t[3].session, 500 + 400, 1e-9, 'the reopened run has its own offset');
    assert.equal(t[5], null);
});

test('the parts start at keyframes and warm up from a keyframe at least WARM_S before', () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ n: i, ts: i * 33333, key: i % 30 === 0, size: 10, dropped: false }));
    const parts = L.splitRows(rows, 3, 2);
    assert.deepEqual(parts.map((p) => p.from), [0, 120, 210]);
    assert.equal(parts[2].to, 300);
    assert.equal(parts[0].warm, 0);
    assert.ok(rows[parts[1].from].ts - rows[parts[1].warm].ts >= 2e6 && rows[parts[1].warm].key);
    // (Every row read exactly once.)
    assert.equal(parts.reduce((a, p) => a + p.to - p.from, 0), 300);
});

test('--at: a window from the last keyframe at or before that session time, so it decodes from its first frame', () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ n: i * 2, ts: i * 33333, inHand: 5000 + i * 33.3, key: i % 30 === 0, size: 10, dropped: 0 }));
    assert.equal(L.rowsFrom(rows, 0)[0].n, 0);
    const at = L.rowsFrom(rows, 4.5); // (4.5 s in: frame 135; keys every 30 frames, so 120)
    assert.equal(at[0].n, 240);
    assert.ok(at[0].key && at.length === 180 && at[at.length - 1] === rows[299]);
    assert.equal(L.rowsFrom(rows, 3.996)[0].n, 240, 'a keyframe exactly at the time is the start');
    assert.equal(L.rowsFrom(rows, 3.99)[0].n, 180);
    assert.equal(L.rowsFrom(rows.slice(5), 0.1), null, 'no keyframe at or before it');
    assert.equal(L.rowsFrom(rows, -1), null);
    assert.equal(L.rowsFrom(rows, 9.95)[0].n, 540, 'the last frame\'s time is still in');
    assert.equal(L.rowsFrom(rows, 9.96), null, 'past the camera\'s last frame');
    assert.equal(L.rowsFrom(rows, Number('x')), null);
    assert.equal(L.rowsFrom([], 0), null);
});

test('the bitrate check compares the joints both see and picks the lowest rate under the line on every source', () => {
    const rec = (dx) => {
        const p = new Float32Array(33 * 5 + 33 * 3);
        for (let i = 0; i < 33; i += 1) { p[i * 5] = 0.5 + dx; p[i * 5 + 1] = 0.5; p[i * 5 + 3] = i === 3 ? 0.1 : 0.9; }
        return { p, h: null };
    };
    const d = L.jointDistances(L.jointsOf(rec(0), 1000, 1000), L.jointsOf(rec(0.001), 1000, 1000));
    assert.equal(d.length, L.POSE_COMPARED - 1, 'a point one side can\'t see is left out');
    near(d[0], 1, 1e-3, 'px');
    assert.equal(L.quantile([3, 1, 2, 4], 0.5), 2);
    const res = [{ bitrate: 5e6, p50: 0.4, p99: 3 }, { bitrate: 10e6, p50: 0.2, p99: 1.5 }, { bitrate: 20e6, p50: 0.1, p99: 0.9 },
        { bitrate: 10e6, p50: 0.25, p99: 2.5 }, { bitrate: 20e6, p50: 0.1, p99: 1 }];
    assert.equal(L.pickBitrate(res), 20e6, 'the 10 Mbps fails on the second source');
    assert.equal(L.pickBitrate([{ bitrate: 5e6, p50: null, p99: null }]), null);
});
