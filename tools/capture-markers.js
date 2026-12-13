#!/usr/bin/env node
'use strict';

/**
 * The stickers (HANDOFF-vtuber-capture CAP-7m; the maths in tools/captureMarkers.js): find them in a session's videos, score the finding
 * on a made scene, triangulate them into the sticker truth (source `marker`) and score it.
 *
 *   node tools/capture-markers.js find <session dir> <reader id> --spec <file | json> [--cams 0,1] [--seconds 60]
 *        [--truth <truth id> [--calib <calib id>: the truth's own by default]] [--prior truth | reader | scene]
 *     every frame of each camera decoded by ffmpeg (rgb24, in order: the k-th frame is the index's k-th kept row) and the six stickers found and
 *     named in it. The naming's prior: the markerless truth projected into the view when --truth is given (the default then: multi-view,
 *     so it is right where the reader in one view is not), else the reader's joints in the same frame; `scene` on a made scene only. Writes <session>/marker/<finder id>/cam-<k>.jsonl.gz: a header,
 *     then {n, at, m: [[u, v, area] | null ×6]} a frame (px, pixel centres at whole numbers). spec: {col: {l, r}} the two tapes' colours.
 *   node tools/capture-markers.js seen <session dir> <finder id> [--min-px 30]
 *     on a made scene (truth.json with stickers.seenOf, the render's ID pass): per camera and sticker, of the frames a camera sees it
 *     (min-px visible px or more), the share found and named right (within the tolerance of its true centre), named wrong (another
 *     sticker's spot, or off), and missed; found where it isn't seen at all; the spot's error p50 / p95.
 *   node tools/capture-markers.js truth <session dir> <finder id> --calib <calib id> [--truth <truth id>] [--cams 0,1,2] [--true-cams]
 *     the sticker truth on the truth's grid (--truth: its grid, and the markerless joints scored against the stickers'), the offsets, the
 *     slides; written to <session>/marker/<finder id>/truth-<calib id>-<key>/ (key: calibration, cameras, truth, grid) (meta.json, track.jsonl.gz as the truth's lines, joints 11-16,
 *     source marker) with score.json on a made scene. --true-cams: the scene's own cameras in place of the solved ones (the method's
 *     floor, a check only: never written as truth).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');
const C = require('./captureCalib');
const T = require('./captureTruth');
const S = require('./captureScene');
const M = require('./captureMarkers');
const CT = require('./capture-truth');

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const r = (x, k = 100) => (x == null || !Number.isFinite(x) ? null : Math.round(x * k) / k);
const readLines = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const { parseIndex } = require('../src/main/vtuberCapture');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const safeId = (id) => { if (!/^[A-Za-z0-9._-]+$/.test(String(id || '')) || /^\.+$/.test(id)) throw new Error(`not an id: ${id}`); return id; };
const pcts = (l) => ({ n: l.length, p50: r(C.quantile(l, 0.5)), p95: r(C.quantile(l, 0.95)) });
const log = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const readerRows = (dir, readId, k) => readLines(path.join(dir, 'read', safeId(readId), `cam-${k}.jsonl.gz`)).filter((x) => x.n != null && Number.isFinite(x.at));
const markerRows = (dir, fid, k) => readLines(path.join(dir, 'marker', safeId(fid), `cam-${k}.jsonl.gz`));
const bridged = (tr, i, j) => !!(tr.flags && tr.flags[i * T.NJ + j] & T.F.BRIDGED);
/** A calibration the stickers can use: CAP-4's checks, and one pose a camera for the session (a bumped camera's segments: not yet). */
const calibOf = (dir, calibId, ks) => {
    const cal = readJson(path.join(dir, 'calib', safeId(calibId), 'calib.json'));
    if (Array.isArray(cal.segments) && cal.segments.length > 1) throw new Error(`calibration ${calibId} has ${cal.segments.length} segments (a camera moved): the stickers use one pose a camera`);
    if (ks) CT.checkCalib(cal, ks);
    return cal;
};
const camsIn = (dir, fid) => fs.readdirSync(path.join(dir, 'marker', safeId(fid))).map((f) => /^cam-(\d+)\.jsonl\.gz$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);

