'use strict';

/* CAP-9a1: the training-set builder's maths from hand-worked cases (tools/captureTrain.js): a point in a camera's frame, a projected
   virtual camera with roll, the mirror's maps, proportions that keep the angles, the leak check, and the stop's refusal. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../tools/captureScene');
const C = require('../tools/captureTrain');

const near = (a, b, eps = 1e-9) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${i}: ${v} vs ${b[i]}`));
const angle = (a, b) => Math.atan2(Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
const sub = (a, b) => a.map((v, i) => v - b[i]);

test('a point turned into a camera\'s frame', () => {
    // A camera 2 m in front of the origin (at z = -2, the person's side), looking at it: its x is the world's -x, y the world's -y.
    const cam = C.virtualCamera({ yawDeg: 0, dist: 2, rise: 0, target: [0, 0, 0], hfovDeg: 90, w: 200, h: 100 });
    near(cam.pos, [0, 0, -2]);
    near(C.toFrame(cam, [0.5, 1, 0]), [-0.5, -1, 2]);
    // A session's calib: front axes → camera k, R row-major or nested.
    near(C.toFrame({ R: [[0, 0, 1], [0, 1, 0], [-1, 0, 0]], t: [0.1, 0, 0.5] }, [1, 2, 3]), [3.1, 2, -0.5]);
});

test('a projected virtual camera, with roll', () => {
    // fx = (200 / 2) / tan(45°) = 100: u = 100 · (-0.5 / 2) + 100 = 75, v = 100 · (-1 / 2) + 50 = 0.
    const flat = C.virtualCamera({ yawDeg: 0, dist: 2, rise: 0, target: [0, 0, 0], hfovDeg: 90, w: 200, h: 100 });
    near(S.project(flat, [0.5, 1, 0]), [75, 0, 2]);
    // Rolled 90°: the camera point (-0.5, -1) turns to (1, -0.5): u = 100 · 0.5 + 100 = 150, v = 100 · -0.25 + 50 = 25; the centre stays.
    const rolled = C.virtualCamera({ yawDeg: 0, dist: 2, rise: 0, target: [0, 0, 0], hfovDeg: 90, w: 200, h: 100, rollDeg: 90 });
    near(S.project(rolled, [0.5, 1, 0]), [150, 25, 2]);
    near(rolled.pos, [0, 0, -2]);
    const R = rolled.R, c = [-(R[0] * rolled.t[0] + R[3] * rolled.t[1] + R[6] * rolled.t[2]), -(R[1] * rolled.t[0] + R[4] * rolled.t[1] + R[7] * rolled.t[2]), -(R[2] * rolled.t[0] + R[5] * rolled.t[1] + R[8] * rolled.t[2])];
    near(c, [0, 0, -2]);
});

/** A small person: shoulders, elbows, wrists, hips, a nose and two flat hands, in a camera's frame (OpenCV: x right, y down, z ahead). */
function person() {
    const pose = Array(33).fill(null);
    Object.assign(pose, { 0: [0.02, -0.25, 1.9], 11: [-0.2, 0, 2], 12: [0.2, 0, 2.05], 13: [-0.3, 0.25, 1.9], 14: [0.35, 0.2, 2.1], 15: [-0.1, 0.4, 1.7], 16: [0.3, 0.45, 1.95],
        23: [-0.12, 0.5, 2], 24: [0.12, 0.5, 2.02] });
    const hand = (w, d, a) => Array.from({ length: 21 }, (_, i) => [w[0] + d[0] * (i % 5) * 0.02 + a[0] * Math.floor(i / 5) * 0.02, w[1] + d[1] * (i % 5) * 0.02 + a[1] * Math.floor(i / 5) * 0.02, w[2] + 0.01 * (i % 3)]);
    return { pose, hands: { l: hand(pose[15], [1, 0], [0, 1]), r: hand(pose[16], [-1, 0.2], [0.1, 1]) } };
}
const mirrorTruth = (T) => ({ pose: T.pose.map((_, j) => (T.pose[S.PARTNER[j]] ? [-T.pose[S.PARTNER[j]][0], T.pose[S.PARTNER[j]][1], T.pose[S.PARTNER[j]][2]] : null)),
    hands: { l: T.hands.r.map((p) => [-p[0], p[1], p[2]]), r: T.hands.l.map((p) => [-p[0], p[1], p[2]]) } });

