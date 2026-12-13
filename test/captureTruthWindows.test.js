'use strict';

/* CAP-5b: the truth a window at a time (tools/capture-truth.js), against hand-worked cases: a straight-line motion across two window seams
   (the samples either side as the one-window build's, each sample once), and a bumped camera's frames taken by their exposure time. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const C = require('../tools/captureCalib');
const S = require('../tools/captureScene');
const T = require('../tools/captureTruth');
const CT = require('../tools/capture-truth');

const W = 1920, H = 1080, READ = 'paper-test';

/** A solver camera at `pos` looking at `target` (world y up; the camera's x right, y down, z forward). */
function look(pos, target, f, extra = {}) {
    const z = C.unit(C.sub(target, pos)), x = C.unit(C.cross([0, -1, 0], z)), y = C.cross(z, x);
    const R = [...x, ...y, ...z];
    return { R, t: C.scale(C.mulRv(R, pos), -1), f, cx: (W - 1) / 2, cy: (H - 1) / 2, k1: 0, k2: 0, w: W, h: H, d: 0, ...extra };
}
const AIM = [0, 1.35, 0];
const FRONT = look([0, 1.4, -1.2], AIM, 1300, { k: 0, name: 'front', fps: 30 });
const LEFT = look([-0.9, 1.45, -0.85], AIM, 1200, { k: 1, name: 'left', fps: 30 });
const HIGH = look([0.1, 2.0, -1.0], AIM, 1000, { k: 3, name: 'high', fps: 60, d: 7 });

/** A body facing the front camera moving in a straight line (ms in, metres out): every joint at its place plus v·t. */
const V = [0.02, 0.01, 0.015];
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
    return X.map((p) => C.add(p, C.scale(V, t / 1000)));
}

const gauss = (rnd) => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

/** A camera's reader file: its rows over `ms` on its own session clock, each frame seen at its exposure (at - d) by `poseAt(exposure)`. */
function writeCam(dir, cam, { ms, noise = 0.3, poseAt = () => cam }) {
    const rnd = C.rng(11 + cam.k * 101), P = C.newProj(false), dt = 1000 / cam.fps;
    const lines = [JSON.stringify({ kind: 'lbcbot-capture-read', v: 1, camera: { k: cam.k, name: cam.name, fps: cam.fps, w: W, h: H } })];
    for (let i = 0, at = 0; at <= ms; i += 1, at = i * dt) {
        const e = at - cam.d, seen = poseAt(e), X = bodyAt(e);
        const img = X.map((p) => (C.projJ(seen, p, P) ? [(P.u + noise * gauss(rnd) + 0.5) / W, (P.v + noise * gauss(rnd) + 0.5) / H, 0, 1, 1] : null));
        lines.push(JSON.stringify({ n: i, at, w: W, h: H, pose: { img, world: [] }, hands: [] }));
    }
    fs.writeFileSync(path.join(dir, `cam-${cam.k}.jsonl.gz`), zlib.gzipSync(lines.join('\n') + '\n'));
}

function session(cams, opts) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap5b-win-')), dir = path.join(root, 'read', READ);
    fs.mkdirSync(dir, { recursive: true });
    for (const cam of cams) writeCam(dir, cam, opts(cam));
    return root;
}
const settingsOf = (ks, window) => ({ ...CT.DEFAULTS, despike: 'hands', cams: ks, plantSwaps: 0, window });
const calOf = (cams, segments) => ({ id: 'c-test', front: 0, cameras: cams, ...(segments ? { segments } : {}) });

/** A truth's lines read back: each line's sample number and the series. */
function readBack(dir, name, n) {
    const text = zlib.gunzipSync(fs.readFileSync(path.join(dir, name))).toString('utf8');
    return { idx: text.split('\n').filter(Boolean).map((l) => JSON.parse(l).i), s: T.parseLines(text, n) };
}