/* ---- find --------------------------------------------------------------------------------------------------------------------------- */

/** One camera: ffmpeg's frames in order, each found against its reader row's joints. */
async function findCam(dir, readId, k, model, { seconds = Infinity, priorFn = M.priorOf } = {}) {
    const rows = readerRows(dir, readId, k), byN = new Map(rows.map((x) => [x.n, x]));
    if (!rows.length) throw new Error(`camera ${k}: no reader rows`);
    // (ffmpeg's k-th frame is the index's k-th KEPT row: a dropped row has no bytes in the video, as capture-read.js reads it.)
    const sc = readJson(path.join(dir, 'session.json')).cameras.find((c) => c.k === k);
    if (!sc) throw new Error(`camera ${k}: not in session.json`);
    const kept = parseIndex(fs.readFileSync(path.join(dir, sc.index), 'utf8')).filter((x) => !x.dropped && x.size > 0);
    const w = rows[0].w, h = rows[0].h, size = w * h * 3, t0 = rows[0].at;
    const ff = spawn('ffmpeg', ['-v', 'error', '-f', 'h264', '-i', path.join(dir, sc.video || `cam-${k}.h264`), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errText = '', spawnErr = null;
    ff.stderr.on('data', (d) => { errText = (errText + d).slice(-2000); });
    ff.on('error', (e) => { spawnErr = e; });
    const frames = [], ns = [], buf = Buffer.allocUnsafe(size), began = Date.now();
    let fill = 0, n = 0, stop = false, overflow = 0, missing = 0;
    const handle = () => {
        const rn = kept[n] ? kept[n].n : null, row = rn == null ? null : byN.get(rn);
        if (row && row.at - t0 > seconds * 1000) { stop = true; return; }
        if (!row) { missing += 1; return; }
        const f = M.frameOf(buf, w, h, model, priorFn(row, k), row.at);
        if (f.overflow) overflow += 1;
        frames.push(f); ns.push(rn);
    };
    for await (const chunk of ff.stdout) {
        let off = 0;
        while (off < chunk.length && !stop) {
            const take = Math.min(size - fill, chunk.length - off);
            chunk.copy(buf, fill, off, off + take);
            fill += take; off += take;
            if (fill === size) { handle(); n += 1; fill = 0; }
        }
        if (stop) { ff.kill('SIGTERM'); break; }
    }
    await new Promise((res) => { if (ff.exitCode != null || ff.signalCode != null || spawnErr) res(); else { ff.on('close', res); ff.on('error', res); } });
    if (spawnErr) throw new Error(`camera ${k}: ffmpeg didn't start: ${spawnErr.message}`);
    if (!stop && n < kept.length) throw new Error(`camera ${k}: ${n} frames decoded, the index keeps ${kept.length}`);
    // (More frames than kept rows: a crashed session's video past its last row, which the index never names: left out.)
    if (!stop && n > kept.length) log(`camera ${k}: ${n - kept.length} frames past the index's last row left out`);
    if (!stop && ff.exitCode !== 0) throw new Error(`camera ${k}: ffmpeg ${ff.exitCode}: ${errText.slice(-300)}`);
    const named = M.nameFrames(frames), out = named.map((m, i) => ({ n: ns[i], at: frames[i].at, m: m.map((q) => (q ? [r(q[0]), r(q[1]), q[2]] : null)), ...(frames[i].swapped ? { sw: 1 } : {}) }));
    const found = named.reduce((a, m) => a + m.filter(Boolean).length, 0);
    log(`camera ${k}: ${n} frames decoded, ${frames.length} with reader rows (${missing} without), ${found} stickers named, ${overflow} overflowed, ${((Date.now() - began) / 1000).toFixed(1)} s`);
    return out;
}

/**
 * The naming's prior a frame (M.priorOf's shape): `reader`, the reader's joints in that frame; `truth`, the markerless truth's joints
 * (--truth <id> [--calib <id>, the truth's own by default]: its multi-view samples only, a bridged one left out) projected into the camera at the frame's instant, the
 * reader's where the truth has none; `scene`, a made scene's own joints (a check of the colour alone, never for truth).
 */
function priorOf(dir, kind) {
    if (kind === 'reader') return { priorFn: (row) => M.priorOf(row), priorInfo: { kind } };
    const P = C.newProj(false);
    const fromPts = (row, pts) => {
        const base = M.priorOf(row), got = pts.map((p, j) => p || base.pts[j]);
        const sw = got[0] && got[3] ? Math.hypot(got[0][0] - got[3][0], got[0][1] - got[3][1]) : 0, W = row.w || 1920;
        return { pts: got, scale: sw > 0.02 * W ? Math.min(0.3 * W, Math.max(0.06 * W, sw)) : base.scale };
    };
    if (kind === 'scene') {
        const truth = readJson(path.join(dir, 'truth.json')), lag = new Map();
        return {
            priorInfo: { kind },
            priorFn: (row, k) => {
                const cam = truth.cameras.find((c) => c.k === k);
                if (!lag.has(k)) lag.set(k, { ex: new Map(truth.frames[k].map(([n, e]) => [n, e])) });
                const e = lag.get(k).ex.get(row.n), Tt = e == null ? null : S.truthAt(truth.track, e);
                const pts = M.POSE_OF.map((j) => {
                    if (!Tt || !Tt.pose || !Tt.pose[j]) return null;
                    const x = C.add(C.mulRv(cam.R, Tt.pose[j]), cam.t);
                    return x[2] > 0 ? [cam.K.fx * (x[0] / x[2]) + cam.K.cx, cam.K.fy * (x[1] / x[2]) + cam.K.cy] : null;
                });
                return fromPts(row, pts);
            },
        };
    }
    if (kind === 'truth') {
        const tid = safeId(opt('truth')), meta = readJson(path.join(dir, 'truth', tid, 'meta.json')), g = meta.grid;
        const calibId = safeId(opt('calib') || meta.calib), ksT = Array.isArray(meta.cameras) ? meta.cameras.map((c) => (typeof c === 'number' ? c : c.k)) : null;
        const cal = calibOf(dir, calibId, ksT);
        if (meta.calib && meta.calib !== calibId) throw new Error(`truth ${tid} was made with calibration ${meta.calib}, not ${calibId}`);
        const tr = T.parseLines(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'truth', tid, 'track.jsonl.gz'))).toString('utf8'), g.n);
        const camOf = new Map();
        return {
            priorInfo: { kind, truth: tid, calib: calibId },
            priorFn: (row, k) => {
                // (A camera the truth left out, e.g. one that failed CAP-4's checks: the reader's own joints name its stickers.)
                if (ksT && !ksT.includes(k)) return M.priorOf(row);
                if (!camOf.has(k)) camOf.set(k, CT.camsOf(cal, [k])[0]);
                const cam = camOf.get(k), f = (row.at - cam.d - g.t0) / g.stepMs, i = Math.floor(f), u = f - i;
                const pts = M.POSE_OF.map((j) => {
                    if (!(i >= 0 && i + 1 < g.n) || !T.has(tr, i, j) || !T.has(tr, i + 1, j) || bridged(tr, i, j) || bridged(tr, i + 1, j)) return null;
                    const a = T.at3(tr, i, j), b = T.at3(tr, i + 1, j), X = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
                    return C.projJ(cam, X, P) ? [P.u, P.v] : null;
                });
                return fromPts(row, pts);
            },
        };
    }
    throw new Error(`no prior ${kind} (reader, truth or scene)`);
}

