#!/usr/bin/env node
'use strict';

/**
 * Sync and calibration from the person (HANDOFF-vtuber-capture CAP-4, capture-plan.md §2.2, §2.3). Plain Node; the maths is
 * tools/captureCalib.js.
 *
 *   node tools/capture-calib.js solve <session dir> <reader id> [--cams 0,1,2,3] [--focal known|sweep] [--fov 0:70,1:78] [--place 1:45,2:-45]
 *        [--stated truth] [--shoulder <m>] [--frames 300] [--sweep 55,100] [--wand] [--no-drift]
 *     motion sync, the first guess, the bundle adjustment, the scale, the claps, the drift check (and the re-solve of each side of a
 *     split); writes <session>/calib/<calib id>/calib.json. --stated truth takes the stated places (and with --focal known the fields of
 *     view) from a scene's truth.json, as a person would state them. --wand: from the wand's dot instead of the person's joints (the
 *     scale still from the person's shoulders).
 *   node tools/capture-calib.js add <session dir> <reader id> --calib <calib id> --cam <k> [--lens-from <calib.json>:<k>]
 *     camera k added to a solve by resection, the solve's cameras untouched; with --lens-from, its lens as that solve stored it (its
 *     focal length scaled to this camera's width; a different shape of picture is refused). A camera whose fit fails its check
 *     (addCamera's `ok`) is never written.
 *   node tools/capture-calib.js dotreel <out.y4m> [--seconds 4]
 *     made frames (1920×1080 I420, 30 fps) with one bright dot at a known place each frame, and <out.y4m>.dots.json: for the wand finder
 *     through the writer and a decode (node tools/capture-read.js --bitrate <out.json> --y4m <out.y4m> --dot <out.y4m>.dots.json).
 *   node tools/capture-calib.js score <session dir> <calib id>
 *     a solve against the scene's truth.json: offsets, turns, places, focal lengths, the drift split, the claps; writes score.json beside it.
 *
 * The id names the reader, the solver's version and its settings, so a later solve never takes an earlier one's folder. A solve of a scene
 * made from his records stays in the app's data with the scene: never in a checkout, never uploaded.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const C = require('./captureCalib');

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const r = (x, k = 100) => (x == null || !Number.isFinite(x) ? null : Math.round(x * k) / k);
const readLines = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const pairsOpt = (s) => (s ? Object.fromEntries(s.split(',').map((x) => x.split(':').map(Number))) : {});

/** A made scene's true shoulder width (m: the median over its motion's samples), standing in for a length the person typed. */
function trueShoulder(sessionDir) {
    const T = readJson(path.join(sessionDir, 'truth.json'));
    const v = ((T.track && T.track.samples) || []).filter((x) => x.pose && x.pose[11] && x.pose[12]).map((x) => Math.hypot(...[0, 1, 2].map((a) => x.pose[11][a] - x.pose[12][a])));
    if (!v.length) throw new Error('--shoulder truth: the scene has no true motion');
    return Math.round(C.quantile(v, 0.5) * 1e5) / 1e5;
}

/** The readings of cameras `ks`: the person's tracks, the wand's (when asked), each camera's facts, Pose's world shoulder widths. */
function load(sessionDir, readId, ks, { wand = false } = {}) {
    const session = readJson(path.join(sessionDir, 'session.json'));
    const dir = path.join(sessionDir, 'read', readId);
    const shoulders = [], person = [], dots = [], cams = [];
    for (const k of ks) {
        const cam = session.cameras.find((c) => c.k === k);
        if (!cam) throw new Error(`no camera ${k} in the session`);
        const rows = readLines(path.join(dir, `cam-${k}.jsonl.gz`)).filter((x) => x.n != null && Number.isFinite(x.at));
        for (const x of rows) {
            // (World points carry no visibility: the picture's say whether both shoulders were seen.)
            const w = x.pose && x.pose.world, im = x.pose && x.pose.img;
            if (w && w[11] && w[12] && im && im[11] && im[12] && im[11][3] >= 0.7 && im[12][3] >= 0.7) shoulders.push(Math.hypot(w[11][0] - w[12][0], w[11][1] - w[12][1], w[11][2] - w[12][2]));
        }
        const tr = C.trackOf(rows, cam);
        person.push(tr);
        if (wand) dots.push(C.trackOf(rows, cam, { dot: true }));
        cams.push({ k, name: cam.name || `cam${k}`, device: cam.device || cam.label || cam.name || `cam${k}`, fps: Math.round(tr.fps * 100) / 100, w: tr.w, h: tr.h });
    }
    return { session, person, dots, cams, shoulders };
}

