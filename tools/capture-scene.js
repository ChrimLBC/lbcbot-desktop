#!/usr/bin/env node
'use strict';

/**
 * Scenes with their true 3D (HANDOFF-vtuber-capture CAP-3, capture-plan.md §2.2, §2.4). Plain Node; the maths is tools/captureScene.js.
 *
 *   node tools/capture-scene.js score <scene dir> <reader id> [--standin <session dir>/read/<reader id>]
 *     the reader against a rendered scene's truth: writes <scene>/score-<reader id>.json (the hit rate a joint and a camera, a group's misses
 *     by view angle, side swaps) and <scene>/noise-<reader id>.json (the reader-noise model fitted from it; with --standin, the stand-ins'
 *     phantom rate: a person read where there's only a barcode).
 *   node tools/capture-scene.js paper --motion <v1 record .json.gz | truth.json> --noise <noise.json> --out <new dir> [--cams 4] [--seed 7]
 *     a paper scene: the motion's 3D seen by 2-4 virtual cameras (known lenses, places, offsets, 30 and 60 fps), each frame's reading made
 *     by the noise model, in the reader's own format: <out>/session.json, truth.json (the 3D, the cameras, the offsets, each frame's
 *     exposure), read/paper-<model>/cam-<k>.jsonl.gz, and noise-events.jsonl.gz (what the noise did, for later checks).
 *     A scene made from his records holds his motion: it lives in the app's data (vtuber-scenes/), never in the repo, never uploaded.
 *     CAP-4's scenes: [--loop n] the motion n times over; [--bump k:atS:yawDeg:pitchDeg:dxCm:dyCm:dzCm] camera k knocked at atS seconds
 *     (turned about its own axes, moved in the world; truth.json's camera carries bump { atMs, R, t, pos }); [--layout add] the first three
 *     cameras and a fourth, the high camera's device in another place (a stored lens to reuse); [--wand] a bright dot waved in front of the
 *     chest, each row's dot [x, y, peak] (MediaPipe's normalised picture units, null when out of the picture), its path in truth.wand.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const S = require('./captureScene');
const L = require('./captureReadLib');

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const r = (x, k) => (x == null || !Number.isFinite(x) ? null : Math.round(x * k) / k);

const readLines = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const readJson = (file) => JSON.parse(file.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(file)).toString('utf8') : fs.readFileSync(file, 'utf8'));

/* ---- Score ------------------------------------------------------------------------------------------------------------------------- */