async function findCmd(dir, readId) {
    const specArg = opt('spec');
    if (!specArg) throw new Error('--spec <file | json> is needed (the tapes\' colours)');
    const spec = JSON.parse(fs.existsSync(specArg) ? fs.readFileSync(specArg, 'utf8') : specArg);
    const model = M.colourModel(spec);
    const ks = opt('cams') ? opt('cams').split(',').map(Number) : fs.readdirSync(path.join(dir, 'read', safeId(readId))).map((f) => /^cam-(\d+)\.jsonl\.gz$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
    const seconds = opt('seconds') ? Number(opt('seconds')) : Infinity;
    const priorKind = opt('prior', opt('truth') ? 'truth' : 'reader'), { priorFn, priorInfo } = priorOf(dir, priorKind);
    const fid = `m${M.FINDER_V}-${priorKind}-${crypto.createHash('sha256').update(JSON.stringify({ readId, ks, col: spec.col, v: M.FINDER_V, seconds, priorInfo })).digest('hex').slice(0, 10)}`;
    const outDir = path.join(dir, 'marker', fid);
    if (fs.existsSync(outDir)) throw new Error(`${outDir} is there already`);
    const tmp = `${outDir}.part-${process.pid}`;
    fs.mkdirSync(tmp, { recursive: true });
    try {
        for (const k of ks) {
            const rows = await findCam(dir, readId, k, model, { seconds, priorFn });
            const head = { kind: 'lbcbot-capture-marker', v: 1, source: 'marker', finder: M.FINDER_V, reader: readId, prior: priorInfo, k, spec: { col: spec.col }, names: M.NAMES, units: 'px, pixel centres at whole numbers (OpenCV); area in px', made: new Date().toISOString() };
            fs.writeFileSync(path.join(tmp, `cam-${k}.jsonl.gz`), zlib.gzipSync([head, ...rows].map((x) => JSON.stringify(x)).join('\n') + '\n'));
        }
        fs.renameSync(tmp, outDir);
    } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw e;
    }
    console.log(JSON.stringify({ id: fid, dir: outDir, cams: ks }));
}