test('windows: across two seams a straight-line motion comes out as the one-window build\'s, each sample once', async () => {
    const cams = [FRONT, HIGH], ks = cams.map((c) => c.k), sess = session(cams, () => ({ ms: 12000 }));
    try {
        const cal = calOf(cams);
        const build = async (id, ms) => { const box = T.openTruth(sess, id), r = await CT.truthOf(sess, READ, cal, ks, settingsOf(ks, { ms, marginMs: 1500 }), { box }); box.done(); return r; };
        const one = await build('one', 1e9), win = await build('win', 4000);
        assert.equal(one.meta.windows.length, 1);
        assert.equal(win.meta.windows.length, 3, '12 s in windows of 4 to 8 s: three of 4 s');
        // (Nothing lost or doubled: the same grid, every sample written once and in order, the windows' kept samples adding up to it.)
        assert.deepEqual(win.meta.grid, one.meta.grid);
        const n = one.meta.grid.n;
        assert.equal(win.meta.windows.reduce((a, w) => a + w.n, 0), n);
        const lines = {};
        for (const [id, m] of [['one', one], ['win', win]]) {
            for (const f of ['raw', 'track']) {
                const b = readBack(path.join(sess, 'truth', id), `${f}.jsonl.gz`, m.meta.grid.n);
                assert.deepEqual(b.idx, Array.from({ length: n }, (_, i) => i), `${id} ${f}: samples 0..n-1, once each`);
                lines[`${id}.${f}`] = b.s;
            }
        }
        // (Either side of each seam (±0.5 s): the same joints present, within 1 mm. 1 mm is about a pixel of view error at these cameras'
        // 1.2-1.4 m (f 1000-1300 px), three times the readings' 0.3 px noise: what each window learning its own lines, biases and weights
        // can move a point; the spline's reach (well under the 1.5 s margin) moves it by nothing measurable.)
        const seams = win.meta.windows.slice(1).map((w) => w.from), step = 1000 / 60, t0 = one.meta.grid.t0;
        let compared = 0, worst = 0;
        for (const f of ['raw', 'track']) {
            const A = lines[`one.${f}`], B = lines[`win.${f}`];
            for (const seam of seams) {
                for (let i = Math.ceil((seam - 500 - t0) / step); i <= Math.floor((seam + 500 - t0) / step); i += 1) {
                    for (let j = 0; j < T.POSE_N; j += 1) {
                        assert.equal(T.has(B, i, j), T.has(A, i, j), `${f} sample ${i} joint ${j}: present in both or neither`);
                        if (!T.has(A, i, j)) continue;
                        const d = C.norm(C.sub(T.at3(A, i, j), T.at3(B, i, j)));
                        worst = Math.max(worst, d); compared += 1;
                    }
                }
            }
        }
        assert.ok(compared > 2 * 2 * 60 * 20, `compared ${compared}`);
        assert.ok(worst < 0.001, `worst ${(worst * 1000).toFixed(3)} mm`);
        // (And the windowed truth is the motion wherever it has truth: the track within 3 mm of the true line, the raw (each sample's own
        // two-view solve, unsmoothed) within 5 mm. Two views at 0.3 px put a point a few mm out along the line of sight; the one-window
        // build misses 2 mm on the same samples.)
        for (const [f, mm] of [['raw', 5], ['track', 3]]) {
            const tr = lines[`win.${f}`];
            let most = 0;
            for (let i = 0; i < n; i += 1) for (let j = 0; j < T.POSE_N; j += 1) if (T.isTruth(tr, i, j)) most = Math.max(most, C.norm(C.sub(T.at3(tr, i, j), bodyAt(t0 + i * step)[j])));
            assert.ok(most < mm / 1000, `${f}: ${(most * 1000).toFixed(2)} mm off the line`);
        }
    } finally {
        fs.rmSync(sess, { recursive: true, force: true });
    }
});

test('a bump: each segment takes a camera\'s frame by its exposure time, never from the other side of the bump', async () => {
    // (The high camera (60 fps, d 7 ms) is knocked at 2012 ms on the front clock. Its frame 121 is stamped at 2016.7 ms but exposed at
    // 2009.7: before the bump, so it's the first segment's; frame 122 (exposed 2026.3) the second's. The front and left (30 fps, d 0):
    // frame 60 (2000) the first's, 61 (2033.3) the second's. The grid's sample 120 (2000 ms) is the first segment's last: the high
    // camera there is its frames 120 and 121, both before the bump, so three views. Sample 121 (2016.7) is the second segment's first:
    // no camera has a frame on this side at or before it (high's first is 122, at 2033.3 - 7 later), so it's empty, not bridged across.)
    const TB = 2012, bumpedHigh = look([0.16, 1.97, -1.02], [0.03, 1.33, 0], 1000, { k: 3, name: 'high', fps: 60, d: 7 });
    const cams = [FRONT, LEFT, HIGH], ks = cams.map((c) => c.k);
    const sess = session(cams, (cam) => ({ ms: 4000, poseAt: (e) => (cam.k === 3 && e >= TB ? bumpedHigh : cam) }));
    try {
        const cal = calOf(cams, [{ from: null, to: TB, cameras: cams }, { from: TB, to: null, cameras: [FRONT, LEFT, bumpedHigh] }]);
        const run = await CT.runTruth(sess, READ, cal, ks, settingsOf(ks, CT.DEFAULTS.window));
        assert.equal(run.parts.length, 2);
        const rows = (p, c) => Array.from(p.tracks[c].row);
        const [p0, p1] = run.parts;
        assert.equal(Math.max(...rows(p0, 2)), 121, 'high: frame 121 (stamped after the bump, exposed before) in the first segment');
        assert.equal(Math.min(...rows(p1, 2)), 122);
        assert.equal(Math.max(...rows(p0, 0)), 60);
        assert.equal(Math.min(...rows(p1, 0)), 61);
        for (const p of run.parts) {
            p.tracks.forEach((tr, c) => {
                for (let i = 0; i < tr.n; i += 1) {
                    const e = tr.at[i] - p.cams[c].d;
                    assert.ok((p.seg.from == null || e >= p.seg.from) && (p.seg.to == null || e < p.seg.to), `camera ${ks[c]} frame ${tr.row[i]} exposed at ${e} is outside its segment`);
                }
            });
        }
        const raw = CT.merged(run.parts, 'raw'), step = 1000 / 60, at = (k) => Math.round(k - raw.grid.t0 / step);
        const views = (k) => { const x = at(k) * T.NJ + 15; return T.isTruth(raw.s, at(k), 15) ? raw.s.mask[x] : 0; };
        assert.equal(views(120), 0b111, 'sample 120: front, left and high (its frames 120 and 121)');
        assert.equal(T.has(raw.s, at(121), 15), false, 'sample 121: nothing bridged across the bump');
        assert.equal(views(122), 0b111);
        // (Each side solved with its own pose of the high camera: every truth sample on the line.)
        let n = 0, far = 0;
        for (let i = 0; i < raw.grid.n; i += 1) {
            const X = bodyAt(raw.grid.t0 + i * step);
            for (let j = 0; j < T.POSE_N; j += 1) if (T.isTruth(raw.s, i, j)) { n += 1; if (C.norm(C.sub(T.at3(raw.s, i, j), X[j])) > 0.002) far += 1; }
        }
        assert.ok(n > 200 * 20 && far === 0, `${far} of ${n} samples over 2 mm`);
    } finally {
        fs.rmSync(sess, { recursive: true, force: true });
    }
});
