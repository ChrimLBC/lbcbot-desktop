'use strict';

/* VT-35: two views joined (src/shared/twoView/twoView.js) on a made-up person and two made-up cameras: an exact pair gives the exact depth, swapped
 * arms are put right, a side view that's old, missing, nonsense or the front's own picture changes nothing, a weight never jumps, and a wrist the
 * front loses is held a moment. Points are in the front camera's own axes, metres: x right, y down, z away. */

const test = require('node:test');
const assert = require('node:assert');
const { makeTwoView } = require('../src/shared/twoView/twoView');

// The front camera at 0, looking along z; the side one 45° round the body, 1.3 m from it. Both 1280 × 720.
const AT = 1.2, turn = (deg) => { const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), R = [c, 0, s, 0, 1, 0, -s, 0, c]; return { R, t: [-s * AT, 0, 1.3 - c * AT] }; };
const cam = (o) => ({ ...o, f: 900, cx: 639.5, cy: 359.5, k1: 0, k2: 0, w: 1280, h: 720 });
const FRONT = cam({ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] }), SIDE = cam(turn(45));
// Shoulders, elbows, wrists (left, right by turns): both forearms across the chest, the left one in front.
const BODY = { 11: [0.18, 0, AT], 12: [-0.18, 0, AT], 13: [0.24, 0.24, AT - 0.14], 14: [-0.24, 0.25, AT - 0.08], 15: [0.02, 0.16, AT - 0.28], 16: [0, 0.2, AT - 0.13] };
const rest = (j) => (j < 11 ? [0.01 * (j - 5), -0.22, AT - 0.08] : j > 22 ? [j % 2 ? 0.12 : -0.12, 0.5 + 0.01 * j, AT] : [j % 2 ? 0.05 : -0.05, 0.15, AT - 0.2]);
const person = () => Array.from({ length: 33 }, (_, j) => BODY[j] || rest(j));
// (A living picture never reads the same twice: 0.1 mm of jitter.)
let js = 7; const jit = () => { js = (js * 16807) % 2147483647; return (js / 2147483647 - 0.5) * 2e-4; };
const through = (c, pts) => pts.map(([x, y, z]) => {
    const X = c.R[0] * x + c.R[1] * y + c.R[2] * z + c.t[0], Y = c.R[3] * x + c.R[4] * y + c.R[5] * z + c.t[1], Z = c.R[6] * x + c.R[7] * y + c.R[8] * z + c.t[2];
    return { x: jit() + ((X / Z) * c.f + c.cx + 0.5) / c.w, y: ((Y / Z) * c.f + c.cy + 0.5) / c.h, z: 0, visibility: 0.95, presence: 0.95 };
});
/** The front's reading: the picture's points as they are, its 3D ones with the arms' depths guessed far too flat. */
const frontOf = (pts) => ({ landmarks: through(FRONT, pts), worldLandmarks: pts.map(([x, y, z]) => ({ x, y, z: 0.3 * (z - AT), visibility: 0.95 })) });
const swapped = (l) => l.map((p, j) => (j > 10 && j < 17 ? l[j % 2 ? j + 1 : j - 1] : p));
const DT = 1000 / 30;
/** `n` front pictures, the side's reading before each: what came out, and what's kept of each picture (the answer's own objects are filled again each call). */
const play = (two, n, side, front = () => frontOf(person())) => {
    const out = [];
    for (let i = 0; i < n; i += 1) { const t = 1000 + i * DT, s = side(i, t); if (s) two.side(s.l, s.t); const pose = front(i), o = two.front(pose, t); out.push({ pose, o, w: [...two.read.weight], z: [13, 14, 15, 16].map((j) => o.worldLandmarks[j].z), right: o.landmarks[16].visibility >= 0.5 }); }
    return out;
};
const sees = (i, t) => ({ l: through(SIDE, person()), t: t - 5 });
const cmOff = (o) => Math.max(...[13, 14, 15, 16].map((j) => Math.abs(o.worldLandmarks[j].z - (BODY[j][2] - AT)))) * 100;
const untouched = (rows, why) => rows.forEach((r, i) => assert.strictEqual(r.o, r.pose, `${why}: picture ${i} came back changed`));