/** The stated places and fields from truth.json (a scene's), as the person would state them. */
function stated(sessionDir, ks) {
    const truth = readJson(path.join(sessionDir, 'truth.json'));
    const byK = new Map(truth.cameras.map((c) => [c.k, c]));
    return { place: ks.map((k) => byK.get(k).yawDeg), fov: ks.map((k) => byK.get(k).hfovDeg) };
}

const camOut = (cam, info) => ({
    k: info.k, name: info.name, device: info.device, fps: info.fps, w: cam.w, h: cam.h,
    R: cam.R.map((x) => r(x, 1e12)), t: cam.t.map((x) => r(x, 1e9)), f: r(cam.f, 1e6), cx: cam.cx, cy: cam.cy, k1: r(cam.k1, 1e9), k2: r(cam.k2, 1e9), d: r(cam.d, 1e4),
    centre: C.centreOf(cam).map((x) => r(x, 1e6)), fovDeg: r(C.fovOfFocal(cam.w, cam.f), 1e3),
});
/**
 * An own clock as calib.json keeps it: its own time t is at a + d on the front's clock when retimed = scale·t + shift = a + d. ppm: how
 * much faster its clock ran; offsetStartMs: its own time less the front's at its first frame.
 */
const clockOut = (ck, cam) => ({
    own: true, scale: ck.map.scale, shift: ck.map.shift, ppm: r((1 / ck.map.scale - 1) * 1e6, 100), offsetStartMs: r(ck.first - (C.clockAt(ck.map, ck.first) - cam.d), 100),
    note: 'front ms = scale·(its own ms) + shift - d',
    motion: { coarse: { d: r(ck.fit.coarse.d), peak: r(ck.fit.coarse.peak, 1000), second: r(ck.fit.coarse.second, 1000) }, d0: r(ck.fit.d0, 100), ppm: r(ck.fit.rate * 1e6, 100), pivot: ck.fit.pivot, line: { n: ck.fit.line.n, rms: r(ck.fit.line.rms, 100), sePpm: r(ck.fit.line.sePpm, 100), rateUsed: ck.fit.line.rateUsed }, windows: ck.fit.windows.map((w) => ({ mid: r(w.mid, 1), d: r(w.d, 100), peak: r(w.peak, 1000) })) },
    epipolar: (ck.epipolar || []).map((e) => ({ span: e.span, g: e.g, e0: r(e.e0, 100), ppm: r(e.rate * 1e6, 100), n: e.n, rms: r(e.rms, 100), windows: e.windows.map((w) => ({ mid: r(w.mid, 1), d: r(w.d, 100), n: w.n })) })),
});
const lensOf = (cam) => ({ f: cam.f, k1: cam.k1, k2: cam.k2, w: cam.w, h: cam.h });

/** Reprojection and leave-one-camera-out p50/p95: all, per camera, per group. */
function residualReport(tracks, cams, opts = {}) {
    const res = C.residuals(tracks, cams, { step: opts.step || 3, ...opts });
    const pc = (l) => { const p = C.pcts(l); return { n: p.n, p50: r(p.p50), p95: r(p.p95) }; };
    return {
        reproj: { all: pc(res.reproj.flat()), cams: res.reproj.map((g) => pc(g)), groups: C.GROUP_NAMES.map((n, g) => [n, pc(res.reproj.map((x) => x[g]))]) },
        loo: { all: pc(res.loo.flat()), cams: res.loo.map((g) => pc(g)), groups: C.GROUP_NAMES.map((n, g) => [n, pc(res.loo.map((x) => x[g]))]) },
    };
}

/** A calib id from the command line: a folder name, never a path. */
function safeId(id) {
    if (!/^[A-Za-z0-9._-]+$/.test(String(id || '')) || /^\.+$/.test(id)) throw new Error(`not a calib id: ${id}`);
    return id;
}

/** Refuses up front when the solve is there already (never over an earlier solve); the folder itself is made after the solve, so a
 * failed one leaves nothing in the way of the next. */
