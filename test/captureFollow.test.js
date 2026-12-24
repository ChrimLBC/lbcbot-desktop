'use strict';

/* CAP-7h: the squares that follow the hands and the head (tools/captureFollow.js), against hand-worked bodies: where a square goes and how
   big, a square over the picture's edge, a hand's arm taken from the body whatever the hand model called it, and the finished row. */

const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../tools/captureFollow');
const C = require('../tools/captureCalib');
const T = require('../tools/captureTruth');

const W = 1920, H = 1080;
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what || ''} ${a} is not within ${by} of ${b}`);

/**
 * A whole-picture row at `at` ms: wrists where told (else hanging out to the sides), forearms `fore` px and upper arms up to `long` px on the
 * way to shoulders 1.4 `long` apart under a head round `head`.
 */
function row(n, at, { long = 100, fore = long, head = [950, 200], l = [head[0] + 1.7 * long, 600], r = [head[0] - 1.7 * long, 600], pose = true, ...rest } = {}) {
    const img = Array.from({ length: 33 }, () => [head[0] / W, head[1] / H, 0, 1, 1]);
    const put = (i, x, y) => { img[i] = [x / W, y / H, 0, 1, 1]; };
    const toward = (a, b, most) => { const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, k = Math.min(1, most / d); return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]; };
    for (const [[e, w, little, index, thumb], told, out] of [[F.ARMS.l, l, 1], [F.ARMS.r, r, -1]]) {
        const shoulder = [head[0] + out * 0.7 * long, told[1] - 1.5 * long], elbow = toward(told, shoulder, long), at2 = fore === long ? told : toward(elbow, told, fore);
        put(w, ...at2); put(e, ...elbow); put(e - 2, ...toward(elbow, shoulder, long));
        put(little, at2[0] + out * 12, at2[1] + 30); put(index, at2[0] - out * 12, at2[1] + 32); put(thumb, at2[0] - out * 20, at2[1] + 18);
    }
    return { n, row: n, at, page: at, camera: at, wall: 1e12 + at, w: W, h: H, readMs: 30, result: {}, frame: { any: 1 }, gate: 'kept', inHand: 0,
        state: { face: 0, covered: 0.5, seenL: 0.9, seenR: 0.8, handL: 3, handR: 4, arms: 1, hands: 2, gpu: 0, smile: 0, err: 0, made: 1 },
        face: null, pose: pose ? { img, world: img } : null, hands: [{ img: [], score: 0.1 }], ...rest };
}
const still = (count, over = {}, fps = 30) => Array.from({ length: count }, (_, i) => row(i, (i * 1000) / fps, over));
const plan = (rows, size = { w: W, h: H }) => F.planSquares(rows.map(F.bodyOf), size);

/** A hand as the model gives it in `square` (0..1 across it): its wrist at `at` (whole picture px) and its knuckles where row()'s are. */
function handAt(at, side, square, { label = 'Left', score = 0.95, shift = 0 } = {}) {
    const out = side === 'l' ? 1 : -1, img = [];
    for (let i = 0; i < 21; i += 1) img.push([at[0] + shift, at[1] + 34]);
    img[0] = [at[0] + shift, at[1]]; img[17] = [at[0] + out * 12 + shift, at[1] + 30]; img[5] = [at[0] - out * 12 + shift, at[1] + 32]; img[2] = [at[0] - out * 20 + shift, at[1] + 18];
    return { img: img.map(([x, y]) => [(x - square[0]) / square[2], (y - square[1]) / square[2], 0.01]), world: null, label, score };
}

test('a still body: squares round the hands and the head, in the forearm\'s size, steps of 8', () => {
    const p = plan(still(120))[60];
    near(p.reach, 100, 1e-3);
    assert.equal(p.l[2], 232); assert.equal(p.r[2], 232); assert.equal(p.head[2], 160); // (2.3 and 1.6 forearms of 100 px)
    near(p.l[0] + 116, 1120, 1, 'left x'); near(p.l[1] + 116, 600 + (30 + 32) / 3, 1, 'left y'); near(p.r[0] + 116, 780, 1, 'right x');
    near(p.head[0] + 80, 950, 1, 'head x'); near(p.head[1] + 80, 200, 1, 'head y');
    assert.deepEqual(p.arms.l.map((q) => q.map(Math.round)), [[1120, 600], [1132, 630], [1108, 632], [1100, 618]]);
    assert.ok([...p.l, ...p.r, ...p.head].every(Number.isInteger));
});

test('the size follows someone who walks nearer, and an arm pointing at the camera doesn\'t shrink it', () => {
    const walk = Array.from({ length: 1800 }, (_, i) => row(i, (i * 1000) / 30, { long: 60 + (i / 1800) * 120 }));
    const p = plan(walk);
    assert.ok(p[1700].l[2] > p[100].l[2] * 1.5);
    const point = still(900).map((x, i) => (i > 200 && i < 700 ? row(i, x.at, { fore: 15 }) : x)); // (17 s of both)
    assert.ok(plan(point).every((p) => p.l[2] >= 208 && p.l[2] <= 232));
});

test('someone who walks back: the squares are small again within three seconds or so', () => {
    const p = plan(Array.from({ length: 600 }, (_, i) => row(i, (i * 1000) / 30, { long: i < 300 ? 160 : 60 })));
    assert.equal(p[100].l[2], 368); assert.equal(p[300 + 30 * 4].l[2], 136);
});

test('one wild picture moves no square, and a moving hand stays inside its own', () => {
    const rows = still(120);
    rows[60] = row(60, rows[60].at, { l: [300, 100] });
    near(plan(rows)[60].l[0] + 116, 1120, 1);
    // (3 m/s at arm's length is about 1200 px a second here: back and forth, twice a second)
    const wave = Array.from({ length: 240 }, (_, i) => row(i, (i * 1000) / 60, { l: [1120 + 100 * Math.sin((i / 60) * 2 * Math.PI * 2), 600] }));
    plan(wave).forEach((p, i) => { const x = wave[i].pose.img[15][0] * W; assert.ok(x > p.l[0] + 20 && x < p.l[0] + p.l[2] - 20, `picture ${i}`); });
});

test('no body: no square there, but one picture without a body between others has one', () => {
    const rows = still(120).map((x, i) => (i >= 40 && i < 80) || i === 100 ? row(i, x.at, { pose: false }) : x);
    const p = plan(rows);
    assert.deepEqual([p[60].l, p[60].r, p[60].head, p[60].arms.l], [null, null, null, null]);
    assert.ok(p[100].l && p[100].r && p[100].head);
    assert.deepEqual(plan(still(5, { pose: false })).map((x) => x.l), [null, null, null, null, null]);
    assert.deepEqual(plan([]), []);
});

test('rows out of time order come back in the order given; one with no time gets no square', () => {
    const rows = still(60);
    [rows[20], rows[21]] = [rows[21], rows[20]];
    rows[30] = { ...rows[30], at: null };
    const p = plan(rows);
    assert.deepEqual(p.map((x) => x.row), rows.map((x) => x.row));
    assert.equal(p[30].l, null); assert.ok(p[29].l && p[31].l && p[20].l);
});

test('a square is never larger than the picture and never tiny', () => {
    assert.equal(plan(still(60, { long: 5 }))[30].l[2], 32);
    assert.equal(plan(still(60, { long: 2000 }))[30].l[2], 1920);
});

/** drawsOf's rectangles painted by hand: which source column and row each of the square's pixels comes from. */
function painted(sq, w, h) {
    const side = sq[2], out = Array.from({ length: side * side }, () => null);
    for (const [sx, sy, sw, sh, dx, dy, dw, dh] of F.drawsOf(sq, w, h)) {
        assert.ok(sx >= 0 && sy >= 0 && sx + sw <= w && sy + sh <= h && dx >= 0 && dy >= 0 && dx + dw <= side && dy + dh <= side && sw > 0 && sh > 0 && dw > 0 && dh > 0);
        for (let y = 0; y < dh; y += 1) for (let x = 0; x < dw; x += 1) {
            assert.equal(out[(dy + y) * side + dx + x], null, 'painted twice');
            out[(dy + y) * side + dx + x] = [sx + Math.floor((x * sw) / dw), sy + Math.floor((y * sh) / dh)];
        }
    }
    return out;
}
test('the square\'s drawing: every pixel once, the picture 1:1, past its edge the edge carried on', () => {
    const w = 40, h = 24, held = (v, n) => Math.max(0, Math.min(n - 1, v));
    for (const sq of [[4, 4, 8], [-3, 5, 8], [36, 20, 8], [-5, -6, 8], [30, -2, 32], [-60, 4, 8], [50, 40, 8], [-4, -10, 48]]) {
        painted(sq, w, h).forEach((from, i) => {
            const x = i % sq[2], y = Math.floor(i / sq[2]);
            assert.deepEqual(from, [held(sq[0] + x, w), held(sq[1] + y, h)], `${sq} at ${x},${y}`);
        });
    }
    assert.equal(F.drawsOf([4, 4, 8], w, h).length, 1);
});

test('a point in a square is that point of the whole picture', () => {
    const [p] = F.outOfSquare([[0.5, 0.25, 0.1]], [100, 200, 240], W, H);
    near(p[0] * W, 220, 1e-9); near(p[1] * H, 260, 1e-9); near(p[2] * W, 24, 1e-9);
    const [q] = F.outOfSquare([[0, 0, 0]], [-50, -20, 240], W, H);
    near(q[0] * W, -50, 1e-9); near(q[1] * H, -20, 1e-9);
});

const siding = (over, made) => {
    const rows = still(60, over), p = plan(rows)[30];
    return { base: rows[30], p, out: F.rowOf(rows[30], p, { row: 30, readMs: 12, face: null, ...made(p) }) };
};
const sidesOf = (out) => [out.state.handL >= 0 ? out.hands[out.state.handL].score : null, out.state.handR >= 0 ? out.hands[out.state.handR].score : null];

test('the arm comes from the body, whatever the hand model calls it', () => {
    for (const label of ['Left', 'Right']) {
        const { out } = siding({}, (p) => ({ l: [handAt([1120, 600], 'l', p.l, { label, score: 0.91 })], r: [handAt([780, 600], 'r', p.r, { label, score: 0.82 })] }));
        assert.deepEqual(sidesOf(out), [0.91, 0.82]);
        assert.deepEqual(out.hands.map((x) => [x.side, x.from, x.label]), [['l', 'l', label], ['r', 'r', label]]);
        near(out.hands[0].img[0][0] * W, 1120, 0.01); near(out.hands[0].img[0][1] * H, 600, 0.01);
    }
});

test('hands close together: both squares hold both, and each hand is one hand on its own arm', () => {
    const over = { l: [960, 600], r: [900, 600] }; // (60 px apart, the forearm 100)
    const { out } = siding(over, (p) => ({
        l: [handAt([900, 600], 'r', p.l, { score: 0.6 }), handAt([960, 600], 'l', p.l, { score: 0.9 })],
        r: [handAt([960, 600], 'l', p.r, { score: 0.5, shift: 4 }), handAt([900, 600], 'r', p.r, { score: 0.8, shift: 3 })],
    }));
    assert.deepEqual(sidesOf(out), [0.9, 0.8]);
});

test('crossed arms: the hand in the left arm\'s square is still the left arm\'s', () => {
    const { out } = siding({ l: [850, 600], r: [1050, 600] }, (p) => ({ l: [handAt([850, 600], 'l', p.l, { score: 0.9 })], r: [handAt([1050, 600], 'r', p.r, { score: 0.8 })] }));
    assert.deepEqual(sidesOf(out), [0.9, 0.8]);
});

test('one hand read twice, a little apart: never both arms\'', () => {
    const { out } = siding({ l: [960, 600], r: [900, 600] }, (p) => ({ l: [handAt([960, 600], 'l', p.l, { score: 0.9 })], r: [handAt([960, 600], 'l', p.r, { score: 0.7, shift: -13 })] }));
    assert.deepEqual(sidesOf(out), [0.9, null]);
});

test('hands that meet for one picture, as in a clap, stay two', () => {
    const rows = still(60, { l: [980, 600], r: [840, 600] });
    rows[30] = row(30, rows[30].at, { l: [921, 600], r: [899, 600] });
    const p = plan(rows)[30], out = F.rowOf(rows[30], p, { row: 30, readMs: 1, face: null, l: [handAt([921, 600], 'l', p.l, { score: 0.9 })], r: [handAt([899, 600], 'r', p.r, { score: 0.8 })] });
    assert.deepEqual(sidesOf(out), [0.9, 0.8]);
});

test('a body read the wrong way round for one picture swaps no hands', () => {
    const rows = still(60, { l: [960, 600], r: [900, 600] });
    rows[30] = row(30, rows[30].at, { l: [900, 600], r: [960, 600] });
    const p = plan(rows)[30], out = F.rowOf(rows[30], p, { row: 30, readMs: 1, face: null, l: [handAt([960, 600], 'l', p.l, { score: 0.9 })], r: [handAt([900, 600], 'r', p.r, { score: 0.8 })] });
    assert.deepEqual(sidesOf(out), [0.9, 0.8]);
});

test('one hand read in both squares is on one arm, the nearer; the other arm has none', () => {
    const { out } = siding({ l: [960, 600], r: [900, 600] }, (p) => ({ l: [handAt([960, 600], 'l', p.l, { score: 0.9 })], r: [handAt([960, 600], 'l', p.r, { score: 0.7, shift: 2 })] }));
    assert.deepEqual(sidesOf(out), [0.9, null]);
    assert.equal(out.hands.length, 1); assert.equal(out.hands[0].from, 'l');
});

test('a hand nowhere near either wrist is nobody\'s', () => {
    const { out } = siding({}, (p) => ({ l: [handAt([1120, 600 + 90], 'l', p.l)], r: [] }));
    assert.equal(out.hands, null); assert.deepEqual([out.state.handL, out.state.handR], [-1, -1]);
});

test('the finished row: the body\'s reading as it was, the live page\'s own things not made up, the face\'s box in the whole picture', () => {
    const { base, p, out } = siding({}, () => ({ l: null, r: [], face: { s: [0.1, 0.2], m: new Array(16).fill(0), lip: 0.03, box: [0.25, 0.75, 0.2, 0.9] } }));
    for (const k of ['n', 'row', 'at', 'page', 'camera', 'wall', 'w', 'h', 'gate', 'inHand']) assert.equal(out[k], base[k], k);
    assert.equal(out.pose, base.pose); assert.equal(out.readMs, 12); assert.equal(out.frame, null); assert.equal(out.hands, null);
    assert.deepEqual(out.state, { face: 1, covered: null, seenL: 0.9, seenR: 0.8, handL: -1, handR: -1, arms: 1, hands: 2, gpu: 0, smile: 0, err: 0, made: 0 });
    near(out.face.box[0] * W, p.head[0] + 40, 1e-6); near(out.face.box[1] * W, p.head[0] + 120, 1e-6); near(out.face.box[2] * H, p.head[1] + 32, 1e-6); near(out.face.box[3] * H, p.head[1] + 144, 1e-6);
    assert.deepEqual(out.squares, { l: p.l, r: p.r, head: p.head });
    assert.deepEqual(out.face.s, [0.1, 0.2]);
    assert.equal(base.state.handL, 3); // (the reading it came from is untouched)
});

test('a picture with no body, and one that failed', () => {
    const rows = still(9, { pose: false }), p = plan(rows)[4];
    const none = F.rowOf(rows[4], p, { row: 4, readMs: 0.1, l: null, r: null, face: null });
    assert.deepEqual([none.hands, none.face, none.state.err, none.squares.l], [null, null, 0, null]);
    assert.equal(F.rowOf(rows[4], p, { row: 4, readMs: 1, err: 1, l: null, r: null, face: null }).state.err, 1);
    const failed = { ...rows[4], state: { ...rows[4].state, err: 1 } };
    assert.equal(F.rowOf(failed, p, { row: 4, readMs: 1, l: null, r: null, face: null }).state.err, 1); // (the body's reading failed there)
});

test('the calibration takes the side as said, where the wrists can\'t say and the hand model is wrong', () => {
    const { out } = siding({}, (p) => ({ l: [handAt([1120, 600], 'l', p.l, { label: 'Left' })], r: [] }));
    for (const j of [15, 16]) { out.pose.img[j] = [...out.pose.img[j]]; out.pose.img[j][3] = 0.25; }
    const tr = C.trackOf([out], { k: 0, fps: 30, w: W, h: H }, { despike: 0 }), read = (side) => Array.from({ length: 21 }, (_, i) => tr.ok[C.HAND_BASE[side] + i]).reduce((a, b) => a + b, 0);
    assert.deepEqual([read('l'), read('r')], [21, 0]);
});

test('the truth takes the side as said where a wrist isn\'t known, turned over where the body had been read the wrong way round', () => {
    for (const [what, wrong] of [['never', () => false], ['for a while', (i) => i >= 10 && i < 30], ['in one picture', (i) => i === 20]]) {
        // (The left hand alone in view at 1010; the right arm hidden, said to be at 890.)
        const rows = Array.from({ length: 40 }, (_, i) => {
            const r = row(i, (i * 1000) / 30, wrong(i) ? { l: [890, 600], r: [1010, 600] } : { l: [1010, 600], r: [890, 600] });
            for (const j of wrong(i) ? F.ARMS.l : F.ARMS.r) r.pose.img[j][3] = 0.2;
            return r;
        });
        const plans = plan(rows), out = rows.map((r, i) => {
            const p = plans[i], s = p.l[0] > p.r[0] ? 'l' : 'r';
            return F.rowOf(r, p, { row: i, readMs: 1, face: null, l: [], r: [], [s]: [handAt([1010, 600], 'l', p[s])] });
        });
        const cam = { k: 0, w: W, h: H, fps: 30, d: 0 }, tr = T.readTrack(out, cam);
        rows.forEach((_, i) => { if (wrong(i)) T.swapPose(tr, i); });
        T.sideHands([tr], [cam], T.newSeries(200), { t0: 0, step: 10, n: 200 });
        const read = (s) => rows.filter((_, i) => tr.read[i * tr.J + T.HAND0[s]]).length;
        assert.deepEqual([read('l'), read('r')], [40, 0], what);
    }
});

test('its own id, new with the reading it comes from, the tracker and any setting; and it says it isn\'t live', () => {
    const b = { from: 'r1-fe004fbe60-mp1.2.3-cpu-4615929a', source: 'fe004fbe60aa', mediapipe: '1.2.3', modelsSha: 'abc', delegate: 'CPU' }, id = F.followId(b);
    assert.match(id, /^f1-fefe004fbe-mp1\.2\.3-cpu-[0-9a-f]{8}$/);
    assert.equal(F.followId({ ...b }), id);
    for (const other of [{ from: 'r1-x' }, { source: 'aaaaaaaaaa' }, { modelsSha: 'abd' }, { delegate: 'GPU' }]) assert.notEqual(F.followId({ ...b, ...other }), id);
    assert.notEqual(F.followId(b, { ...F.FOLLOW, handSide: 2.4 }), id);
    assert.equal(F.isFollowId(id), true); assert.equal(F.isFollowId(b.from), false);
    const says = F.followNotes(b.from);
    assert.equal(says.live, false); assert.equal(says.from, b.from); assert.ok(says.laterMs > 0); assert.match(says.how, /offline only/);
});
