'use strict';

/* CAP-7m: the stickers (tools/captureMarkers.js) against hand-worked cases: six stickers found and named in a drawn frame, a hidden one
   left unnamed (not guessed), a reader that swaps sides not swapping ours, the offsets solved from known ones through three cameras, and a
   band that slides flagged where it slid. */

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../tools/captureCalib');
const M = require('../tools/captureMarkers');

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);
const SPEC = { col: { l: '#2bff3a', r: '#ff2bb0' } };
const FW = 240, FH = 180;

/** A drawn frame: grey wall, dark arms, and each sticker a shaded ellipse of its side's tape (left green, right pink). */
function drawFrame(spots) {
    const rgb = new Uint8Array(FW * FH * 3);
    for (let i = 0; i < FW * FH; i += 1) { rgb[i * 3] = 120; rgb[i * 3 + 1] = 118; rgb[i * 3 + 2] = 115; }
    const paint = (cx, cy, rx, ry, col) => {
        for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y += 1) for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x += 1) {
            if (x < 0 || y < 0 || x >= FW || y >= FH || ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 > 1) continue;
            const shade = 0.75 + 0.25 * (1 - Math.abs(y - cy) / ry);
            rgb.set(col.map((c) => Math.round(c * shade)), (y * FW + x) * 3);
        }
    };
    // (The arms under the tape: skin-dark, low chroma.)
    for (const s of spots) if (s) paint(s[0], s[1], 9, 12, [82, 58, 46]);
    spots.forEach((s, j) => { if (s) paint(s[0], s[1], 7, 3.5, j < 3 ? [40, 220, 60] : [235, 45, 165]); });
    return rgb;
}

/** A reader row with the six joints at `pts` ([u, v] px | null, NAMES' order), as Pose's normalised image points. */
function row(pts) {
    const img = new Array(33).fill(null);
    pts.forEach((p, j) => { if (p) img[M.POSE_OF[j]] = [(p[0] + 0.5) / FW, (p[1] + 0.5) / FH, 0, 0.9]; });
    return { w: FW, h: FH, pose: { img } };
}

// (The person faces the camera: their left on the picture's right. Stickers a little down each bone from the joint.)
const JOINTS = [[160, 50], [176, 95], [184, 140], [80, 50], [64, 95], [56, 140]];
const SPOTS = [[162, 62], [174, 86], [183, 130], [78, 62], [66, 86], [57, 130]];

test('six stickers found and named in a drawn frame', () => {
    const model = M.colourModel(SPEC), res = M.findInFrame(drawFrame(SPOTS), FW, FH, model, M.priorOf(row(JOINTS)));
    assert.equal(res.overflow, false);
    assert.deepEqual(res.blobs, [3, 3]);
    res.m.forEach((q, j) => {
        assert.ok(q, `${M.NAMES[j]} found`);
        near(q[0], SPOTS[j][0], 0.5, `${M.NAMES[j]} u`); near(q[1], SPOTS[j][1], 0.5, `${M.NAMES[j]} v`);
        assert.ok(q[2] > 40, `${M.NAMES[j]} area ${q[2]}`);
    });
});

test('a hidden sticker is not seen, so not guessed', () => {
    const model = M.colourModel(SPEC), spots = SPOTS.slice();
    spots[1] = null; // (the left elbow's band behind the body)
    const res = M.findInFrame(drawFrame(spots), FW, FH, model, M.priorOf(row(JOINTS)));
    assert.equal(res.m[1], null, 'the hidden left elbow stays unnamed');
    // (Its neighbours keep their own names: the wrist's band isn't moved up to the elbow.)
    for (const j of [0, 2, 3, 4, 5]) { near(res.m[j][0], SPOTS[j][0], 0.5, `${M.NAMES[j]} u`); near(res.m[j][1], SPOTS[j][1], 0.5, `${M.NAMES[j]} v`); }
    // (And with no reader joints for that arm and nothing a frame ago, a found band isn't named by guess.)
    const blind = JOINTS.map((p, j) => (j < 3 ? null : p));
    const res2 = M.findInFrame(drawFrame(SPOTS), FW, FH, model, M.priorOf(row(blind)));
    assert.deepEqual(res2.m.slice(0, 3), [null, null, null]);
    for (const j of [3, 4, 5]) assert.ok(res2.m[j], `${M.NAMES[j]} still found`);
});