test('a mirror swaps left and right: targets', () => {
    const T = person(), maps = C.mirrorMaps();
    const a = C.targetsOf(T), b = C.targetsOf(mirrorTruth(T));
    const mapped = C.applyMap(Array.from(a.y), maps.target);
    near(mapped, Array.from(b.y), 1e-6);
    assert.deepEqual(C.applyMap(Array.from(a.m), { perm: maps.target.perm, sign: maps.target.perm.map(() => 1) }), Array.from(b.m));
    // By hand: the left shoulder's x in body units is (-0.2 - 0) / |(0.4, 0, 0.05)|; mirrored it is the right shoulder's, negated.
    const i = C.TARGETS.indexOf('shl.x'), sw = Math.hypot(0.4, 0, 0.05);
    assert.ok(Math.abs(a.y[i] - -0.2 / sw) < 1e-6);
    assert.ok(Math.abs(b.y[C.TARGETS.indexOf('shr.x')] - 0.2 / sw) < 1e-6);
    assert.equal(C.partnerName('p13.x'), 'p14.x');
    assert.equal(C.partnerName('hl7.y'), 'hr7.y');
    assert.equal(C.partnerName('bnl.w'), 'bnr.w');
});

test('a mirror swaps left and right: the input', () => {
    // A reading of the person in a 2:1 picture; its mirror image read the same way: the picture flipped (x → 1 - x), each point's partner.
    const T = person(), w = 200, h = 100;
    const pic = (p) => [(100 * p[0]) / p[2] / w + 0.5, (100 * p[1]) / p[2] / h + 0.5];
    const reading = (P, hands) => ({ pose: { img: Array.from({ length: 33 }, (_, j) => (P[j] ? [...pic(P[j]), 0, 0.9, 0.95] : [0.5, 0.5, 0, 0.01, 0.01])), world: P.map((p) => p || [0, 0, 0]) },
        hands: hands.map(([H, score]) => ({ img: H.map((p) => [...pic(p), 0]), score })) });
    const M = mirrorTruth(T);
    // (Each physical hand keeps its score: the mirror's left hand is the original's right.)
    const x = C.makeFeaturizer()(reading(T.pose, [[T.hands.r, 0.8], [T.hands.l, 0.7]]), w, h, 0), y = C.makeFeaturizer()(reading(M.pose, [[M.hands.l, 0.8], [M.hands.r, 0.7]]), w, h, 0);
    // (The flipped picture of a camera-frame point is exactly the point mirrored: x/z → -x/z about the centre.)
    near(C.applyMap(Array.from(x), C.mirrorMaps().input), Array.from(y), 1e-5);
    // The hand by the left wrist went to the left side whatever its order: hl0 is the left wrist's place in body units.
    const at = (n) => C.LAYOUT.indexOf(n);
    assert.equal(x[at('hl.on')], 1); assert.ok(Math.abs(x[at('hl.score')] - 0.7) < 1e-6);
    assert.ok(Math.abs(x[at('hl0.x')] - x[at('p15.x')]) < 1e-6);
});