test('an exact pair gives the real depth of elbows and wrists, and moves nothing else', () => {
    const r = play(makeTwoView({ front: FRONT, side: SIDE }), 60, sees).pop();
    assert.ok(cmOff(r.pose) > 15, `the guess was off to begin with: ${cmOff(r.pose)}`);
    assert.ok(cmOff(r.o) < 1, `the worst joint is ${cmOff(r.o).toFixed(2)} cm off`);
    for (let j = 0; j < 33; j += 1) {
        assert.strictEqual(r.o.landmarks[j], r.pose.landmarks[j]);
        if (j < 13 || j > 16) assert.strictEqual(r.o.worldLandmarks[j], r.pose.worldLandmarks[j]); else assert.deepStrictEqual([r.o.worldLandmarks[j].x, r.o.worldLandmarks[j].y], [r.pose.worldLandmarks[j].x, r.pose.worldLandmarks[j].y]);
    }
});

test('a side reading with the arms the wrong way round is put right', () => {
    const two = makeTwoView({ front: FRONT, side: SIDE }), r = play(two, 60, (i, t) => ({ l: swapped(through(SIDE, person())), t: t - 5 })).pop();
    assert.ok(two.read.turned);
    assert.ok(cmOff(r.o) < 1, `the worst joint is ${cmOff(r.o).toFixed(2)} cm off`);
});

test('a side view that is missing, old, blind, nonsense or the front\'s own picture gives the very same reading back', () => {
    const two = () => makeTwoView({ front: FRONT, side: SIDE });
    untouched(play(two(), 60, () => null), 'missing');
    untouched(play(two(), 60, (i, t) => ({ l: through(SIDE, person()), t: t - 125 })), 'old');
    untouched(play(two(), 60, (i, t) => ({ l: through(SIDE, person()).map((p) => ({ ...p, visibility: 0.2 })), t })), 'blind');
    untouched(play(two(), 60, (i, t) => ({ l: through(SIDE, person()).map((p) => ({ ...p, x: NaN })), t })), 'not numbers');
    let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    untouched(play(two(), 300, (i, t) => ({ l: through(SIDE, person()).map((p) => ({ ...p, x: rnd(), y: rnd() })), t })), 'random points');
    const frozen = play(two(), 90, (() => { let kept; return (i, t) => { if (i <= 60) kept = through(SIDE, person()); return { l: kept.map((p) => ({ ...p, x: p.x + (i % 2) * 1e-8 })), t }; }; })()); // (stopped, but for a hair)
    assert.notStrictEqual(frozen[60].o, frozen[60].pose); untouched(frozen.slice(75), 'frozen');
    const same = two(); untouched(play(same, 60, (i, t) => ({ l: through(FRONT, person()), t })), 'the front\'s own picture');
    assert.ok(same.read.same);
});

test('a side view that comes, goes and comes back never makes a weight or a depth jump, and leaves nothing behind', () => {
    const rows = play(makeTwoView({ front: FRONT, side: SIDE }), 200, (i, t) => (i < 60 || i > 120 ? sees(i, t) : null));
    assert.ok(rows[59].w.every((w) => w === 1) && rows[199].w.every((w) => w === 1), 'fully in while it is there');
    assert.strictEqual(rows[110].o, rows[110].pose);
    for (let i = 1; i < rows.length; i += 1) for (let k = 0; k < 4; k += 1) {
        assert.ok(Math.abs(rows[i].w[k] - rows[i - 1].w[k]) <= DT / 200 + 1e-9, `weight ${k} jumped at ${i}`);
        assert.ok(Math.abs(rows[i].z[k] - rows[i - 1].z[k]) < 0.06, `depth ${k} went ${(100 * (rows[i].z[k] - rows[i - 1].z[k])).toFixed(1)} cm at ${i}`);
    }
});

test('a wrist the front loses is held while the side view still sees it, 0.3 s at most', () => {
    const lost = (i) => { const p = frontOf(person()); if (i >= 60) p.landmarks[16].visibility = 0.1; return p; };
    const rows = play(makeTwoView({ front: FRONT, side: SIDE }), 90, sees, lost), shown = rows.map((r) => r.right);
    assert.ok(shown.slice(0, 68).every(Boolean), 'held at first');
    assert.ok(!shown.slice(70).some(Boolean), 'and let go after 0.3 s');
    const alone = play(makeTwoView({ front: FRONT, side: SIDE }), 90, (i, t) => (i < 60 ? sees(i, t) : null), lost);
    assert.ok(!alone[66].right, 'not without the side view');
});

