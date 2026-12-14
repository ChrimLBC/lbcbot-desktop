#!/usr/bin/env node
'use strict';

/**
 * CAP-7p's sync scene: one camera of a render scene (CAP-3) packed as an MP4 the way a phone writes one (tools/captureMp4Make.js: ftyp
 * mp42, a sound track's chunks between the video's, the moov at the end, 90 kHz time, the date written when the file closed), on its own
 * clock: a known offset and rate. The app's own importer (src/main/vtuberCapturePhone.js) takes it in; the offline reader and the sync
 * (tools/capture-calib.js, its own-clock fit) then run as on any session, and `score` sets the fit against what was made. Made data only:
 * never a scene from his records.
 *
 *   node tools/capture-phone-scene.js make <render scene dir> <out root> [--cam 2] [--offset 2400] [--ppm 60]
 *     <out root>/<session id>/: the scene's other cameras (cloned), its truth (the phone's frames as the importer numbers them), the
 *     phone's MP4 taken in; prints the id, where the importer placed it, and the offset and rate the fit has to find.
 *   node tools/capture-phone-scene.js score <phone scene dir> <calib id> [--base <scene dir>:<calib id>]
 *     the fit against the made clock: the offset at the first frame and the rate; each phone frame's time error after the fit (p50 / p95 /
 *     max, at the scene's moves and over all), against the wrists' speed in the phone's picture; the other cameras' offsets and places
 *     against the base solve's. Writes phone-score.json beside the calib.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const M = require('./captureMp4Make');
const C = require('./captureCalib');
const { parseIndex } = require('../src/main/vtuberCapture');
const { addPhoneVideo } = require('../src/main/vtuberCapturePhone');

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readLines = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const ID = '20261210-120000-ca7f00';

async function make(srcDir, outRoot) {
    const K = Number(opt('cam', 2)), OFF = Number(opt('offset', 2400)), PPM = Number(opt('ppm', 60));
    const doc = readJson(path.join(srcDir, 'session.json')), truth = readJson(path.join(srcDir, 'truth.json'));
    const dir = path.join(outRoot, ID);
    if (fs.existsSync(dir)) throw new Error(`${dir} is there already`);
    fs.mkdirSync(dir, { recursive: true });
    const clone = (name) => { if (fs.existsSync(path.join(srcDir, name))) fs.copyFileSync(path.join(srcDir, name), path.join(dir, name), fs.constants.COPYFILE_FICLONE); };
    for (const c of doc.cameras) if (c.k !== K) { clone(`cam-${c.k}.h264`); clone(`cam-${c.k}.idx`); }
    clone('live.jsonl.gz');
    // The phone's samples: the camera's own H.264, its SPS and PPS moved to the avcC as a phone's muxer keeps them, each frame's
    // NAL units as they were (4-byte lengths), its time its exposure on a clock PPM fast.
    const rows = parseIndex(fs.readFileSync(path.join(srcDir, `cam-${K}.idx`), 'utf8'));
    const video = fs.readFileSync(path.join(srcDir, `cam-${K}.h264`));
    const ex = new Map(truth.frames[K].map(([n, e]) => [n, e]));
    const kept = rows.filter((x) => x.size > 0 && ex.has(x.n));
    const E = kept.map((x) => ex.get(x.n));
    for (let i = 1; i < E.length; i += 1) if (!(E[i] > E[i - 1])) throw new Error('frames out of order: a stream with B-frames needs ctts here');
    let sps = null, pps = null;
    const samples = kept.map((x, i) => {
        const nals = M.splitAnnexB(video.subarray(x.offset, x.offset + x.size));
        if (x.key && !sps) { sps = nals.find((n) => (n[0] & 31) === 7); pps = nals.find((n) => (n[0] & 31) === 8); }
        const body = nals.filter((n) => (n[0] & 31) !== 7 && (n[0] & 31) !== 8);
        return { data: M.avccOf(body), key: !!x.key, own: (E[i] - E[0]) * (1 + PPM * 1e-6) };
    });
    if (!sps || !pps) throw new Error('no SPS / PPS on the first keyframe');
    const ticks = samples.map((s) => Math.round(s.own * 90));
    samples.forEach((s, i) => { s.dur = i + 1 < samples.length ? ticks[i + 1] - ticks[i] : Math.round(90000 / 60); });
    const ownMs = (ticks[ticks.length - 1] + samples[samples.length - 1].dur) / 90;
    // The phone's wall clock: OFF ahead at its first frame, running PPM fast; the date written at the close, in whole seconds.
    const origin = doc.clock.origin, endWall = origin + E[0] + OFF + ownMs;
    let aac = 0;
    const audio = { timescale: 48000, samples: [] };
    for (let t = 0; t < ownMs * 48; t += 1024) audio.samples.push({ data: Buffer.alloc(180 + (aac++ % 7) * 20, aac & 255), dur: 1024 });
    const mp4 = M.makeMp4({ video: { w: kept[0].w, h: kept[0].h, timescale: 90000, samples, avcC: M.makeAvcC({ sps: [sps], pps: [pps] }) }, audio, created: M.mp4Date(endWall), perChunk: 30 });
    const file = path.join(outRoot, 'phone-scene.mp4');
    fs.writeFileSync(file, mp4);
    // The session as it was, less the camera that's now the phone's; its truth renumbered as the importer numbers the phone's frames.
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ ...doc, id: ID, cameras: doc.cameras.filter((c) => c.k !== K) }, null, 1));
    fs.writeFileSync(path.join(dir, 'truth.json'), JSON.stringify({ ...truth, frames: { ...truth.frames, [K]: E.map((e, i) => [i, e]) } }));
    const r = await addPhoneVideo({ root: outRoot, id: ID, file, log: (l) => console.log(l) });
    if (!r.ok) throw new Error(`the importer refused it: ${r.code} ${r.why}`);
    if (r.k !== K) throw new Error(`the importer made it camera ${r.k}, not ${K}`);
    const placed = r.camera.phone.placedAt - origin; // (session ms of the first frame, as placed)
    const made = { cam: K, offsetMs: OFF, ppm: PPM, frames: samples.length, bytes: mp4.length, placedBy: r.camera.phone.placedBy, placedMinusTrueMs: r3(placed - E[0]), line: r.line };
    fs.writeFileSync(path.join(dir, 'phone-made.json'), JSON.stringify(made, null, 1));
    console.log(JSON.stringify({ id: ID, dir, ...made }));
}

const q = (v, p) => (v.length ? r3(C.quantile(v, p)) : null);
const stats = (v) => ({ n: v.length, p50: q(v, 0.5), p95: q(v, 0.95), max: v.length ? r3(Math.max(...v)) : null });

function score(dir, calibId) {
    const cal = readJson(path.join(dir, 'calib', calibId, 'calib.json')), truth = readJson(path.join(dir, 'truth.json'));
    const made = readJson(path.join(dir, 'phone-made.json')), K = made.cam;
    const ks = cal.cameras.map((c) => c.k), front = ks[0];
    const camOf = (k) => cal.cameras.find((c) => c.k === k);
    const lag = (k) => {
        const e = new Map(truth.frames[k].map(([n, x]) => [n, x]));
        return C.quantile(readLines(path.join(dir, 'read', cal.reader, `cam-${k}.jsonl.gz`)).filter((x) => Number.isFinite(x.at) && e.has(x.row != null ? x.row : x.n)).map((x) => x.at - e.get(x.row != null ? x.row : x.n)), 0.5);
    };
    const L0 = lag(front);
    const ph = camOf(K), ck = ph.clock;
    const map = { scale: ck.scale, shift: ck.shift };
    // Each phone frame: where the fit puts it on the front camera's clock, against where it truly is (its exposure + the front's lag).
    const sess = readJson(path.join(dir, 'session.json')), cam = sess.cameras.find((c) => c.k === K);
    const rows = readLines(path.join(dir, 'read', cal.reader, `cam-${K}.jsonl.gz`)).filter((x) => x.n != null && Number.isFinite(x.at));
    const tr = C.trackOf(rows, cam);
    const e = new Map(truth.frames[K].map(([n, x]) => [n, x]));
    const nOf = rows.map((x) => (x.row != null ? x.row : x.n));
    const moves = (truth.moves || []).filter((m) => m.list != null);
    const inMove = (t) => moves.some((m) => t >= m.start && t < m.end);
    const errs = [], atMoves = [], bySpeed = new Map();
    const BINS = [[0, 100], [100, 300], [300, 1000], [1000, Infinity]];
    const J = tr.J, W = [15, 16];
    for (let i = 0; i < tr.n; i += 1) {
        const ex = e.get(nOf[i]);
        if (ex == null) continue;
        const err = C.clockAt(map, tr.at[i]) - ph.d - (ex + L0);
        errs.push(Math.abs(err));
        if (inMove(ex)) atMoves.push(Math.abs(err));
        // (The wrists' speed in the phone's picture, px a second, from the frames either side.)
        if (i > 0 && i + 1 < tr.n) {
            let v = 0;
            for (const j of W) {
                const a = (i - 1) * J + j, b = (i + 1) * J + j;
                if (!tr.ok[a] || !tr.ok[b]) continue;
                v = Math.max(v, Math.hypot(tr.pos[b * 2] - tr.pos[a * 2], tr.pos[b * 2 + 1] - tr.pos[a * 2 + 1]) / ((tr.at[i + 1] - tr.at[i - 1]) / 1000));
            }
            const bin = BINS.findIndex(([lo, hi]) => v >= lo && v < hi);
            if (!bySpeed.has(bin)) bySpeed.set(bin, { t: [], px: [] });
            bySpeed.get(bin).t.push(Math.abs(err)); bySpeed.get(bin).px.push((Math.abs(err) / 1000) * v);
        }
    }
    const first = tr.at[0], firstEx = e.get(nOf[0]);
    const trueD0 = first - (firstEx + L0);
    const out = {
        calib: calibId, made,
        offset: { trueAtFirstMs: r3(trueD0), fitAtFirstMs: r3(ck.offsetStartMs), errorMs: r3(ck.offsetStartMs - trueD0) },
        rate: { truePpm: made.ppm, fitPpm: r3(ck.ppm), errorPpm: r3(ck.ppm - made.ppm), motionPpm: ck.motion && ck.motion.ppm, motionSePpm: ck.motion && ck.motion.line.sePpm, epipolarPpm: (ck.epipolar || []).map((e) => [e.span, e.ppm, e.e0, e.n, e.rms]) },
        timingMs: { atMoves: stats(atMoves), all: stats(errs) },
        bySpeed: BINS.map(([lo, hi], b) => { const x = bySpeed.get(b) || { t: [], px: [] }; return { pxPerS: `${lo}-${hi === Infinity ? '' : hi}`, timingMs: stats(x.t), px: stats(x.px) }; }),
        cams: cal.cameras.map((c) => ({ k: c.k, d: c.d, f: r3(c.f), centre: c.centre })),
        residual: cal.residual,
    };
    const base = opt('base');
    if (base) {
        const [bDir, bId] = [base.slice(0, base.lastIndexOf(':')), base.slice(base.lastIndexOf(':') + 1)];
        const bc = readJson(path.join(bDir, 'calib', bId, 'calib.json'));
        out.base = { calib: bId, cams: bc.cameras.map((c) => ({ k: c.k, d: c.d, f: r3(c.f), centre: c.centre })), residual: bc.residual };
        out.othersVsBase = cal.cameras.filter((c) => c.k !== K).map((c) => {
            const b = bc.cameras.find((x) => x.k === c.k);
            return { k: c.k, dMs: r3(c.d - b.d), fPct: r3((100 * (c.f - b.f)) / b.f), centreMm: r3(1000 * Math.hypot(...c.centre.map((x, i) => x - b.centre[i]))) };
        });
    }
    fs.writeFileSync(path.join(dir, 'calib', calibId, 'phone-score.json'), JSON.stringify(out, null, 1));
    console.log(JSON.stringify(out, null, 1));
}

(async () => {
    const [cmd, a, b] = argv;
    if (cmd === 'make' && a && b) await make(path.resolve(a), path.resolve(b));
    else if (cmd === 'score' && a && b) score(path.resolve(a), b);
    else { console.error('usage: make <render scene dir> <out root> [--cam 2] [--offset 2400] [--ppm 60] | score <phone scene dir> <calib id> [--base <dir>:<id>]'); process.exitCode = 2; }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