/* ---- seen --------------------------------------------------------------------------------------------------------------------------- */

function seenCmd(dir, fid) {
    const truth = readJson(path.join(dir, 'truth.json')), st = truth.stickers;
    if (!st || !st.seenOf) throw new Error('not a scene with stickers (truth.json has no stickers.seenOf)');
    const minPx = Number(opt('min-px', 30)), ks = camsIn(dir, fid);
    const cell = () => ({ seen: 0, right: 0, found: 0, wrongName: 0, off: 0, missed: 0, tiny: 0, tinyFound: 0, unseenFound: 0, err: [] });
    const byCam = {}, all = M.NAMES.map(cell);
    for (const k of ks) {
        const rows = new Map(markerRows(dir, fid, k).filter((x) => x.n != null).map((x) => [x.n, x]));
        const cam = truth.cameras.find((c) => c.k === k), cells = M.NAMES.map(cell);
        for (const [n, list] of st.seenOf[k] || st.seenOf[String(k)] || []) {
            const row = rows.get(n);
            if (!row || !row.m) continue;
            for (let j = 0; j < 6; j += 1) {
                const t = list[j], f = row.m[j], tol = t ? Math.max(8, 0.5 * Math.sqrt(t[0])) : 8;
                for (const c of [cells[j], all[j]]) {
                    if (t && t[0] >= minPx) {
                        c.seen += 1;
                        // (Found at all: a spot of its side's colour at its centre, under any of the side's names: the colour's share, apart from the naming.)
                        if ([0, 1, 2].some((q) => { const g2 = row.m[(j < 3 ? 0 : 3) + q]; return g2 && Math.hypot(g2[0] - t[1], g2[1] - t[2]) <= tol; })) c.found += 1;
                        if (!f) { c.missed += 1; continue; }
                        const d = Math.hypot(f[0] - t[1], f[1] - t[2]);
                        if (d <= tol) { c.right += 1; c.err.push(d); continue; }
                        // (Named wrong: the spot is another sticker's.)
                        const other = list.some((o, q) => q !== j && o && Math.hypot(f[0] - o[1], f[1] - o[2]) <= Math.max(8, 0.5 * Math.sqrt(o[0])));
                        if (other) c.wrongName += 1; else c.off += 1;
                    } else if (t) { c.tiny += 1; if (f) c.tinyFound += 1; } else if (f) c.unseenFound += 1;
                }
            }
        }
        byCam[k] = { name: cam && cam.name, yawDeg: cam && cam.yawDeg, joints: Object.fromEntries(M.NAMES.map((nm, j) => [nm, summary(cells[j])])), total: summary(sum(cells)) };
    }
    const out = { finder: fid, minPx, tolerance: 'max(8 px, half the square root of the visible px)', byCam, all: Object.fromEntries(M.NAMES.map((nm, j) => [nm, summary(all[j])])), total: summary(sum(all)) };
    fs.writeFileSync(path.join(dir, 'marker', fid, 'seen.json'), JSON.stringify(out, null, 1));
    console.log(JSON.stringify({ total: out.total, byCam: Object.fromEntries(Object.entries(byCam).map(([k, v]) => [k, { yaw: v.yawDeg, total: v.total, rate: Object.fromEntries(Object.entries(v.joints).map(([nm, c]) => [nm, c.rate])) }])) }, null, 1));
}
function sum(cells) {
    const s = { seen: 0, right: 0, found: 0, wrongName: 0, off: 0, missed: 0, tiny: 0, tinyFound: 0, unseenFound: 0, err: [] };
    for (const c of cells) for (const k of Object.keys(s)) { if (k === 'err') s.err.push(...c.err); else s[k] += c[k]; }
    return s;
}
function summary(c) {
    return { seen: c.seen, rate: c.seen ? r((100 * c.right) / c.seen) : null, foundRate: c.seen ? r((100 * c.found) / c.seen) : null, wrongName: c.wrongName, off: c.off, missed: c.missed, tiny: c.tiny, tinyFound: c.tinyFound, unseenFound: c.unseenFound, errPx: pcts(c.err) };
}