function score(sceneDir, readId, standinRead) {
    const truth = readJson(path.join(sceneDir, 'truth.json'));
    const dir = path.join(sceneDir, 'read', readId);
    const cams = [], scores = [];
    const rate = (j) => (j.inPic ? r(j.hit / j.inPic, 1000) : null);
    for (const cam of truth.cameras) {
        const file = path.join(dir, `cam-${cam.k}.jsonl.gz`);
        if (!fs.existsSync(file)) continue;
        const frames = readLines(file).filter((x) => x.row != null && x.n != null);
        const exposure = new Map(truth.frames[cam.k].map(([n, e]) => [n, e]));
        const s = S.scoreCamera(truth, cam, frames, exposure);
        scores.push(s);
        cams.push({
            k: cam.k, name: cam.name, yawDeg: cam.yawDeg, fps: cam.fps, frames: frames.length,
            groups: Object.fromEntries(S.GROUPS.map((g) => [g, { inPic: s.groups[g].inPic, hit: rate(s.groups[g]), misread: s.groups[g].inPic ? r(s.groups[g].misread / s.groups[g].inPic, 1000) : null }])),
            pose: s.perJoint.map((j, i) => ({ joint: S.POSE_NAMES[i], inPic: j.inPic, hit: rate(j), medPx: r(L.quantile(j.err, 0.5), 10) })),
            hand: s.handJoint.map((j, i) => ({ joint: S.HAND_NAMES[i], inPic: j.inPic, hit: rate(j), medPx: r(L.quantile(j.err, 0.5), 10) })),
            swaps: { frames: s.swaps.frames, swapped: s.swaps.swapped }, handLabels: s.labels,
        });
    }
    if (!cams.length) throw new Error(`no readings in ${dir}`);
    const model = S.fitNoise(scores);
    model.from = { scene: path.basename(sceneDir), source: truth.source, reader: readId, cameras: cams.map((c) => `${c.name} ${c.yawDeg}° ${c.fps} fps`) };
    if (standinRead) {
        // (The stand-ins hold no person: anything read there is a phantom.)
        const run = readJson(path.join(standinRead, 'read.json'));
        model.phantom = run.cameras.map((c) => ({ k: c.k, frames: c.frames, face: r(c.face / c.frames, 1e4), pose: r(c.pose / c.frames, 1e4), hands: r(c.handsAny / c.frames, 1e4) }));
        model.from.standin = run.session;
    }
    const doc = { kind: 'lbcbot-capture-score', scene: path.basename(sceneDir), reader: readId, hitLineM: S.HIT_M, cameras: cams };
    fs.writeFileSync(path.join(sceneDir, `score-${readId}.json`), JSON.stringify(doc, null, 1), { mode: 0o600 });
    fs.writeFileSync(path.join(sceneDir, `noise-${readId}.json`), JSON.stringify(model, null, 1), { mode: 0o600 });
    for (const c of cams) {
        console.log(`cam ${c.k} ${c.name} ${c.yawDeg}° ${c.fps} fps: ${Object.entries(c.groups).map(([g, v]) => `${g} ${v.hit}`).join(', ')}; swaps ${c.swaps.swapped}/${c.swaps.frames}`);
        console.log(`   pose ${c.pose.map((j) => `${j.joint.replace(/_/g, ' ')} ${j.hit}`).join(' | ')}`);
    }
    console.log(JSON.stringify({ groups: model.groups, swaps: model.swaps, labels: model.handLabelPicture, phantom: model.phantom }));
}

/* ---- Motion ------------------------------------------------------------------------------------------------------------------------ */

/** The hips' place in a paper scene's world (MediaPipe's world joints are about the hips, so the body's own travel is not in them). */
const HIP = Object.freeze([0, 1.0, 0]);
const HZ = 60;
/** The longest gap between two readings a sample is drawn across (ms); longer, the sample is missing. */
const GAP_MS = 120;

/**
 * A v1 record's motion as a 60 Hz track in the scene's world: MediaPipe's pose world (metres about the hips; x right, y down, z away in his
 * camera's picture) turned to the scene's (y up, facing -z): (-x, -y, z) about HIP; each hand's world points (about the hand) moved so its
 * wrist sits on the pose's wrist, the side by which pose wrist its picture wrist is nearer.
 */
function trackFromRecord(rec) {
    const frames = rec.frames.filter((f) => Number.isFinite(f.at)).sort((a, b) => a.at - b.at);
    const turn = (p, base) => [base[0] - p[0], base[1] - p[1], base[2] + p[2]];
    const keys = frames.map((f) => {
        if (!f.pose || !f.pose.world) return { at: f.at, pose: null, hands: { l: null, r: null } };
        const pose = f.pose.world.map((p) => turn(p, HIP));
        const hands = { l: null, r: null };
        const near = (f.hands || []).map((h) => {
            const d = (j) => Math.hypot(h.img[0][0] - f.pose.img[j][0], h.img[0][1] - f.pose.img[j][1]);
            return { h, l: d(15), r: d(16) };
        });
        // (Two hands: the pairing with the smaller sum; one: its nearer wrist.)
        let pairs = [];
        if (near.length >= 2) pairs = near[0].l + near[1].r <= near[0].r + near[1].l ? [['l', near[0]], ['r', near[1]]] : [['r', near[0]], ['l', near[1]]];
        else if (near.length === 1) pairs = [[near[0].l <= near[0].r ? 'l' : 'r', near[0]]];
        for (const [side, { h }] of pairs) {
            const a = pose[side === 'l' ? 15 : 16], w0 = h.world[0];
            hands[side] = h.world.map((q) => [a[0] - (q[0] - w0[0]), a[1] - (q[1] - w0[1]), a[2] + (q[2] - w0[2])]);
        }
        return { at: f.at, pose, hands };
    });
    const t0 = keys[0].at, end = keys[keys.length - 1].at;
    const samples = [];
    let i = 0;
    const lerpList = (a, b, u) => (a && b ? a.map((p, j) => [p[0] + (b[j][0] - p[0]) * u, p[1] + (b[j][1] - p[1]) * u, p[2] + (b[j][2] - p[2]) * u]) : null);
    for (let t = t0; t <= end; t += 1000 / HZ) {
        while (i + 1 < keys.length && keys[i + 1].at <= t) i += 1;
        const a = keys[i], b = keys[Math.min(keys.length - 1, i + 1)];
        const u = b.at > a.at ? (t - a.at) / (b.at - a.at) : 0;
        const ok = b.at - a.at <= GAP_MS;
        samples.push({
            t: r(t - t0, 1000),
            pose: ok ? round(lerpList(a.pose, b.pose, u)) : null,
            hands: { l: ok ? round(lerpList(a.hands.l, b.hands.l, u)) : null, r: ok ? round(lerpList(a.hands.r, b.hands.r, u)) : null },
        });
    }
    return { hz: HZ, t0: 0, samples };
}
const round = (list) => (list ? list.map((p) => [r(p[0], 1e5), r(p[1], 1e5), r(p[2], 1e5)]) : null);