test('a proportion change keeps the angles', () => {
    const T = person(), f = { shoulders: 1.1, hips: 0.9, torso: 1.15, upper: 0.85, fore: 1.12, hand: 0.9, head: 1.05 };
    const P = C.proportioned(T, f);
    // Each bone keeps its direction and scales by its factor: the upper arm by 0.85, the forearm by 1.12.
    for (const [a, b, k] of [[11, 13, 'upper'], [13, 15, 'fore'], [12, 14, 'upper'], [14, 16, 'fore']]) {
        const u = sub(T.pose[b], T.pose[a]), v = sub(P.pose[b], P.pose[a]);
        assert.ok(angle(u, v) < 1e-9);
        assert.ok(Math.abs(Math.hypot(...v) / Math.hypot(...u) - f[k]) < 1e-9);
    }
    // So the elbow's bend is kept: by hand, the left upper arm (-0.1, 0.25, -0.1) and forearm (0.2, 0.15, -0.2).
    const bend = (Q) => angle(sub(Q.pose[13], Q.pose[11]), sub(Q.pose[15], Q.pose[13]));
    assert.ok(Math.abs(bend(T) - Math.acos((-0.02 + 0.0375 + 0.02) / Math.hypot(-0.1, 0.25, -0.1) / Math.hypot(0.2, 0.15, -0.2))) < 1e-9);
    assert.ok(Math.abs(bend(P) - bend(T)) < 1e-9);
    // The shoulders' width by 1.1, the hand's points by 0.9 about its wrist, which follows the forearm.
    assert.ok(Math.abs(Math.hypot(...sub(P.pose[11], P.pose[12])) / Math.hypot(...sub(T.pose[11], T.pose[12])) - 1.1) < 1e-9);
    near(sub(P.hands.l[7], P.hands.l[0]), sub(T.hands.l[7], T.hands.l[0]).map((v) => v * 0.9));
    near(P.hands.l[0], P.pose[15]);
    // The targets' bend normals and sines are the same before and after.
    const a = C.targetsOf(T), b = C.targetsOf(P);
    for (const n of ['bnl.x', 'bnl.y', 'bnl.z', 'bnl.w', 'bnr.w', 'hdl.x', 'pnr.z']) assert.ok(Math.abs(a.y[C.TARGETS.indexOf(n)] - b.y[C.TARGETS.indexOf(n)]) < 1e-6, n);
});

/** A two-source set: a training scene and a held one, with their streams. */
function smallSet(over = {}) {
    return {
        split: { heldYaw: [35, 55] },
        sources: [
            { id: 'a', dir: '/s/a', kind: 'rendered', role: 'train', motionIds: ['moves:Run', 'moves:Jump'], prints: ['p1', 'p2'] },
            { id: 'b', dir: '/s/b', kind: 'rendered', role: 'held', motionIds: ['moves:Wave'], prints: ['p3'] },
            ...(over.sources || []),
        ],
        streams: [
            { id: 'a/cam0', source: 'a', role: 'train', camera: { kind: 'real', k: 0, yawDeg: 0 } },
            { id: 'a/cam2', source: 'a', role: 'heldcam', camera: { kind: 'real', k: 2, yawDeg: -45 } },
            { id: 'a/v0', source: 'a', role: 'train', camera: { kind: 'virtual', k: 100, yawDeg: 62 } },
            { id: 'b/cam0', source: 'b', role: 'held', camera: { kind: 'real', k: 0, yawDeg: 0 } },
            ...(over.streams || []),
        ],
    };
}

test('the leak check', () => {
    assert.equal(C.leakCheck(smallSet()).ok, true);
    const fails = (set) => C.leakCheck(set).checks.filter((c) => !c.ok).map((c) => c.name);
    // A held move named in training; a held half-second in a training scene under another name; the held scene trained on.
    const s1 = smallSet(); s1.sources[0].motionIds.push('moves:Wave');
    assert.deepEqual(fails(s1), ['moves']);
    const s2 = smallSet(); s2.sources[0].prints.push('p3');
    assert.deepEqual(fails(s2), ['motion']);
    assert.deepEqual(fails(smallSet({ sources: [{ id: 'b2', dir: '/s/b', kind: 'rendered', role: 'train', motionIds: [], prints: [] }] })), ['scene']);
    // A training stream from a held angle (a virtual camera at 40°, or the mirror side at -50°); a held scene's frames in training.
    assert.deepEqual(fails(smallSet({ streams: [{ id: 'a/v1', source: 'a', role: 'train', camera: { kind: 'virtual', k: 101, yawDeg: 40 } }] })), ['camera']);
    assert.deepEqual(fails(smallSet({ streams: [{ id: 'a/v2', source: 'a', role: 'train', camera: { kind: 'virtual', k: 102, yawDeg: -50 } }] })), ['camera']);
    assert.deepEqual(fails(smallSet({ streams: [{ id: 'b/v0', source: 'b', role: 'train', camera: { kind: 'virtual', k: 100, yawDeg: 0 } }] })), ['streams']);
    // A training scene's front camera called held-by-camera: its role isn't its source's and its angle isn't held.
    assert.deepEqual(fails(smallSet({ streams: [{ id: 'a/cam1', source: 'a', role: 'heldcam', camera: { kind: 'real', k: 1, yawDeg: 20 } }] })), ['streams']);
    // Motion prints: the same half-second under two names is one print; a still pose makes none.
    const still = { hz: 4, samples: Array.from({ length: 4 }, () => person()) }, moving = { hz: 4, samples: [0, 1, 2, 3].map((i) => { const p = person(); p.pose[15] = [-0.1, 0.4 + 0.05 * i, 1.7]; return p; }) };
    assert.equal(C.motionPrints(still).size, 0);
    assert.equal(C.motionPrints(moving).size, 2);
    assert.deepEqual([...C.motionPrints(moving)], [...C.motionPrints(JSON.parse(JSON.stringify(moving)))]);
});