function calibDir(sessionDir, id) {
    const dir = path.join(sessionDir, 'calib', safeId(id));
    if (fs.existsSync(path.join(dir, 'calib.json'))) throw new Error(`${id} is solved already`);
    return dir;
}
function mkCalibDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}

function memMb() { return Math.round(process.memoryUsage().rss / 1e6); }

function solve(sessionDir, readId) {
    const t0 = Date.now();
    const session = readJson(path.join(sessionDir, 'session.json'));
    const ks = opt('cams') ? opt('cams').split(',').map(Number) : session.cameras.map((c) => c.k);
    const wand = flag('wand');
    const settings = {
        cams: ks, focal: opt('focal', 'sweep'), fov: opt('fov'), place: opt('place'), stated: opt('stated'), shoulder: opt('shoulder') === 'truth' ? trueShoulder(sessionDir) : opt('shoulder') ? Number(opt('shoulder')) : null,
        frames: Number(opt('frames', wand ? 1000 : 300)), sweep: (opt('sweep') || '55,100').split(',').map(Number), wand, drift: !flag('no-drift'),
    };
    const id = C.calibId(readId, settings);
    const dir = calibDir(sessionDir, id);
    const L = load(sessionDir, readId, ks, { wand });
    const tLoad = Date.now();
    let place = ks.map((k) => pairsOpt(settings.place)[k]), fov = ks.map((k) => pairsOpt(settings.fov)[k]);
    if (settings.stated === 'truth') { const s = stated(sessionDir, ks); place = s.place; if (settings.focal === 'known') fov = s.fov; }
    const focal = settings.focal === 'known' ? fov.map((deg, i) => (deg ? C.focalOfFov(L.cams[i].w, deg) : null)) : [];
    // (CAP-7p) A camera that keeps its own clock (a phone's file, session.json clock 'own'): its offset and rate by motion, its track
    // re-timed onto the front's clock, then the solve as for any camera; after it, what's left of the line by the epipolar geometry, the
    // track re-timed again and the solve refined. Cameras on the session's clock are untouched.
    const clocks = ks.map((k, c) => {
        const sc = session.cameras.find((x) => x.k === k);
        if (!sc || sc.clock !== 'own') return null;
        if (c === 0) { console.warn(`camera ${k} keeps its own clock but is the front camera: its clock is the one the others are fitted to, so it is not fitted (put a session-clock camera first)`); return null; }
        const spanMs = L.person[0].at[L.person[0].n - 1] - L.person[0].at[0];
        const fit = C.clockFit(L.person, c, { searchMs: sc.phone && sc.phone.placedBy === 'none' ? spanMs : 30000 });
        const map = C.clockOfLine(fit.d0, fit.rate, fit.pivot);
        const first = L.person[c].at[0];
        L.person[c] = C.retimed(L.person[c], map);
        if (wand) L.dots[c] = C.retimed(L.dots[c], map);
        return { fit, map, first, spanMs, epipolar: null };
    });
    const tracks = wand ? L.dots : L.person;
    let cal = C.calibrate(tracks, { focal, place, frames: settings.frames, sweep: settings.sweep });
    // (Twice: wide windows (±120 ms, 2 ms steps) for a rate motion couldn't pin, then narrow ones (±30 ms, 1 ms) about that line. Each
    // line found is taken out of the track (its offset with it: the camera's d starts again at 0) and the solve refined.)
    for (const [span, g] of clocks.some(Boolean) ? [[120, 2], [30, 1]] : []) {
        let again = false;
        clocks.forEach((ck, c) => {
            if (!ck) return;
            const e = C.clockFitEpipolar(tracks, cal.cams, c, ck.fit.pivot, { span, g });
            ck.epipolar = [...(ck.epipolar || []), { span, g, ...e }];
            if (e.n < 2) return;
            const m2 = C.clockOfLine(e.e0, e.rate, ck.fit.pivot);
            ck.map = C.clockThen(ck.map, m2);
            tracks[c] = C.retimed(tracks[c], m2);
            if (wand) L.person[c] = C.retimed(L.person[c], m2);
            cal = { ...cal, cams: cal.cams.map((x, i) => (i === c ? { ...x, d: 0 } : x)) };
            again = true;
        });
        if (again) { const rf = C.refine(tracks, cal, { frames: settings.frames }); cal = { ...cal, cams: rf.cams, frames: rf.frames, rounds: [...cal.rounds, ...rf.rounds] }; }
    }
    const tSolve = Date.now();
    const sc = C.scaleFactor(L.person, cal.cams, { shoulderM: settings.shoulder, worldShoulders: L.shoulders, bones: cal.bones });
    let cams = C.scaled(cal.cams, sc.factor);
    const resid = residualReport(tracks, cams);
    const claps = C.clapOffsets(L.person, cams.map((c) => c.d));
    let drift = null, segments = null;
    if (settings.drift && cams.length >= 3) {
        drift = C.driftCheck(tracks, cams);
        if (drift.found) {
            const at = drift.found.split, bumped = drift.found.k, gaugeCam = cams.findIndex((_, c) => c > 0 && c !== bumped);
            const replaced = [];
            segments = [[-Infinity, at], [at, Infinity]].map(([from, to]) => {
                // (The knocked camera placed again on this side by resection against the others, its lens kept; then the side's own solve.)
                let start = cal;
                if (bumped > 0) {
                    const others = cal.cams.filter((_, c) => c !== bumped);
                    let ad;
                    try {
                        ad = C.addCamera([...tracks.filter((_, c) => c !== bumped), tracks[bumped]], others, { lens: lensOf(cal.cams[bumped]), from, to, d: cal.cams[bumped].d, frozenSigma: cal.sigma.filter((_, c) => c !== bumped) });
                    } catch (e) { ad = { ok: false, why: e.message }; }
                    // (A placing that fails its check isn't kept: the side starts from the whole session's camera.)
                    if (ad.ok) start = { ...cal, cams: cal.cams.map((c, i) => (i === bumped ? { ...ad.cam, fix: c.fix } : c)) };
                    else replaced.push({ from, to, why: ad.why });
                }
                const seg = C.refine(tracks, start, { from, to, frames: settings.frames, gaugeCam });
                const sc2 = C.scaled(seg.cams, sc.factor);
                const miss = replaced.find((x) => x.from === from);
                return { from: Number.isFinite(from) ? r(from, 10) : null, to: Number.isFinite(to) ? r(to, 10) : null, cameras: sc2.map((c, i) => camOut(c, L.cams[i])), residual: residualReport(tracks, sc2, { from, to, loo: true }), picks: seg.picks, placing: miss ? { kept: false, why: miss.why } : null };
            });
        }
    }
    const tEnd = Date.now();
    const doc = {
        kind: 'lbcbot-capture-calib', v: 1, id, reader: readId, solver: C.SOLVER_VERSION, settings, session: session.id || path.basename(sessionDir), made: new Date().toISOString(),
        front: ks[0], units: 'metres; the front camera is the origin (x right, y down, z forward); pixels with centres at whole numbers; d = ms this camera\'s session time is later than the front\'s for the same instant',
        cameras: cams.map((c, i) => (clocks[i] ? { ...camOut(c, L.cams[i]), clock: clockOut(clocks[i], c) } : camOut(c, L.cams[i]))),
        segments, lenses: Object.fromEntries(cams.map((c, i) => [L.cams[i].device, lensOf(c)])),
        scale: { ...sc, factor: r(sc.factor, 1e6), target: r(sc.target, 1e5), solved: r(sc.solved, 1e6) },
        sync: { motion: cal.sync.offsets.map((x) => r(x, 100)), peaks: cal.sync.peaks && cal.sync.peaks.map((x) => r(x, 1000)), epipolar: cal.sync.epipolar || null, claps },
        firstGuess: { info: cal.guess, frontFovDeg: r(cal.f0Deg, 10) },
        bones: cal.bones.map((b) => ({ ...b, len: r(b.len * sc.factor, 1e5), sigma: r(b.sigma * sc.factor, 1e5) })),
        boneStats: cal.boneStats.map((b) => ({ bone: b.bone, n: b.n, med: r(b.med * sc.factor, 1e4), spread: r(b.spread * sc.factor, 1e4) })),
        sigma: cal.sigma.map((g) => g.map((x) => r(x, 100))), rounds: cal.rounds, residual: resid,
        drift: drift && { windowMs: drift.windowMs, cameras: drift.cameras.map((c) => ({ ...c, split: r(c.split, 10), coarse: r(c.coarse, 10), jump: r(c.jump), scatter: r(c.scatter) })), found: drift.found && { k: drift.found.k, split: r(drift.found.split, 10), jump: r(drift.found.jump) } },
        cost: { loadMs: tLoad - t0, solveMs: tSolve - tLoad, checksMs: tEnd - tSolve, totalMs: tEnd - t0, rssMb: memMb(), frames: cal.frames.length, obs: cal.rounds.map((x) => x.obs) },
    };
    fs.writeFileSync(path.join(mkCalibDir(dir), 'calib.json'), JSON.stringify(doc, null, 1), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ id, dir, cost: doc.cost, reproj: resid.reproj.all, loo: resid.loo.all, sync: doc.sync.motion, drift: doc.drift && doc.drift.found }));
}