/* ---- Paper scenes ------------------------------------------------------------------------------------------------------------------ */

/** The paper cameras: front, ±45° and a high wide one with lens distortion; 30 and 60 fps; offsets 0-110 ms. `--cams n` takes the first n. */
const PAPER_CAMS = Object.freeze([
    { k: 0, name: 'front', yawDeg: 0, dist: 1.0, rise: 0.15, hfovDeg: 70, fps: 30, offsetMs: 0, phaseMs: 3.1, tsBaseMs: 5e6 },
    { k: 1, name: 'left', yawDeg: 45, dist: 1.1, rise: 0.15, hfovDeg: 78, fps: 30, offsetMs: 40, phaseMs: 11.3, tsBaseMs: 9e6 },
    { k: 2, name: 'right', yawDeg: -45, dist: 1.0, rise: 0.1, hfovDeg: 64, fps: 60, offsetMs: 110, phaseMs: 1.9, tsBaseMs: 2e6 },
    { k: 3, name: 'high', yawDeg: 20, dist: 1.3, rise: 0.55, hfovDeg: 90, k1: -0.08, fps: 60, offsetMs: 75, phaseMs: 7.7, tsBaseMs: 7e6 },
]);

/** CAP-4's added camera: the high camera's device (its lens) on the person's right, low. */
const ADDED_CAM = Object.freeze({ k: 3, name: 'added', device: 'paper-wide', yawDeg: -75, dist: 1.15, rise: 0.3, hfovDeg: 90, k1: -0.08, fps: 30, offsetMs: 25, phaseMs: 5.3, tsBaseMs: 4e6 });

/** The motion n times over (one period: the samples and one step). */
function looped(track, n) {
    if (!(n > 1)) return track;
    const T = track.samples.length * (1000 / track.hz), samples = [];
    for (let m = 0; m < n; m += 1) for (const x of track.samples) samples.push({ ...x, t: r(x.t + m * T, 1000) });
    return { ...track, samples, loop: { n, periodMs: T } };
}

/** The wand's dot (scene ms → world m): a slow Lissajous in front of the chest, the reach of an arm. */
const wandAt = (target, t) => { const s = t / 1000; return [target[0] + 0.38 * Math.sin(2 * Math.PI * 0.131 * s), target[1] + 0.3 * Math.sin(2 * Math.PI * 0.207 * s + 0.5), target[2] - 0.28 + 0.2 * Math.sin(2 * Math.PI * 0.173 * s + 1)]; };