test('the stop: training refuses any source that isn\'t rendered unless the clear allows it', () => {
    const src = (kind) => ({ id: kind, kind });
    assert.equal(C.trainable([src('rendered')], null).ok, true);
    assert.deepEqual(C.trainable([src('rendered'), src('session')], null).refused, [{ id: 'session', kind: 'session' }]);
    // The kinds: his three scenes and anything made from a record are records; a paper scene of render-1's or the library's motion is rendered.
    const noise = { from: { scene: 'scene-render-1', source: 'render' } };
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'scene truth', scene: 'render' }, noise }, 'paper-moves-4cam'), 'rendered');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'scene truth', scene: 'moves' }, noise }, 'moves-train-4cam'), 'rendered');
    // A paper scene of rendered motion read through noise fitted on a session or on his scene: not rendered.
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'scene truth', scene: 'moves' }, noise: { from: { cap5: 't2-x' } } }, 'm'), 'unknown');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'scene truth', scene: 'moves' }, noise: { from: { scene: 'paper-hard-4cam', source: 'render' } } }, 'm'), 'unknown');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'render', motion: null }, 'render-1'), 'rendered');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'v1 record (local only)' } }, 'x'), 'record');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'scene truth', scene: 'render' } }, 'paper-clip1-4cam'), 'record');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'paper', motion: { kind: 'scene truth', scene: 'paper' } }, 'x'), 'unknown');
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth3d' }, 'x'), 'unknown');
    // The clear file: only the coordinator's (a) or (c) that allows sessions opens sessions; (b) is rendered only; records never.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap9-')), file = path.join(dir, 'train-clear.json');
    try {
        assert.equal(C.clearOf(file), null);
        fs.writeFileSync(file, JSON.stringify({ kind: C.CLEAR_KIND, clear: 'b', allow: ['session'], by: 'coordinator' }));
        assert.equal(C.trainable([src('session')], C.clearOf(file)).ok, false);
        fs.writeFileSync(file, JSON.stringify({ kind: C.CLEAR_KIND, clear: 'a', allow: ['session'], by: 'coordinator' }));
        assert.equal(C.trainable([src('session')], C.clearOf(file)).ok, true);
        assert.equal(C.trainable([src('record')], C.clearOf(file)).ok, false);
        assert.equal(C.trainable([src('unknown')], C.clearOf(file)).ok, false);
        fs.writeFileSync(file, '{"kind":"something else","clear":"a","allow":["session"]}');
        assert.equal(C.trainable([src('session')], C.clearOf(file)).ok, false);
        // A noise file's origin is the scene above it: none here, so it is no rendered scene's.
        fs.writeFileSync(path.join(dir, 'noise.json'), '{}');
        assert.equal(C.noiseOrigin(path.join(dir, 'noise.json')).kind, 'unknown');
        // The builder refuses a session in a training role before it reads anything.
        assert.throws(() => C.buildSet({ name: 'x', out: path.join(dir, 'out'), sources: [{ dir, role: 'train', kind: 'session', truth: 't', calib: 'c', run: 'r' }] }), /refused: training on .*\(session\)/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---- CAP-9b1 ---------------------------------------------------------------------------------------------------------------------- */

/** A person facing the camera (OpenCV frame: the left shoulder at +x, up is -y, the chest faces -z), with a face. */
function facing(arms) {
    const pose = Array(33).fill(null);
    Object.assign(pose, { 0: [0, -0.3, 1.9], 7: [0.08, -0.3, 2], 8: [-0.08, -0.3, 2], 9: [0.03, -0.25, 1.92], 10: [-0.03, -0.25, 1.92],
        11: [0.2, 0, 2], 12: [-0.2, 0, 2], 23: [0.1, 0.5, 2], 24: [-0.1, 0.5, 2] }, arms);
    return { pose, hands: { l: null, r: null } };
}
const tOf = (T, name) => { const t = C.targetsOf(T), i = C.TARGETS.indexOf(name); return [t.y[i], t.m[i]]; };
const vOf = (T, name) => { const t = C.targetsOf(T), i = C.TARGETS.indexOf(name); return Array.from(t.y.slice(i, i + 3)); };

test('CAP-9b1: the chest-frame directions of a hand-worked pose', () => {
    // (Left arm straight out to his left; right upper arm down, its forearm toward the camera: his forward.)
    const T = facing({ 13: [0.5, 0, 2], 15: [0.8, 0, 2], 14: [-0.2, 0.3, 2], 16: [-0.2, 0.3, 1.7] });
    near(vOf(T, 'dul.x'), [1, 0, 0]); near(vOf(T, 'dfl.x'), [1, 0, 0]); near(vOf(T, 'dur.x'), [0, -1, 0]); near(vOf(T, 'dfr.x'), [0, 0, 1]);
});

test('CAP-9b1: a planted cross gives its order, and the mirror flips it', () => {
    const cross = (zl, zr) => facing({ 13: [0.25, 0.2, zl], 15: [-0.2, 0.4, zl], 14: [-0.25, 0.2, zr], 16: [0.2, 0.4, zr] });
    assert.deepEqual(tOf(cross(1.7, 1.8), 'xc.on'), [1, 1]);
    assert.deepEqual(tOf(cross(1.7, 1.8), 'xc.front'), [1, 1]); // (the left forearm nearer the camera: in front)
    assert.deepEqual(tOf(cross(1.8, 1.7), 'xc.front'), [-1, 1]);
    assert.equal(tOf(mirrorTruth({ ...cross(1.7, 1.8), hands: { l: [], r: [] } }), 'xc.front')[0], -1);
    // (Uncrossed: the wrists on their own sides.)
    assert.deepEqual(tOf(facing({ 13: [0.3, 0.2, 2], 15: [0.3, 0.4, 1.8], 14: [-0.3, 0.2, 2], 16: [-0.3, 0.4, 1.8] }), 'xc.on'), [0, 1]);
});

test('CAP-9b1: contacts: the left hand at the far (right) ear and nothing else', () => {
    const T = facing({ 13: [0.25, 0.1, 2], 15: [-0.1, -0.3, 2], 14: [-0.3, 0.2, 2], 16: [-0.3, 0.45, 1.9] });
    const on = C.CONTACTS.filter((k) => tOf(T, `ctl.${k}`)[0] === 1);
    assert.deepEqual(on, ['fear']);
    assert.deepEqual(C.CONTACTS.filter((k) => tOf(T, `ctr.${k}`)[0] === 1), []);
    // (Without the face: masked.)
    const noFace = facing({ 13: [0.25, 0.1, 2], 15: [-0.1, -0.3, 2], 14: [-0.3, 0.2, 2], 16: [-0.3, 0.45, 1.9] });
    noFace.pose[7] = null;
    assert.equal(tOf(noFace, 'ctl.fear')[1], 0);
});

test('CAP-9b1: a render of library moves shares their ids with the paper scenes (motion.group)', () => {
    const moves = [{ name: 'jab' }];
    assert.deepEqual(C.motionIds({ source: 'render', motion: { kind: 'library moves (rendered)', group: 'moves' }, moves }), ['moves:jab']);
    assert.deepEqual(C.motionIds({ source: 'render', moves }), ['render:jab']);
    assert.equal(C.kindOf({ kind: 'lbcbot-capture-truth', source: 'render', motion: { kind: 'library moves (rendered)', group: 'moves', source: 'moves' } }, 'cap9b1-moves-train'), 'rendered');
});

test('CAP-9b1: real-reader rows keep the leak check: a held move rendered for training, or a real camera in the held band', () => {
    const set = (trainIds, yaw) => ({ split: { heldYaw: [35, 55] },
        sources: [{ id: 'tr', dir: '/a', role: 'train', motionIds: trainIds, prints: [] }, { id: 'he', dir: '/b', role: 'held', motionIds: ['moves:jab'], prints: [] }],
        streams: [{ id: 'tr/cam0', source: 'tr', role: 'train', camera: { kind: 'real', k: 0, yawDeg: yaw } }, { id: 'he/cam0', source: 'he', role: 'held', camera: { kind: 'real', k: 0, yawDeg: 0 } }] });
    assert.equal(C.leakCheck(set(['moves:kick'], 20)).ok, true);
    const moved = C.leakCheck(set(['moves:jab'], 20));
    assert.equal(moved.ok, false); assert.equal(moved.checks.find((c) => c.name === 'moves').ok, false);
    assert.equal(C.leakCheck(set(['moves:kick'], -45)).checks.find((c) => c.name === 'camera').ok, false);
});

test('CAP-9b1: noiseOrigin needs the folder and the model\'s own from to agree', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap9b1-'));
    const mk = (scene, truth, from) => {
        const d = path.join(root, scene); fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, 'truth.json'), JSON.stringify(truth));
        const f = path.join(d, 'noise.json'); fs.writeFileSync(f, JSON.stringify({ kind: 'lbcbot-capture-noise', model: { from } }));
        return C.noiseOrigin(f);
    };
    const R = { kind: 'lbcbot-capture-truth', source: 'render' };
    assert.equal(mk('render-x', R, { scene: 'render-x', source: 'render' }).kind, 'rendered');
    assert.equal(mk('render-y', R, { scene: 'paper-clip1-4cam', source: 'render' }).kind, 'unknown'); // (his model copied in)
    assert.equal(mk('render-z', R, { scene: 'render-x', source: 'render' }).kind, 'unknown'); // (another render's model)
    assert.equal(mk('render-w', R, { scene: 'render-w', source: 'session' }).kind, 'unknown');
    assert.equal(mk('paper-clip2-4cam', R, { scene: 'paper-clip2-4cam', source: 'render' }).kind, 'record');
    // (CAP-5's own noise.json, in <scene>/truth/<id>/: its from is that truth's id, and the truth's meta names this scene.)
    const cap5 = (scene, id, meta, from = id) => {
        const d = path.join(root, scene), t = path.join(d, 'truth', id); fs.mkdirSync(t, { recursive: true });
        fs.writeFileSync(path.join(d, 'truth.json'), JSON.stringify(R)); fs.writeFileSync(path.join(t, 'meta.json'), JSON.stringify(meta));
        const f = path.join(t, 'noise.json'); fs.writeFileSync(f, JSON.stringify({ kind: 'lbcbot-capture-noise', from, model: {} }));
        return C.noiseOrigin(f).kind;
    };
    assert.equal(cap5('render-5', 't2-a', { id: 't2-a', session: 'render-5' }), 'rendered');
    assert.equal(cap5('render-6', 't2-b', { id: 't2-b', session: 'paper-hard-4cam' }), 'unknown'); // (his truth folder copied in)
    assert.equal(cap5('render-7', 't2-c', { id: 't2-c', session: 'render-7' }, 't2-x'), 'unknown'); // (from names another truth)
    fs.rmSync(root, { recursive: true });
});