function add(sessionDir, readId) {
    const base = readJson(path.join(sessionDir, 'calib', safeId(opt('calib')), 'calib.json'));
    const k = Number(opt('cam'));
    const ks = base.cameras.map((c) => c.k);
    if (ks.includes(k)) throw new Error(`camera ${k} is in the solve already`);
    let stored = null, lensFrom = null;
    if (opt('lens-from')) {
        const at = opt('lens-from').lastIndexOf(':'), file = opt('lens-from').slice(0, at), lk = Number(opt('lens-from').slice(at + 1));
        if (at < 0 || !Number.isInteger(lk) || !opt('lens-from').slice(at + 1)) throw new Error('--lens-from wants <calib.json>:<camera k>');
        const other = readJson(path.resolve(file)), c = other.cameras.find((x) => x.k === lk);
        if (!c) throw new Error(`no camera ${lk} in ${file}`);
        stored = c; lensFrom = { calib: other.id, k: c.k, device: c.device, w: c.w, h: c.h };
    }
    const settings = { base: base.id, cam: k, lensFrom };
    const id = C.calibId(readId, settings);
    const dir = calibDir(sessionDir, id);
    const t0 = Date.now();
    const L = load(sessionDir, readId, [...ks, k]);
    const info = L.cams[L.cams.length - 1];
    let lens = null;
    if (stored) {
        // (A lens stored at another size: the same picture's shape only, its focal length in this size's pixels; k1, k2 are on the
        // normalised picture and carry over.)
        if (Math.abs(stored.w / stored.h - info.w / info.h) > 0.01) throw new Error(`the stored lens is for a ${stored.w}×${stored.h} picture; camera ${k}'s is ${info.w}×${info.h}`);
        lens = { f: stored.f * (info.w / stored.w), k1: stored.k1, k2: stored.k2 };
    }
    const frozen = base.cameras.map((c) => C.solverCam(c));
    // (A wand solve's spreads are the dot's, not the joints': none then.)
    const res = C.addCamera(L.person, frozen, { lens, frozenSigma: base.settings && base.settings.wand ? null : base.sigma || null });
    const added = { k, sync: r(res.sync, 100), timing: res.timing && { d: r(res.timing.d, 100), frac: r(res.timing.frac, 1000), median: r(res.timing.median, 1000) }, dlt: res.dlt, points: res.points, fit: { ...res.fit, p50: r(res.fit.p50), p95: r(res.fit.p95), fovDeg: r(res.fit.fovDeg, 10) }, rounds: res.rounds };
    if (!res.ok) {
        console.error(JSON.stringify({ refused: true, why: res.why, added }));
        throw new Error(`camera ${k} not added: ${res.why}`);
    }
    const all = [...frozen, res.cam];
    const doc = {
        ...base, id, reader: readId, settings: { ...base.settings, add: settings }, made: new Date().toISOString(),
        // (The solve's cameras as it wrote them, byte for byte; the new one after them.)
        cameras: [...base.cameras, camOut(res.cam, info)],
        lenses: { ...base.lenses, [info.device]: lensOf(res.cam) },
        added, residual: residualReport(L.person, all), drift: null, segments: null,
        cost: { totalMs: Date.now() - t0, rssMb: memMb() },
    };
    fs.writeFileSync(path.join(mkCalibDir(dir), 'calib.json'), JSON.stringify(doc, null, 1), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ id, dir, added: doc.added, cam: doc.cameras[doc.cameras.length - 1] }));
}