/** A camera knocked: turned by yaw and pitch about its own axes, moved by (dx, dy, dz) cm in the world. */
function bumped(cam, { yawDeg, pitchDeg, dxCm, dyCm, dzCm }) {
    const rad = Math.PI / 180, cy = Math.cos(yawDeg * rad), sy = Math.sin(yawDeg * rad), cp = Math.cos(pitchDeg * rad), sp = Math.sin(pitchDeg * rad);
    const Ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy], Rx = [1, 0, 0, 0, cp, -sp, 0, sp, cp];
    const m3 = (A, B) => { const o = new Array(9); for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) o[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j]; return o; };
    const R = m3(m3(Rx, Ry), cam.R), pos = [cam.pos[0] + dxCm / 100, cam.pos[1] + dyCm / 100, cam.pos[2] + dzCm / 100];
    const t = [0, 1, 2].map((i) => -(R[i * 3] * pos[0] + R[i * 3 + 1] * pos[1] + R[i * 3 + 2] * pos[2]));
    return { ...cam, R, t, pos };
}

/** Where the cameras look: the motion's median chest (0.7 of the way from the hips' middle to the shoulders'). */
function chestOf(track) {
    const xs = [[], [], []];
    for (const s of track.samples) {
        const p = s.pose;
        if (!p || !p[11] || !p[12] || !p[23] || !p[24]) continue;
        for (let a = 0; a < 3; a += 1) xs[a].push(0.15 * (p[23][a] + p[24][a]) + 0.35 * (p[11][a] + p[12][a]));
    }
    return xs.map((v) => L.quantile(v, 0.5));
}

/**
 * Whether `p` (made or not yet) is in a git checkout: `root` (this one) or any folder with a .git above it, links followed and the
 * disk's own letter case (realpath.native) from p's nearest existing folder.
 */
function inACheckout(p, root) {
    let at = path.resolve(p), rest = '';
    while (!fs.existsSync(at)) { rest = path.join(path.basename(at), rest); at = path.dirname(at); }
    const real = path.join(fs.realpathSync.native(at), rest), top = fs.realpathSync.native(root);
    if (real === top || real.startsWith(top + path.sep)) return true;
    for (let d = fs.realpathSync.native(at); ; d = path.dirname(d)) {
        if (fs.existsSync(path.join(d, '.git'))) return true;
        if (path.dirname(d) === d) return false;
    }
}