test('a left-right pair does not swap when the reader swaps the sides', () => {
    const model = M.colourModel(SPEC), frame = drawFrame(SPOTS);
    // (The reader's left and right exchanged: its "left elbow" on the person's right.)
    const swapped = [...JOINTS.slice(3), ...JOINTS.slice(0, 3)];
    const res = M.findInFrame(frame, FW, FH, model, M.priorOf(row(swapped)));
    res.m.forEach((q, j) => { near(q[0], SPOTS[j][0], 0.5, `${M.NAMES[j]} u`); near(q[1], SPOTS[j][1], 0.5, `${M.NAMES[j]} v`); });
    // (And when the two arms cross, the colour still keeps the sides: the left's bands drawn where the right's are.)
    const crossed = [...SPOTS.slice(3), ...SPOTS.slice(0, 3)];
    const res2 = M.findInFrame(drawFrame(crossed), FW, FH, model, M.priorOf(row([...JOINTS.slice(3), ...JOINTS.slice(0, 3)])));
    res2.m.forEach((q, j) => { near(q[0], crossed[j][0], 0.5, `${M.NAMES[j]} u (crossed)`); near(q[1], crossed[j][1], 0.5, `${M.NAMES[j]} v (crossed)`); });
});

/* ---- Three cameras, two arms, bands at known offsets -------------------------------------------------------------------------------- */

const W = 1920, H = 1080;
function look(pos, target, f, extra = {}) {
    const z = C.unit(C.sub(target, pos)), x = C.unit(C.cross([0, -1, 0], z)), y = C.cross(z, x);
    const R = [...x, ...y, ...z];
    return { R, t: C.scale(C.mulRv(R, pos), -1), f, cx: (W - 1) / 2, cy: (H - 1) / 2, k1: 0, k2: 0, w: W, h: H, d: 0, ...extra };
}
const CAMS = [
    look([0, 1.4, -2.2], [0, 1.3, 0], 1300, { k: 0, fps: 30 }),
    look([-1.6, 1.45, -1.6], [0, 1.3, 0], 1250, { k: 1, fps: 30, d: 11 }),
    look([1.6, 1.4, -1.6], [0, 1.3, 0], 1250, { k: 2, fps: 30, d: -7 }),
];
// (Each side's true offsets: ls shoulder joint to its band, le elbow band to the elbow, lw wrist band to the wrist; the arm's lengths.)
const TRUE = { l: { ls: 0.07, le: 0.045, lw: 0.02, U: 0.28, F: 0.25 }, r: { ls: 0.062, le: 0.05, lw: 0.02, U: 0.27, F: 0.26 } };

/** An elbow band's shift toward the shoulder at (side, t); none but in its own test. */
let elbowSlide = () => 0;

/** The arms at t (s): joints S, E, W and the bands b_sh, b_el, b_wr a side (world m); `slide(s, t)`: a wrist band's shift toward the elbow. */
function armsAt(t, slide = () => 0) {
    const out = {};
    for (const s of ['l', 'r']) {
        const sg = s === 'l' ? -1 : 1, o = TRUE[s], ph = s === 'l' ? 0 : 1.3;
        const S = [sg * 0.18 + 0.02 * Math.sin(0.7 * t), 1.45 + 0.01 * Math.sin(0.9 * t + ph), 0.01 * Math.sin(0.5 * t)];
        const ab = 0.95 + 0.8 * Math.sin((2 * Math.PI * t) / (s === 'l' ? 7.3 : 6.1) + ph), fl = 0.5 * Math.sin((2 * Math.PI * t) / 5.7 + ph);
        const u = C.unit([sg * Math.sin(ab), -Math.cos(ab), -fl]);
        const E = C.add(S, C.scale(u, o.U));
        const v = [0, 0, -1], p = C.unit(C.sub(v, C.scale(u, C.dot(v, u)))), th = 1.2 + 0.95 * Math.sin((2 * Math.PI * t) / (s === 'l' ? 3.1 : 3.7) + ph);
        const f = C.add(C.scale(u, Math.cos(th)), C.scale(p, Math.sin(th)));
        const Wj = C.add(E, C.scale(f, o.F));
        out[s] = { S, E, W: Wj, b: [C.add(S, C.scale(u, o.ls)), C.sub(E, C.scale(u, o.le + elbowSlide(s, t))), C.sub(Wj, C.scale(f, o.lw + slide(s, t)))] };
    }
    return out;
}