/* ---- Against the truth --------------------------------------------------------------------------------------------------------------- */

/** Each camera's true offset against the front: the median of (session time - exposure) over its frames, less the front camera's. */
function trueOffsets(sessionDir, readId, truth, ks) {
    const lag = ks.map((k) => {
        const e = new Map(truth.frames[k].map(([n, x]) => [n, x]));
        const v = readLines(path.join(sessionDir, 'read', readId, `cam-${k}.jsonl.gz`)).map((x) => [x, x.row != null ? x.row : x.n]).filter(([x, n]) => Number.isFinite(x.at) && e.has(n)).map(([x, n]) => x.at - e.get(n));
        return C.quantile(v, 0.5);
    });
    return { lag, d: lag.map((x) => x - lag[0]) };
}

/** A true camera as the solve sees it: in the true front camera's axes (R, centre). */
function trueInFront(tc, front, bump = null) {
    const R = bump ? bump.R : tc.R, pos = bump ? bump.pos : tc.pos;
    return { R: C.mul3(R, C.tr3(front.R)), centre: C.add(C.mulRv(front.R, pos), front.t) };
}

function scoreCams(found, truth, ks, dTrue, bumpSide = null) {
    const front = truth.cameras.find((c) => c.k === ks[0]);
    const rows = found.map((fc) => {
        const tc = truth.cameras.find((c) => c.k === fc.k);
        const bump = tc.bump && bumpSide === 'after' ? tc.bump : null;
        const tt = trueInFront(tc, front, bump);
        return { k: fc.k, name: fc.name, tt, fc };
    });
    // (The best scale: the one factor that brings the found centres nearest the true ones; scale only sizes the scene.)
    let ab = 0, aa = 0;
    for (const x of rows) { ab += C.dot(x.fc.centre, x.tt.centre); aa += C.dot(x.fc.centre, x.fc.centre); }
    const best = aa > 0 ? ab / aa : 1;
    return {
        bestScale: r(best, 1e5),
        cams: rows.map(({ k, name, tt, fc }, i) => {
            const tcK = truth.cameras.find((c) => c.k === k).K;
            return {
                k, name, turnDeg: r(C.rotAngleDeg(fc.R, tt.R), 1e3), placeCm: r(100 * C.norm(C.sub(fc.centre, tt.centre)), 100), placeCmBestScale: r(100 * C.norm(C.sub(C.scale(fc.centre, best), tt.centre)), 100),
                focalPct: r((100 * (fc.f - tcK.fx)) / tcK.fx, 100), k1: fc.k1 != null ? r(fc.k1, 1e4) : null, k1True: tcK.k1 || 0, offsetMs: r(fc.d - dTrue[i], 100), d: fc.d, dTrue: r(dTrue[i], 100),
            };
        }),
    };
}