test('the person leaning in takes the arms along with the body, not away from it', () => {
    const at = (i) => { const u = Math.max(0, Math.min(1, (i - 60) / 24)), dz = -0.3 * u * u * (3 - 2 * u); return person().map(([x, y, z]) => [x, y, z + dz]); }; // (30 cm in 0.8 s)
    let worst = 0; const rel = (o, j) => o.worldLandmarks[j].z - o.worldLandmarks[j % 2 ? 11 : 12].z;
    play(makeTwoView({ front: FRONT, side: SIDE }), 120, (i, t) => ({ l: through(SIDE, at(i - 0.15)), t: t - 5 }), (i) => frontOf(at(i))).forEach((r, i) => { if (i > 40) for (const k of [0, 1, 2, 3]) worst = Math.max(worst, Math.abs(r.z[k] - r.pose.worldLandmarks[k % 2 ? 12 : 11].z - (BODY[13 + k][2] - AT))); });
    assert.ok(rel(frontOf(at(0)), 15) > -0.1 && worst < 0.05, `the worst was ${(100 * worst).toFixed(1)} cm off its place on the body`);
});

test('one misread shoulder that comes late, or with the last reading\'s time, never throws the arms', () => {
    const aside = () => through(SIDE, person()).map((p, j) => (j === 11 ? { ...p, x: p.x + 0.055 } : p)); // (10 cm)
    for (const late of [40, 0]) {
        const two = makeTwoView({ front: FRONT, side: SIDE });
        for (let i = 0; i < 70; i += 1) { const t = 1000 + i * DT; two.side(through(SIDE, person()), t - 5); if (i === 60) two.side(aside(), t - 5 - late); const o = two.front(frontOf(person()), t); if (i > 40) assert.ok(cmOff(o) < 2, `${late} ms late: ${cmOff(o).toFixed(1)} cm off at ${i}`); }
    }
});

test('a front clock that stays stuck gives the arms back to the front, without a jump', () => {
    for (const at of [NaN, 0]) {
        const two = makeTwoView({ front: FRONT, side: SIDE }); let last = null;
        for (let i = 0; i < 80; i += 1) {
            const t = 1000 + i * DT, pose = frontOf(person()); two.side(through(SIDE, person()), t - 5);
            const o = two.front(pose, i < 60 ? t : at || 1000 + 59 * DT), z = o.worldLandmarks[15].z;
            if (i === 60) assert.notStrictEqual(o, pose); if (i > 70) assert.strictEqual(o, pose, `still held at ${i}`);
            if (i > 50) assert.ok(Math.abs(z - last) < 0.06, `jumped ${(100 * (z - last)).toFixed(1)} cm at ${i}`); last = z;
        }
    }
});

test('a clock that repeats, slips back a little or has no time holds the arms where they are; one set back starts again and comes good', () => {
    for (const back of [0, 1, NaN, 60000]) {
        const two = makeTwoView({ front: FRONT, side: SIDE }); let last = 0, used = 0;
        for (let i = 0; i < 160; i += 1) {
            const t = 100000 + (i === 60 && back !== 60000 ? 59 * DT - back : i * DT - (i >= 60 && back === 60000 ? back : 0));
            two.side(through(SIDE, person()), t - 5);
            const o = two.front(frontOf(person()), t), z = o.worldLandmarks[15].z;
            assert.ok(Number.isFinite(z) && z > -0.5, `${back}: depth ${z} at ${i}`);
            if (back !== 60000 && i > 40 && i < 80) { if (last) assert.ok(Math.abs(z - last) < 0.01, `${back}: jumped ${(100 * (z - last)).toFixed(1)} cm at ${i}`); last = z; }
            if (i === 60) used = two.read.used;
            if (i === 159) assert.ok(cmOff(o) < 1 && two.read.used > used + 80, `${back}: ${cmOff(o).toFixed(2)} cm off at the end, ${two.read.used - used} side readings used since`);
        }
    }
});