function paper({ motionFile, noiseFile, out, nCams = 4, seed = 7, loop = 1, bump = null, layout = null, wand = false }) {
    out = path.resolve(out); // (checked and made as one path)
    if (!(nCams >= 2 && nCams <= 4)) throw new Error('--cams 2 to 4');
    const src = readJson(motionFile);
    let track, motion;
    if (src.kind === 'lbcbot-capture-truth') { track = src.track; motion = { kind: 'scene truth', scene: src.source, file: path.basename(motionFile), moves: src.moves || null }; }
    else if (src.kind === 'lbcbot-vtuber-record') { track = trackFromRecord(src); motion = { kind: 'v1 record (local only)', file: path.basename(motionFile), saved: src.saved }; }
    else throw new Error('--motion: a v1 record or a truth.json');
    const model = readJson(noiseFile);
    const modelId = crypto.createHash('sha256').update(JSON.stringify(model)).digest('hex').slice(0, 8);
    const target = chestOf(track);
    const layoutCams = layout === 'add' ? [...PAPER_CAMS.slice(0, 3), ADDED_CAM] : PAPER_CAMS;
    const cams = layoutCams.slice(0, nCams).map((c) => ({ ...S.makeCamera({ ...c, target, jitterMs: 8 }), device: c.device || (c.name === 'high' ? 'paper-wide' : `paper-${c.name}`) }));
    track = looped(track, loop);
    if (bump) {
        const cam = cams.find((c) => c.k === bump.k);
        if (!cam || bump.k === 0) throw new Error(`--bump: no camera ${bump.k} to knock (the front camera, 0, is the origin)`);
        if (!['atS', 'yawDeg', 'pitchDeg', 'dxCm', 'dyCm', 'dzCm'].every((x) => Number.isFinite(bump[x]))) throw new Error('--bump wants k:atS:yawDeg:pitchDeg:dxCm:dyCm:dzCm, all numbers');
        cam.bumpTo = bumped(cam, bump);
        cam.bump = { atMs: bump.atS * 1000, yawDeg: bump.yawDeg, pitchDeg: bump.pitchDeg, moveCm: [bump.dxCm, bump.dyCm, bump.dzCm], R: cam.bumpTo.R, t: cam.bumpTo.t, pos: cam.bumpTo.pos };
    }
    const end = track.t0 + (track.samples.length - 1) * (1000 / track.hz);
    // (A scene made from his records is local only: never inside the repo, where it could be committed.)
    if (inACheckout(out, path.join(__dirname, '..'))) throw new Error('--out is inside a git checkout: scenes live in the app\'s data');
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    fs.mkdirSync(out, { mode: 0o700 }); // (EEXIST: never into a scene that's there)
    const readId = `paper-${modelId}-s${seed}`;
    const readDir = L.makeReadDir(out, readId);
    const origin = Date.UTC(2026, 11, 10, 12, 0, 0);
    const frames = {}, events = [];
    const stats = [];
    for (const cam of cams) {
        const R = S.rng(seed * 1000 + cam.k + 1), N = S.makeNoise(model, seed * 7919 + cam.k + 1);
        const rows = [];
        for (let n = 0; ; n += 1) {
            const e = n * (1000 / cam.fps) + cam.phaseMs;
            if (e > end) break;
            rows.push({ n, e, ts: Math.round((e + cam.tsBaseMs) * 1000), inHand: e + cam.offsetMs + R.next() * cam.jitterMs });
        }
        const times = L.sessionTimes(rows);
        frames[cam.k] = rows.map((x) => [x.n, r(x.e, 1000)]);
        // (Written a few thousand lines at a time, each its own gzip member (gunzip reads them as one stream): a long scene's camera is
        // more text than one string can hold.)
        const file = path.join(readDir, `cam-${cam.k}.jsonl.gz`);
        fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
        let lines = [JSON.stringify(L.readHeader({ id: readId, reader: { paper: true, noise: path.basename(noiseFile), model: modelId, seed }, session: path.basename(out), camera: { k: cam.k, name: cam.name, fps: cam.fps, w: cam.w, h: cam.h } }))];
        let read = 0, poses = 0, hands = 0;
        for (let i = 0; i < rows.length; i += 1) {
            const x = rows[i], T = S.truthAt(track, x.e), seen = cam.bump && x.e >= cam.bump.atMs ? cam.bumpTo : cam;
            const o = {
                n: x.n, at: r(times[i].session, 1000), page: r(times[i].session, 1000), camera: r(x.ts / 1000, 1000), wall: Math.round(origin + x.inHand), readMs: 0,
                w: cam.w, h: cam.h, result: 'read', frame: null, state: null, gate: null, face: null, pose: null, hands: null, row: x.n, inHand: r(x.inHand, 1000),
            };
            if (T && T.pose && S.frontOf(T.pose)) {
                const p = S.paperReading(seen, T, N);
                o.pose = { img: p.pose.img.map((q) => q.map((v) => r(v, 1e6))), world: p.pose.world.map((q) => q.map((v) => r(v, 1e5))) };
                o.hands = p.hands.map((h) => ({ img: h.img.map((q) => q.map((v) => r(v, 1e6))), world: h.world.map((q) => q.map((v) => r(v, 1e5))), label: h.label, score: h.score }));
                poses += 1; hands += o.hands.length ? 1 : 0;
                if (p.events.swapped || p.events.miss.length || p.events.misread.length) events.push(JSON.stringify({ k: cam.k, n: x.n, angle: r(p.angle, 10), ...p.events }));
            }
            if (wand) {
                // (The dot's centre a quarter pixel off at random: a finder's own spread on a sharp dot.)
                const q = S.project(seen, wandAt(target, x.e));
                o.dot = q && q[0] >= 0 && q[0] < cam.w && q[1] >= 0 && q[1] < cam.h ? [r((q[0] + 0.25 * R.gauss()) / cam.w, 1e7), r((q[1] + 0.25 * R.gauss()) / cam.h, 1e7), 230] : null;
            }
            read += 1;
            lines.push(JSON.stringify(o));
            if (lines.length >= 4096) { fs.appendFileSync(file, zlib.gzipSync(lines.join('\n') + '\n')); lines = []; }
        }
        if (lines.length) fs.appendFileSync(file, zlib.gzipSync(lines.join('\n') + '\n'));
        stats.push({ k: cam.k, name: cam.name, fps: cam.fps, frames: read, pose: poses, handsAny: hands });
    }
    const camOut = cams.map((c) => ({
        k: c.k, name: c.name, device: c.device, bump: c.bump || null, fps: c.fps, offsetMs: c.offsetMs, jitterMs: c.jitterMs, phaseMs: c.phaseMs, tsBaseMs: c.tsBaseMs, w: c.w, h: c.h,
        K: c.K, R: c.R, t: c.t, pos: c.pos, cv: 'camera x right, y down, z forward (OpenCV)', hfovDeg: c.hfovDeg, lookAt: target, yawDeg: c.yawDeg,
        pixels: 'pixel centres at whole numbers (OpenCV): MediaPipe\'s normalised x·w - 0.5; K.k1, k2 radial on the normalised point',
    }));
    const truth = {
        kind: 'lbcbot-capture-truth', v: 1, source: 'paper', motion,
        world: 'metres, right-handed, y up; the person faces -z toward the front camera' + (motion.kind.startsWith('v1') ? `; the hips' middle at ${HIP} (his record's world joints are about the hips)` : ''),
        cameras: camOut, pose: S.POSE_NAMES, hand: S.HAND_NAMES, sides: 'the person\'s own: pose 11 is the left shoulder, hands.l the left hand',
        timing: 'frame n of camera k is exposed at e = n·1000/fps + phaseMs (scene ms) and stamped inHand = e + offsetMs + jitter (0-jitterMs); camera ms = e + tsBaseMs; at = the reader\'s session time (captureReadLib sessionTimes)',
        noise: { file: path.basename(noiseFile), model: modelId, seed, from: model.from || null }, track, frames,
        made: { loop, bump, layout, wand }, wand: wand ? { path: 'wandAt in tools/capture-scene.js: chest + (0.38 sin(2π·0.131 s), 0.3 sin(2π·0.207 s + 0.5), -0.28 + 0.2 sin(2π·0.173 s + 1)) m', target } : null,
    };
    fs.writeFileSync(path.join(out, 'truth.json'), JSON.stringify(truth), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(out, 'noise-events.jsonl.gz'), zlib.gzipSync(events.join('\n') + '\n'), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(out, 'session.json'), JSON.stringify({
        kind: 'lbcbot-capture-paper', v: 1, id: path.basename(out), front: 0, clock: { origin }, read: readId,
        cameras: camOut.map((c) => ({ k: c.k, name: c.name, device: c.device, fps: c.fps, w: c.w, h: c.h, video: null, index: null })),
    }, null, 1), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(readDir, 'read.json'), JSON.stringify({ kind: 'lbcbot-capture-read-run', paper: true, reader: readId, cameras: stats }, null, 1), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ out, read: readId, seconds: r(end / 1000, 10), cameras: stats, events: events.length }));
}

if (require.main === module) {
    try {
        if (argv[0] === 'score') score(path.resolve(argv[1]), argv[2], opt('standin') && path.resolve(opt('standin')));
        else if (argv[0] === 'paper') {
            const b = opt('bump') && opt('bump').split(':').map(Number);
            paper({
                motionFile: path.resolve(opt('motion')), noiseFile: path.resolve(opt('noise')), out: path.resolve(opt('out')), nCams: Number(opt('cams', 4)), seed: Number(opt('seed', 7)),
                loop: Number(opt('loop', 1)), layout: opt('layout'), wand: argv.includes('--wand'),
                bump: b ? { k: b[0], atS: b[1], yawDeg: b[2], pitchDeg: b[3], dxCm: b[4], dyCm: b[5], dzCm: b[6] } : null,
            });
        }
        else { console.error('capture-scene: score <scene> <reader id> | paper --motion <file> --noise <file> --out <dir>'); process.exit(2); }
    } catch (e) { console.error(`capture-scene: ${e.message}`); process.exit(1); }
}

module.exports = { PAPER_CAMS, ADDED_CAM, looped, wandAt, bumped, HIP, trackFromRecord, chestOf, paper, score };