function scoreCalib(sessionDir, calibId) {
    const dir = path.join(sessionDir, 'calib', safeId(calibId));
    const cal = readJson(path.join(dir, 'calib.json'));
    const truth = readJson(path.join(sessionDir, 'truth.json'));
    const ks = cal.cameras.map((c) => c.k);
    const off = trueOffsets(sessionDir, cal.reader, truth, ks);
    const out = { calib: calibId, scene: path.basename(sessionDir), whole: scoreCams(cal.cameras, truth, ks, off.d) };
    const bumped = truth.cameras.find((c) => c.bump);
    if (bumped) {
        const bumpAt = bumped.bump.atMs + off.lag[0]; // (the bump's exposure time on the front camera's session clock)
        out.bump = { k: bumped.k, atMs: r(bumpAt, 10), found: cal.drift && cal.drift.found ? { k: cal.cameras[cal.drift.found.k].k, split: cal.drift.found.split, offBy: r((cal.drift.found.split - bumpAt) / 1000, 100) } : null };
        if (cal.segments) out.segments = cal.segments.map((s, i) => ({ from: s.from, to: s.to, ...scoreCams(s.cameras, truth, ks, off.d, i === 0 ? 'before' : 'after') }));
    }
    out.claps = cal.sync.claps.map((c, i) => ({ k: c.k, matched: c.matched, clapMs: c.offset, vsSolvedMs: c.offset == null ? null : r(c.offset - cal.cameras[i].d, 100), vsTrueMs: c.offset == null ? null : r(c.offset - off.d[i], 100), start: c.start, end: c.end }));
    out.motionSyncErrMs = cal.sync.motion.map((x, i) => r(x - off.d[i], 100));
    out.residual = { reproj: cal.residual.reproj.all, loo: cal.residual.loo.all };
    // (The worst of each line, for the bar.)
    const all = out.segments ? out.segments.flatMap((s) => s.cams) : out.whole.cams;
    const worst = (key) => Math.max(...all.map((c) => Math.abs(c[key])));
    out.worst = { turnDeg: worst('turnDeg'), placeCm: worst('placeCm'), placeCmBestScale: worst('placeCmBestScale'), focalPct: worst('focalPct'), offsetMs: worst('offsetMs') };
    fs.writeFileSync(path.join(dir, 'score.json'), JSON.stringify(out, null, 1), { mode: 0o600 });
    // (The cameras in the world for the picture: true and found (the found through the true front camera), with their fields.)
    const front = truth.cameras.find((c) => c.k === ks[0]);
    const toWorld = (p) => C.mulRtv(front.R, C.sub(p, front.t));
    const view = cal.cameras.map((fc) => {
        const tc = truth.cameras.find((c) => c.k === fc.k);
        const fR = C.mul3(fc.R, front.R); // world → found camera
        return { k: fc.k, name: fc.name, w: fc.w, h: fc.h, true: { pos: tc.pos, R: tc.R, f: tc.K.fx }, found: { pos: toWorld(fc.centre), R: fR, f: fc.f } };
    });
    fs.writeFileSync(path.join(dir, 'view.json'), JSON.stringify({ scene: out.scene, lookAt: front.lookAt, cams: view }), { mode: 0o600 });
    console.log(JSON.stringify(out.worst), JSON.stringify(out.bump || null), JSON.stringify(out.claps.map((c) => [c.k, c.matched, c.vsSolvedMs, c.vsTrueMs])), JSON.stringify(out.residual));
}