test('CAP-9b1: buildSet refuses training rows shaped by a noise model not fitted on a render', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap9b1-')), d = path.join(root, 'scene-a');
    fs.mkdirSync(path.join(d, 'read', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(d, 'truth.json'), JSON.stringify({ kind: 'lbcbot-capture-truth', source: 'render', cameras: [], moves: [], track: { hz: 30, t0: 0, samples: [] } }));
    const spec = { name: 'refuse', out: path.join(root, 'out'), sources: [{ dir: d, role: 'train' }] };
    assert.throws(() => C.buildSet({ ...spec, noiseOrigin: { kind: 'unknown' } }), /noise model/);
    assert.throws(() => C.buildSet({ ...spec, noiseOrigin: null }), /noise model/);
    fs.rmSync(root, { recursive: true });
});

test('CAP-9b1: an unread shoulder doesn\'t set the origin: the last read one is held a second, then no row', () => {
    const P = Array.from({ length: 33 }, (_, j) => [0.3 + 0.01 * j, 0.2 + 0.015 * j, 0, 0.9, 0.95]);
    P[11] = [0.6, 0.5, 0, 0.9, 0.95]; P[12] = [0.4, 0.5, 0, 0.9, 0.95];
    const rd = (pts) => ({ pose: { img: pts, world: null }, hands: [] }), fz = C.makeFeaturizer();
    const a = fz(rd(P), 1280, 720, 0, null);
    const Q = P.map((p) => p.slice()); Q[11] = [0, 0, 0, 0.01, 0.01];
    const b = fz(rd(Q), 1280, 720, 500, null);
    const i0 = C.LAYOUT.indexOf('p0.x');
    near([b[i0], b[i0 + 1]], [a[i0], a[i0 + 1]], 1e-6);
    assert.equal(b[C.LAYOUT.indexOf('p11.x')], 0); // (the unread point itself: zero)
    assert.equal(fz(rd(Q), 1280, 720, 1600, null), null);
});