/** The finder's rows for a camera: each band projected (a little noise), at the camera's session clock (it sees at - d). */
function markerRowsOf(cam, seconds, slide, noise = 0.25) {
    const rnd = C.rng(3 + cam.k * 17), P = C.newProj(false), rows = [];
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    for (let n = 0, at = 0; at <= seconds * 1000; n += 1, at = (n * 1000) / cam.fps) {
        const A = armsAt((at - cam.d) / 1000, slide), m = [];
        for (const s of ['l', 'r']) for (const b of A[s].b) m.push(C.projJ(cam, b, P) ? [P.u + noise * gauss(), P.v + noise * gauss(), 300] : null);
        rows.push({ n, at, m });
    }
    return rows;
}

function seriesOf(seconds, slide = () => 0) {
    const tracks = CAMS.map((cam) => M.markerTrack(markerRowsOf(cam, seconds, slide), cam));
    const grid = { t0: 50, step: 1000 / 30, n: Math.floor(((seconds * 1000) - 100) / (1000 / 30)) };
    return M.markerSeries(tracks, CAMS, grid);
}

test('the offsets are solved from known ones, and the joints follow', () => {
    const series = seriesOf(40), off = M.solveOffsets(series), J = M.jointsOf(series, off);
    for (const s of ['l', 'r']) {
        const o = off.sides[s];
        assert.ok(o.solvedLe && o.solvedLs, `${s}: solved (${JSON.stringify(o)})`);
        near(o.le, TRUE[s].le, 0.002, `${s} elbow offset`);
        near(o.F, TRUE[s].F - TRUE[s].lw, 0.002, `${s} elbow to wrist band`);
        near(o.ls, TRUE[s].ls, 0.004, `${s} shoulder offset`);
    }
    near(off.width, 0.36, 0.01, 'shoulder width');
    // (The joints from the bands and the offsets, against the true joints: every sample within 6 mm.)
    let worst = 0, count = 0;
    for (let i = 0; i < series.n; i += 1) {
        const A = armsAt((series.grid.t0 + i * series.grid.step) / 1000);
        ['l', 'r'].forEach((s, si) => ['S', 'E', 'W'].forEach((key, q) => {
            const x = (i * 6 + si * 3 + q) * 3;
            if (!Number.isFinite(J.X[x])) return;
            count += 1;
            worst = Math.max(worst, C.norm(C.sub([J.X[x], J.X[x + 1], J.X[x + 2]], A[s][key])));
        }));
    }
    assert.ok(count > series.n * 5, `joints made (${count} of ${series.n * 6})`);
    assert.ok(worst < 0.006, `worst joint ${worst} m`);
    assert.deepEqual(M.slides(series, off, { hz: 30 }), [], 'nothing slides');
});

test('a sliding band is flagged where it slid', () => {
    // (The left wrist band pushed 3 cm toward the elbow from 15 s to 24 s, then back.)
    const slide = (s, t) => (s === 'l' && t >= 15 && t < 24 ? 0.03 : 0);
    const series = seriesOf(40, slide), off = M.solveOffsets(series), list = M.slides(series, off, { hz: 30 });
    assert.equal(list.length, 1, JSON.stringify(list));
    const [x] = list, from = (series.grid.t0 + x.from * series.grid.step) / 1000, to = (series.grid.t0 + x.to * series.grid.step) / 1000;
    assert.equal(x.name, 'l_wrist');
    assert.ok(from >= 14 && from <= 18 && to >= 21 && to <= 25, `span ${from}-${to} s`);
    near(x.shift, -0.03, 0.006, 'the shift (the forearm reads shorter)');
    // (The slid samples don't move the session's offsets.)
    near(off.sides.l.le, TRUE.l.le, 0.003, 'left elbow offset with the slide');
});

test('an elbow band that slides is named the elbow, not the shoulder', () => {
    // (The left elbow band pushed 3 cm toward the shoulder from 15 s to 24 s: the upper arm's bands read closer, and at most bends the
    // forearm's distance hardly moves, so only the refit le (which moves with the band) tells it from the shoulder band.)
    elbowSlide = (s, t) => (s === 'l' && t >= 15 && t < 24 ? 0.03 : 0);
    try {
        const series = seriesOf(40), off = M.solveOffsets(series), list = M.slides(series, off, { hz: 30 });
        assert.equal(list.length, 1, JSON.stringify(list));
        assert.equal(list[0].name, 'l_elbow', JSON.stringify(list));
        near(list[0].shift, -0.03, 0.006, 'the shift (the upper arm reads shorter)');
    } finally { elbowSlide = () => 0; }
});