/* ---- truth -------------------------------------------------------------------------------------------------------------------------- */

/** The render's stickers at choreo time t (linear between the track's samples), world m. */
function stickersAt(track, t) {
    const s = track.samples, f = (t - track.t0) / (1000 / track.hz);
    if (!(f >= 0) || f > s.length - 1) return null;
    const i = Math.min(s.length - 2, Math.floor(f)), u = f - i, a = s[i].stickers, b = (s[i + 1] || s[i]).stickers;
    return a && b ? a.map((p, j) => [p[0] + (b[j][0] - p[0]) * u, p[1] + (b[j][1] - p[1]) * u, p[2] + (b[j][2] - p[2]) * u]) : null;
}

async function truthCmd(dir, fid) {
    const calibId = safeId(opt('calib')), cal0 = readJson(path.join(dir, 'calib', calibId, 'calib.json'));
    const ks = opt('cams') ? opt('cams').split(',').map(Number) : camsIn(dir, fid).filter((k) => cal0.cameras.some((c) => c.k === k));
    const cal = calibOf(dir, calibId, ks);
    const scene = fs.existsSync(path.join(dir, 'truth.json')) ? readJson(path.join(dir, 'truth.json')) : null;
    let cams = CT.camsOf(cal, ks);
    const trueCams = flag('true-cams');
    if (trueCams && !scene) throw new Error('--true-cams needs a made scene (truth.json)');
    if (trueCams) {
        // (The scene's own cameras in the front's axes, at the solved offsets: the method's floor.)
        const front = scene.cameras.find((c) => c.k === ks[0]);
        cams = cams.map((cam) => {
            const tc = scene.cameras.find((c) => c.k === cam.k), R = C.mul3(tc.R, C.tr3(front.R)), t = C.sub(tc.t, C.mulRv(R, front.t));
            return { ...cam, R, t, f: tc.K.fx, cx: tc.K.cx, cy: tc.K.cy, k1: 0, k2: 0 };
        });
    }
    const rows = ks.map((k) => markerRows(dir, fid, k).filter((x) => x.n != null && x.m));
    const tracks = rows.map((rs, c) => M.markerTrack(rs, cams[c]));
    const truthId = opt('truth'), tmeta = truthId ? readJson(path.join(dir, 'truth', safeId(truthId), 'meta.json')) : null;
    const grid = tmeta ? { t0: tmeta.grid.t0, step: tmeta.grid.stepMs, n: tmeta.grid.n } : (() => {
        const a = Math.max(...tracks.map((tr, c) => tr.at[0] - cams[c].d)), b = Math.min(...tracks.map((tr, c) => tr.at[tr.n - 1] - cams[c].d));
        return { t0: a, step: 1000 / 60, n: Math.max(0, Math.floor((b - a) / (1000 / 60))) };
    })();
    const began = Date.now();
    const series = M.markerSeries(tracks, cams, grid), off = M.solveOffsets(series), J = M.jointsOf(series, off), sl = M.slides(series, off, { hz: 1000 / grid.step });
    const views = series.nv, hidden = M.NAMES.map((_, j) => { let h = 0; for (let i = 0; i < series.n; i += 1) if (views[i * 6 + j] < 2) h += 1; return r((100 * h) / series.n); });
    const out = {
        kind: 'lbcbot-capture-marker-truth', v: 1, source: 'marker', finder: fid, calib: calibId, trueCams, cams: ks, grid, ms: Date.now() - began,
        offsets: off, slides: sl.map((x) => ({ ...x, fromS: r((grid.t0 + x.from * grid.step) / 1000), toS: r((grid.t0 + x.to * grid.step) / 1000), shift: r(x.shift, 1e4) })),
        hiddenPct: Object.fromEntries(M.NAMES.map((nm, j) => [nm, hidden[j]])),
        dropped: Array.from(series.dropped).reduce((a, b) => a + b, 0),
    };
    if (scene && scene.stickers) out.score = scoreTruth(dir, scene, ks, cams, tracks, rows, series, J, truthId, tmeta);
    // (Written as truth: the joints 11-16 in the truth's lines, source marker. A --true-cams run is a check, never written.)
    if (!trueCams) {
        const key = crypto.createHash('sha256').update(JSON.stringify({ calibId, ks, truthId, grid })).digest('hex').slice(0, 8);
        const odir = path.join(dir, 'marker', fid, `truth-${calibId}-${key}`), tmp = `${odir}.part-${process.pid}`;
        if (fs.existsSync(odir)) throw new Error(`${odir} is there already`);
        fs.mkdirSync(tmp, { recursive: true });
        const s = T.newSeries(grid.n);
        for (let i = 0; i < grid.n; i += 1) for (let j = 0; j < 6; j += 1) {
            const x = (i * 6 + j) * 3;
            if (!Number.isFinite(J.X[x])) continue;
            const pj = M.POSE_OF[j], q = i * T.NJ + pj;
            s.X[q * 3] = J.X[x]; s.X[q * 3 + 1] = J.X[x + 1]; s.X[q * 3 + 2] = J.X[x + 2];
            s.sig[q] = Math.max(1e-4, (series.err[i * 6 + j] || 1) / cams[0].f * 2.5);
            s.nv[q] = series.nv[i * 6 + j];
        }
        try {
        fs.writeFileSync(path.join(tmp, 'track.jsonl.gz'), zlib.gzipSync(T.frameLines(s, grid)));
        fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ ...out, score: undefined, format: 'track.jsonl.gz: the truth\'s lines {i, t, j: [[joint, x, y, z, sigma, views, flags]]} (0.1 mm), joints 11-16 (shoulders, elbows, wrists) from the stickers and the offsets; sigma: the worst reprojection (px) at the front\'s focal, ×2.5 m', joints: M.POSE_OF }, null, 1));
        if (out.score) fs.writeFileSync(path.join(tmp, 'score.json'), JSON.stringify(out.score, null, 1));
        fs.renameSync(tmp, odir);
        } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
        out.dir = odir;
    }
    console.log(JSON.stringify({ ...out, offsets: Object.fromEntries(Object.entries(off.sides).map(([s, o]) => [s, { le: r(o.le, 1e4), F: r(o.F, 1e4), ls: r(o.ls, 1e4), lw: o.lw, n: o.n, range: r(o.range, 1e4), solvedLe: o.solvedLe, solvedLs: o.solvedLs }])), width: r(off.width, 1e4), swing: off.swing && off.swing.map((x) => r(x)) }, null, 1));
}