test('CAP-9b1: a long render\'s gzipped truth is read like a plain one, and a folder with neither is refused', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap9b1-')), a = path.join(root, 'scene-a'), b = path.join(root, 'scene-b');
    const T = { kind: 'lbcbot-capture-truth', source: 'render', cameras: [], moves: [], track: { hz: 30, t0: 0, samples: [] } };
    fs.mkdirSync(path.join(a, 'read', 'r1'), { recursive: true }); fs.mkdirSync(path.join(b, 'read', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(a, 'truth.json.gz'), require('node:zlib').gzipSync(Buffer.from(JSON.stringify(T))));
    assert.deepEqual(C.sceneTruthOf(a), T);
    assert.equal(C.sceneSource({ dir: a, role: 'train' }).kind, 'rendered');
    fs.mkdirSync(path.join(a, 'read', 'f1-fe-mp-cpu-0')); // (read again from following squares: never taken unnamed)
    assert.equal(C.sceneSource({ dir: a, role: 'train' }).run, 'r1');
    assert.equal(C.sceneTruthOf(b), null);
    assert.throws(() => C.sceneSource({ dir: b, role: 'train' }), /no truth/);
    fs.rmSync(root, { recursive: true });
});

test('CAP-9b1 review: a render plays only rendered motion; a noise model fitted on a held scene is refused', () => {
    const R = (motion) => C.kindOf({ kind: 'lbcbot-capture-truth', source: 'render', motion }, 'render-q');
    assert.equal(R(undefined), 'rendered');
    assert.equal(R({ kind: 'made-up gestures (CAP-9b1 makeRandomChoreo)', group: 'random' }), 'rendered');
    assert.equal(R({ kind: 'library moves (rendered, CAP-9b1 motion-pack)', group: 'moves', source: 'moves' }), 'rendered');
    assert.equal(R({ kind: 'library moves (rendered, CAP-9b1 motion-pack)', group: 'moves', source: 'paper' }), 'unknown'); // (his scene packed)
    assert.equal(R({ kind: 'something else', group: 'x' }), 'unknown');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap9b1-')), T = { kind: 'lbcbot-capture-truth', source: 'render', cameras: [], moves: [], track: { hz: 30, t0: 0, samples: [] } };
    for (const n of ['a', 'b']) { fs.mkdirSync(path.join(root, n, 'read', 'r1'), { recursive: true }); fs.writeFileSync(path.join(root, n, 'truth.json'), JSON.stringify(T)); }
    const spec = { name: 'n', out: path.join(root, 'out'), sources: [{ dir: path.join(root, 'a'), role: 'train' }, { dir: path.join(root, 'b'), role: 'held' }] };
    assert.throws(() => C.buildSet({ ...spec, noiseOrigin: { kind: 'rendered', scene: 'b' } }), /holds out or scores/);
    fs.rmSync(root, { recursive: true });
});