function dotreel(file) {
    const W = 1920, H = 1080, fps = 30, n = Math.round(Number(opt('seconds', 4)) * fps), R = C.rng(17);
    const fd = fs.openSync(file, 'wx', 0o600);
    fs.writeSync(fd, `YUV4MPEG2 W${W} H${H} F${fps}:1 Ip A1:1 C420jpeg\n`);
    const Y = Buffer.alloc(W * H), UV = Buffer.alloc((W * H) / 2, 128), dots = [];
    // (A dim room: a slow gradient and grain the encoder has to spend on; the dot a soft spot of light, σ 2.5 px, moving up to ~700 px/s.)
    const bg = new Float32Array(W * H);
    for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) bg[y * W + x] = 40 + 30 * Math.sin(x / 210) * Math.cos(y / 160) + 10 * (y / H);
    for (let i = 0; i < n; i += 1) {
        const s = i / fps, cx = 960 + 700 * Math.sin(2 * Math.PI * 0.11 * s) + 0.37, cy = 540 + 380 * Math.sin(2 * Math.PI * 0.17 * s + 0.4) + 0.61;
        dots.push([cx, cy]);
        for (let q = 0; q < W * H; q += 1) Y[q] = Math.max(16, Math.min(235, Math.round(bg[q] + 6 * (R() - 0.5))));
        for (let y = Math.floor(cy - 12); y <= Math.ceil(cy + 12); y += 1) for (let x = Math.floor(cx - 12); x <= Math.ceil(cx + 12); x += 1) {
            if (x < 0 || y < 0 || x >= W || y >= H) continue;
            Y[y * W + x] = Math.min(235, Math.round(Y[y * W + x] + 180 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * 2.5 * 2.5))));
        }
        fs.writeSync(fd, 'FRAME\n'); fs.writeSync(fd, Y); fs.writeSync(fd, UV);
    }
    fs.closeSync(fd);
    fs.writeFileSync(`${file}.dots.json`, JSON.stringify({ w: W, h: H, fps, pixels: 'centres at whole numbers', dots }), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ file, frames: n }));
}

if (require.main === module) {
    try {
        const [cmd, a, b] = argv;
        if (cmd === 'solve') solve(path.resolve(a), b);
        else if (cmd === 'add') add(path.resolve(a), b);
        else if (cmd === 'score') scoreCalib(path.resolve(a), b);
        else if (cmd === 'dotreel') dotreel(path.resolve(a));
        else { console.error('capture-calib: solve <session> <reader id> | add <session> <reader id> --calib <id> --cam <k> | score <session> <calib id>'); process.exit(2); }
    } catch (e) { console.error(`capture-calib: ${e.stack || e.message}`); process.exit(1); }
}

module.exports = { load, solve, add, scoreCalib, trueOffsets };