/**
 * The sticker truth against the scene's (cm, at the best scale, in the front's axes): the bands' centres, the joints from the offsets,
 * the offsets against the true ones, and with a markerless truth: it against the scene and against the stickers' joints, same samples.
 */
function scoreTruth(dir, scene, ks, cams, tracks, rows, series, J, truthId, tmeta) {
    // (The front's lag: the session clock less the exposure, from the finder rows' frames, as the truth's scorer does it.)
    const fk = ks[0], front = scene.cameras.find((c) => c.k === fk);
    const ex = new Map(scene.frames[fk].map(([n, e]) => [n, e])), lagv = [];
    for (const x of rows[0]) if (ex.has(x.n) && Number.isFinite(x.at)) lagv.push(x.at - ex.get(x.n));
    const lag0 = C.quantile(lagv, 0.5) - cams[0].d, best = CT.bestScale(scene, cams, ks, fk);
    const toFront = (X) => C.add(C.mulRv(front.R, X), front.t), cm = (a, b) => C.norm(C.sub(a, b)) * 100;
    const mk = truthId ? T.parseLines(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'truth', truthId, 'track.jsonl.gz'))).toString('utf8'), tmeta.grid.n) : null;
    const E = (keys) => Object.fromEntries(keys.map((k) => [k, M.NAMES.map(() => [])]));
    const e = E(['bands', 'joints', 'markerless', 'mlVsMarker', 'jointsWhereMl', 'offsetTrue']);
    for (let i = 0; i < series.n; i += 1) {
        const t = series.grid.t0 + i * series.grid.step - lag0, Tt = S.truthAt(scene.track, t), St = stickersAt(scene.track, t);
        if (!Tt || !Tt.pose || !St) continue;
        for (let j = 0; j < 6; j += 1) {
            const b = M.at3(series, i, j), tj = toFront(Tt.pose[M.POSE_OF[j]]);
            if (b) e.bands[j].push(cm(C.scale(b, best), toFront(St[j])));
            const x = (i * 6 + j) * 3, Jx = Number.isFinite(J.X[x]) ? [J.X[x], J.X[x + 1], J.X[x + 2]] : null;
            if (Jx) e.joints[j].push(cm(C.scale(Jx, best), tj));
            if (mk && T.has(mk, i, M.POSE_OF[j])) {
                const m = T.at3(mk, i, M.POSE_OF[j]);
                e.markerless[j].push(cm(C.scale(m, best), tj));
                if (Jx) { e.mlVsMarker[j].push(cm(C.scale(m, best), C.scale(Jx, best))); e.jointsWhereMl[j].push(cm(C.scale(Jx, best), tj)); }
            }
        }
    }
    // (The true offsets: each band's distance from its joint along the bone, the scene's own, medians.)
    const offTrue = { l: { ls: [], le: [], lw: [] }, r: { ls: [], le: [], lw: [] } };
    for (const smp of scene.track.samples.filter((_, q) => q % 30 === 0)) {
        if (!smp.stickers) continue;
        for (const s of [0, 1]) {
            const P = smp.pose, St = smp.stickers, sh = P[11 + s], el = P[13 + s], wr = P[15 + s], o = offTrue[s ? 'r' : 'l'];
            o.ls.push(C.norm(C.sub(St[s * 3], sh))); o.le.push(C.norm(C.sub(el, St[s * 3 + 1]))); o.lw.push(C.norm(C.sub(wr, St[s * 3 + 2])));
        }
    }
    const P = (l) => Object.fromEntries(M.NAMES.map((nm, j) => [nm, pcts(l[j])]));
    const all = (l) => pcts(l.flat());
    return {
        bestScale: r(best, 1e5), lag0: r(lag0),
        bands: P(e.bands), bandsAll: all(e.bands), joints: P(e.joints), jointsAll: all(e.joints),
        ...(mk ? { markerless: P(e.markerless), markerlessAll: all(e.markerless), markerlessVsMarker: P(e.mlVsMarker), markerlessVsMarkerAll: all(e.mlVsMarker), jointsWhereMarkerless: all(e.jointsWhereMl) } : {}),
        offsetsTrue: Object.fromEntries(Object.entries(offTrue).map(([s, o]) => [s, Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r(C.quantile(v, 0.5), 1e4)]))])),
        units: 'cm; offsetsTrue in m',
    };
}

async function main() {
    const [cmd, dir, id] = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
    if (!cmd || !dir || !id) { console.error(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(2); }
    const sessionDir = path.resolve(dir);
    if (cmd === 'find') await findCmd(sessionDir, id);
    else if (cmd === 'seen') seenCmd(sessionDir, id);
    else if (cmd === 'truth') await truthCmd(sessionDir, id);
    else throw new Error(`no command ${cmd}`);
}

if (require.main === module) main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
module.exports = { stickersAt };
