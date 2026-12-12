#!/usr/bin/env node
'use strict';

/**
 * VTuber capture beside a stream (HANDOFF-vtuber-capture CAP-R): the app from source, no window on screen, no real camera. OBS's picture
 * is Chromium's fake camera playing a file (OBS's Virtual Camera needs a system extension approved by hand); the other cameras are
 * stand-ins made in the capture window (each frame barcoded, a picture that always moves).
 *
 *   node tools/vtuber-capture-stream-check.js <four|stream|giveway|sessions|report|crash> <camera.y4m> [out dir]
 *     four     OBS's picture and three stand-ins (30, 30, 60 fps) for CAPTURE_MINUTES (10), the tracker on: nothing lost, nothing left
 *              out, every kept frame decodes, every frame a stand-in made has its row
 *     stream   stream mode, the same cameras: the window shown (see-through) for CAPTURE_SHOWN_MINUTES (3), then minimised for
 *              CAPTURE_MINUTES: the frames a second alike, nothing lost; the fake camera's still stretches against CAPTURE_REEL (the
 *              reel's truth: [{ start, end }] ms in a loop of CAPTURE_REEL_MS) within 400 ms, one frame a second kept while still
 *     giveway  an OBS on this computer (OBS_URL, ws://127.0.0.1:4466; its password in LBCBOT_TEST_OBS_PASSWORD, never printed) recording a load
 *              scene (OBS_LOAD_N copies of OBS_LOAD_FILE): OBS alone, then the four cameras with the give-way off (the control), then
 *              on, CAPTURE_GW_SECONDS (120) each: OBS's skipped frames in each, the recording's levels
 *     sessions eight cameras (the fake one, seven stand-ins) for 45 s with the encoders' budget, then without it; OBS (if its password is
 *              set) starts a recording 15 s in: each camera records or says no encoder was free; with the budget, the cameras on fit it and
 *              OBS's recording starts and skips nothing. On Windows, nvidia-smi's session count every 5 s
 *     report   the quick report on CAPTURE_SCENE (a session folder with truth.json) into the out dir, against its truth projected
 *     crash    a session killed with the app mid-write: started again, closed as crashed; a second killed and not started again;
 *              both moved (CAPTURE_MOVE: the workspace's cap-tools/move.mjs) to a folder in the out dir, every file matching
 *
 *     PLAYWRIGHT_CORE   where playwright-core is
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const { parseIndex, DROP } = require('../src/main/vtuberCapture');

const MODE = process.argv[2];
const CAMERA = process.argv[3];
const OUT = process.argv[4] || fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-capture-stream-check-'));
const ROOT = path.join(__dirname, '..');
const MINUTES = Number(process.env.CAPTURE_MINUTES || 10);
const SHOWN_MINUTES = Number(process.env.CAPTURE_SHOWN_MINUTES || 3);
const GW_S = Number(process.env.CAPTURE_GW_SECONDS || 120);
// (The test's OBS on its own port, so an LBCBot app already running here, connected to 4455, never finds it.)
const OBS_URL = process.env.OBS_URL || 'ws://127.0.0.1:4466';
const STANDINS = [{ fps: 30, offsetMs: 0, jitterMs: 8 }, { fps: 30, offsetMs: 40, jitterMs: 8 }, { fps: 60, offsetMs: 110, jitterMs: 8 }];

const loadPlaywright = () => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
};

let failed = 0;
const results = [];
const out = { mode: MODE, minutes: MINUTES };
const check = (name, ok, extra) => {
    if (!ok) failed += 1;
    results.push({ name, ok: !!ok, extra });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ` ${JSON.stringify(extra)}` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, every = 100) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v || Date.now() > end) return v;
        await wait(every);
    }
}
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const mean = (xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);

/** The GPU's busy share now (macOS: IOAccelerator's Device Utilization %, no sudo; Windows: nvidia-smi's), or null. */
function gpuNow() {
    if (process.platform === 'win32') {
        try {
            const t = execFileSync('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
            const v = Number(t.split(/\r?\n/)[0]);
            return Number.isFinite(v) ? v : null;
        } catch { return null; }
    }
    if (process.platform !== 'darwin') return null;
    try {
        const m = /"Device Utilization %"=(\d+)/.exec(execFileSync('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8', timeout: 3000 }));
        return m ? Number(m[1]) : null;
    } catch { return null; }
}

/** Frames ffprobe decodes from a raw H.264 file. */
function countFrames(file) {
    return new Promise((resolve) => {
        const ff = spawn('ffprobe', ['-v', 'error', '-f', 'h264', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]);
        let s = '';
        ff.stdout.on('data', (d) => { s += d; });
        // (No ffprobe here: NaN, so the decode line fails and says so rather than the run stopping.)
        ff.on('error', () => resolve(NaN));
        ff.on('close', () => resolve(parseInt(s, 10)));
    });
}

/** A session folder read back: per camera its rows by code, the index within the file, kept frames decoded, stand-in frames all rowed. */
async function readBack(dir, { decode = true } = {}) {
    const session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
    const sec = (Date.parse(session.stop.wall) - Date.parse(session.start.wall)) / 1000;
    const cams = [];
    for (const cam of session.cameras) {
        const idx = path.join(dir, `cam-${cam.k}.idx`);
        if (!fs.existsSync(idx)) { cams.push({ k: cam.k, state: cam.state, why: cam.why, rows: 0 }); continue; }
        const rows = parseIndex(fs.readFileSync(idx, 'utf8'));
        const codes = [0, 0, 0, 0, 0, 0, 0];
        for (const r of rows) codes[r.dropped] += 1;
        const kept = rows.filter((r) => r.dropped === DROP.kept).sort((a, b) => a.offset - b.offset);
        const size = fs.statSync(path.join(dir, `cam-${cam.k}.h264`)).size;
        let at = 0, contiguous = true;
        for (const r of kept) { if (r.offset !== at) contiguous = false; at = r.offset + r.size; }
        const made = (session.standinsMade || []).find((m) => m.k === cam.k);
        const c = {
            k: cam.k, standin: !!cam.standin, state: cam.state, got: cam.got && `${cam.got.width}x${cam.got.height}@${cam.got.frameRate}`, hardware: cam.hardware,
            // (Lost: the encoder's queue full, the encoder gave none, main's write queue full. The frames in hand at Stop (code 4) are the
            // session's end, and a camera's own gaps (frames it never sent) are the camera's: both said apart.)
            rows: rows.length, kept: kept.length, lost: codes[DROP.queue] + codes[DROP.encoder] + codes[DROP.main], atStop: codes[DROP.stop], lostBy: { queue: codes[DROP.queue], encoder: codes[DROP.encoder], main: codes[DROP.main] },
            cameraGaps: cam.lost, gaveWay: codes[DROP.gaveWay], still: codes[DROP.still],
            rowsPerS: r2(rows.length / sec), keptPerS: r2(kept.length / sec), bytes: size, gbHour: r2((size / sec) * 3600 / 1e9),
            indexWithinFile: at <= size && contiguous, lostBeforePump: made ? made.made - rows.length : null, stretches: cam.still || [],
        };
        if (decode) c.decoded = await countFrames(path.join(dir, `cam-${cam.k}.h264`));
        c.rowsOf = rows;
        cams.push(c);
    }
    return { session, sec: r2(sec), cams };
}
const bare = (r) => ({ sec: r.sec, cams: r.cams.map(({ rowsOf, stretches, ...c }) => ({ ...c, stretches: stretches.length })) });

/* ---- The app ------------------------------------------------------------------------------------------------------------------------- */

async function launch({ userData, camera, extraEnv = {} }) {
    const { _electron } = loadPlaywright();
    const env = { ...process.env, ...extraEnv };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, { LBCBOT_DEV_APP_NAME: 'LBCBot capture check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_HIDDEN: '1' });
    if (camera) env.LBCBOT_TEST_CAMERA = camera;
    const app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [ROOT], env, cwd: ROOT, timeout: 30000 });
    const page = await app.firstWindow({ timeout: 20000 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e)));
    await page.waitForLoadState('domcontentloaded');
    const cap = (fn, arg) => app.evaluate(fn, arg);
    return { app, page, errors, cap, status: () => cap(() => global.__vtuberCapture.status()) };
}

/** The VTuber page on, tracking the fake camera (as the card has it while recording); the fake camera's device id. */
async function trackerOn(a) {
    await a.page.click('.nav__item[data-pane="vtuber"]');
    await a.page.click('#vt-go');
    const on = await until(async () => (await a.page.evaluate(() => window.vtuberStats())).frames >= 60, 60000);
    check('the VTuber page tracks the fake camera', !!on);
    const dev = await a.page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').map((d) => d.deviceId));
    return dev[0];
}

/** Each process's CPU seconds since it started, at a moment. */
const cpuMark = (a) => a.app.evaluate(({ app: x }) => ({ at: Date.now(), m: x.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: m.cpu.cumulativeCPUUsage })) }));
function cpuBetween(a0, b0, capPid) {
    const sec = (b0.at - a0.at) / 1000, by = {};
    for (const x of b0.m) {
        const was = a0.m.find((y) => y.pid === x.pid);
        const k = x.pid === capPid ? 'Capture' : x.type;
        by[k] = r2((by[k] || 0) + (x.cpu - (was ? was.cpu : 0)) / sec);
    }
    return { cores: r2(Object.values(by).reduce((p, x) => p + x, 0)), by };
}

/**
 * A session: start, hold `seconds` (the GPU every 5 s, status every 30 s, `each` every second), stop. Answers { started, stopped, cpu,
 * gpu, levels } or null.
 */
async function session(a, name, start, seconds, { each = null } = {}) {
    const started = await a.cap((_e, o) => global.__vtuberCapture.start(o), start);
    check(`${name}: started`, started && started.ok && started.cameras.every((c) => c.state === 'on'), started && (started.ok ? started.cameras.map((c) => [c.state, c.why]) : started.why));
    if (!started || !started.ok) return null;
    const pid = await a.cap(() => global.__vtuberCapture.pid());
    await wait(1000);
    const m0 = await cpuMark(a);
    const gpu = [], levels = [];
    const t0 = Date.now(), end = t0 + seconds * 1000 - 1000;
    let lastLog = t0, lastGpu = 0, st = null;
    while (Date.now() < end) {
        await wait(Math.min(1000, Math.max(0, end - Date.now())));
        st = await a.status();
        if (!st.running) break;
        levels.push(st.level || 0);
        if (each) await each(st);
        if (Date.now() - lastGpu >= 5000) { lastGpu = Date.now(); const g = gpuNow(); if (g != null) gpu.push(g); }
        if (Date.now() - lastLog >= 30000) {
            lastLog = Date.now();
            console.log(`  ${name} ${st.seconds}s level ${st.level}: ${st.cameras.map((c) => `cam${c.k} ${c.fps}fps kept ${c.kept} lost ${c.lost} out ${JSON.stringify(c.leftOut)}${c.still ? ' still' : ''}`).join(' | ')}`);
        }
    }
    const cpu = st && st.running ? cpuBetween(m0, await cpuMark(a), pid) : null;
    const stopped = await a.cap(() => global.__vtuberCapture.stop());
    return { started, stopped, last: st, cpu, gpu: { mean: r2(mean(gpu)), max: gpu.length ? Math.max(...gpu) : null, n: gpu.length }, levels };
}

const fourCameras = (device) => [{ deviceId: device }, ...STANDINS.map((s) => ({ standin: s }))];

/** The pass lines every session shares: nothing lost, the index within its file, every kept frame decodes, every stand-in frame rowed. */
function wholeChecks(name, r, { leftOut = false, crash = false } = {}) {
    for (const c of r.cams) {
        const extra = { rows: c.rows, kept: c.kept, lost: c.lost, lostBy: c.lostBy, atStop: c.atStop, cameraGaps: c.cameraGaps, gaveWay: c.gaveWay, still: c.still, decoded: c.decoded, lostBeforePump: c.lostBeforePump, rowsPerS: c.rowsPerS };
        check(`${name} cam${c.k}: no frame lost${leftOut ? '' : ' or left out'}`, c.rows > 0 && c.lost === 0 && c.atStop <= 8 && (leftOut || (c.gaveWay === 0 && c.still === 0)), extra);
        // (Killed mid-write: the video may hold one frame past its index's last row, never named.)
        const decodes = crash ? c.decoded >= c.kept && c.decoded <= c.kept + 1 : c.decoded === c.kept;
        check(`${name} cam${c.k}: the index names only written bytes; every kept frame decodes${c.standin && !crash ? '; every frame made has its row' : ''}`,
            c.indexWithinFile && decodes && (!c.standin || crash || c.lostBeforePump === 0), extra);
    }
}

/* ---- four: OBS's picture and three stand-ins ----------------------------------------------------------------------------------------- */

async function runFour(a) {
    const device = await trackerOn(a);
    const b0 = await cpuMark(a); const g0 = []; for (let i = 0; i < 6; i += 1) { await wait(5000); const g = gpuNow(); if (g != null) g0.push(g); }
    out.idle = { cpu: cpuBetween(b0, await cpuMark(a)), gpu: r2(mean(g0)) };
    const s = await session(a, 'four', { cameras: fourCameras(device) }, MINUTES * 60);
    if (!s) return;
    const r = await readBack(s.started.dir);
    out.four = { ...bare(r), cpu: s.cpu, gpu: s.gpu, giveWay: r.session.giveWay, encoders: r.session.encoders };
    check('four: ten minutes', r.sec >= MINUTES * 60 - 5, r.sec);
    wholeChecks('four', r);
    check('four: the recording never gave way (no OBS here, its own encoders kept up)', s.levels.every((l) => l === 0), r.session.giveWay && r.session.giveWay.steps);
    out.dir = s.started.dir;
}

/* ---- stream: shown, then minimised -------------------------------------------------------------------------------------------------- */

/** The reel's still stretches over `untilMs` of session, its loop started at `phase`. */
function reelStretches(truth, loopMs, phase, fromMs, untilMs) {
    const outS = [];
    for (let base = phase - loopMs * Math.ceil((phase - fromMs) / loopMs + 1); base < untilMs; base += loopMs) {
        for (const x of truth) {
            const s = base + x.start, e = base + x.end;
            const end = e > untilMs ? null : e;
            if (s >= fromMs && s < untilMs) outS.push({ start: s, end });
            // (The camera opened mid-stretch: still from its first look, if the rest is over the hold.)
            else if (s < fromMs && e > fromMs + 10500) outS.push({ start: fromMs, end, clipped: true });
        }
    }
    return outS.filter((w) => (w.end == null ? untilMs : w.end) - w.start >= 10000);
}

/** The gate's stretches against the reel's: the loop's phase fitted on the first, then each start and end within `tol` ms. */
function gateAgainstReel(found, truth, loopMs, fromMs, untilMs, tol = 400) {
    const closed = found.filter((x) => x && Number.isFinite(x.start));
    if (!closed.length) return { ok: false, why: 'no stretch found' };
    let best = null;
    for (const f0 of closed.slice(0, 3)) {
        for (const t of truth) {
            const phase = f0.start - t.start;
            const want = reelStretches(truth, loopMs, phase, fromMs, untilMs);
            const pairs = want.map((w) => closed.find((f) => Math.abs(f.start - w.start) <= (w.clipped ? 1500 : tol * 3)));
            const err = pairs.flatMap((f, i) => (f ? [want[i].clipped ? 0 : Math.abs(f.start - want[i].start), want[i].end == null || f.end == null ? 0 : Math.abs(f.end - want[i].end)] : [Infinity]));
            const worst = Math.max(...err);
            const missing = pairs.filter((f) => !f).length;
            // (The best fit: fewest missing, then the smallest worst error.)
            if (!best || missing < best.missing || (missing === best.missing && worst < best.worstRaw)) {
                best = { phase: r2(phase), want: want.length, found: closed.length, worst: r2(worst), worstRaw: worst, missing, wantAt: want, foundAt: closed };
            }
        }
    }
    const { worstRaw, ...b } = best;
    return { ...b, from: fromMs, until: untilMs, ok: b.missing === 0 && worstRaw <= tol && b.found === b.want };
}

async function runStream(a) {
    const device = await trackerOn(a);
    const reel = process.env.CAPTURE_REEL ? JSON.parse(fs.readFileSync(process.env.CAPTURE_REEL, 'utf8')) : null;
    // (Without the reel's truth the gate can't be judged: a check that fails says so, rather than one quietly left out.)
    check('stream: the reel\'s still stretches are given (CAPTURE_REEL)', !!reel, process.env.CAPTURE_REEL || null);
    const loopMs = Number(process.env.CAPTURE_REEL_MS || 60000);
    const vis = () => a.page.evaluate(() => document.visibilityState);
    const runs = {};
    for (const [state, minutes] of [['shown', SHOWN_MINUTES], ['minimised', MINUTES]]) {
        const w = await a.cap((_e, st) => global.__vtuberCapture.windowState(st), state);
        await wait(1500);
        const v = await vis();
        console.log(`  window ${state}: ${JSON.stringify(w)} page ${v}`);
        // (The window as it is 10 s into the session: minimised still, and the page unthrottled while it records.)
        let during = null;
        const s = await session(a, `stream ${state}`, { cameras: fourCameras(device), mode: 'stream' }, minutes * 60, {
            each: async (st) => { if (!during && st.seconds >= 10) during = await a.cap(() => global.__vtuberCapture.windowNow()); },
        });
        if (!s) return;
        const r = await readBack(s.started.dir);
        const after = await a.cap(() => global.__vtuberCapture.windowNow());
        runs[state] = { window: during, before: w, after, page: v, ...bare(r), cpu: s.cpu, gpu: s.gpu, r };
        wholeChecks(`stream ${state}`, r, { leftOut: true });
        check(`stream ${state}: the stand-ins (always moving) never gated, never gave way`, r.cams.filter((c) => c.standin).every((c) => c.still === 0 && c.gaveWay === 0), r.cams.map((c) => [c.k, c.still, c.gaveWay]));
    }
    await a.cap(() => global.__vtuberCapture.windowState('hidden'));
    const sh = runs.shown, mi = runs.minimised;
    // (The page's own visibility isn't asked: driven by Playwright it stays 'visible' and keeps its frame loop minimised, so the app keeps
    // the page unthrottled itself while a session runs, and that is what's checked, with the live track's pace below.)
    check('stream: minimised really was (the window minimised and not visible; the page kept unthrottled while recording)',
        mi.window && mi.window.minimised && !mi.window.visible && sh.window && sh.window.throttled === false && mi.window.throttled === false,
        { shown: [sh.window, sh.page], minimised: [mi.window, mi.page] });
    // (The tracker still runs after the session, feeding OBS: the page keeps its pace until both have stopped.)
    check('stream: the page keeps its pace once the session stops while the tracker still runs', mi.after && mi.after.throttled === false, mi.after);
    const liveRate = (run) => (run.r.session.live && run.r.sec ? run.r.session.live.frames / run.r.sec : null);
    check('stream: the VTuber page\'s live track keeps its pace minimised (within 2%)', liveRate(sh) > 0 && liveRate(mi) / liveRate(sh) >= 0.98,
        { shown: r2(liveRate(sh)), minimised: r2(liveRate(mi)) });
    for (const c of mi.cams) {
        const s = sh.cams.find((x) => x.k === c.k);
        const ratio = s && s.rowsPerS ? c.rowsPerS / s.rowsPerS : null;
        const keptRatio = c.standin && s && s.keptPerS ? c.keptPerS / s.keptPerS : null;
        check(`stream cam${c.k}: minimised records the frames a second it does shown (within 2%)`, ratio != null && ratio >= 0.98 && (keptRatio == null || keptRatio >= 0.98), { shown: s && s.rowsPerS, minimised: c.rowsPerS, keptShown: s && s.keptPerS, keptMinimised: c.keptPerS });
    }
    // The gate on the fake camera (the reel), both runs.
    for (const [state, run] of Object.entries(runs)) {
        const dev = run.r.cams.find((c) => !c.standin);
        const origin = run.r.session.clock && run.r.session.clock.origin;
        const rows = dev.rowsOf;
        const from = rows[0].inHand, until2 = rows[rows.length - 1].inHand;
        let g = null;
        if (reel) {
            g = gateAgainstReel(dev.stretches, reel, loopMs, from, until2);
            const { wantAt, foundAt, ...brief } = g;
            check(`stream ${state}: the gate's still stretches match the reel's (each within 400 ms)`, g.ok, brief);
            run.gate = g;
        }
        // While still (past the 10 s hold): about one frame a second kept.
        let stillMs = 0, keptStill = 0;
        for (const x of dev.stretches) {
            const s0 = x.start + 10000, e0 = x.end == null ? until2 : x.end;
            if (e0 <= s0) continue;
            stillMs += e0 - s0;
            keptStill += rows.filter((r) => r.dropped === DROP.kept && r.inHand > s0 + 50 && r.inHand < e0 - 50).length;
        }
        const perS = stillMs ? keptStill / (stillMs / 1000) : null;
        check(`stream ${state}: while still, about one frame a second kept`, perS != null && perS >= 0.8 && perS <= 1.25, { perS: r2(perS), stillS: r2(stillMs / 1000) });
        // Disk: the reel camera's bytes a second still against moving.
        const kept = rows.filter((r) => r.dropped === DROP.kept);
        const inStill = (t) => dev.stretches.some((x) => t >= x.start + 10000 && (x.end == null || t < x.end));
        const bS = kept.filter((r) => inStill(r.inHand)).reduce((p, r) => p + r.size, 0), bM = kept.filter((r) => !inStill(r.inHand)).reduce((p, r) => p + r.size, 0);
        const movingS = (until2 - from - stillMs) / 1000;
        run.gate = { origin, against: g, stillS: r2(stillMs / 1000), movingS: r2(movingS), mbPerSStill: r2(bS / 1e6 / (stillMs / 1000)), mbPerSMoving: r2(bM / 1e6 / movingS) };
    }
    out.stream = Object.fromEntries(Object.entries(runs).map(([k, v]) => { const { r, ...rest } = v; return [k, rest]; }));
}

/* ---- giveway: an OBS on this computer ------------------------------------------------------------------------------------------------- */

async function runGiveWay(a) {
    const device = await trackerOn(a);
    const conn = await a.cap((_e, url) => global.__vtuberCapture.obsDirect(url), OBS_URL);
    check('the app reads OBS on this computer', conn && conn.ok, conn);
    if (!conn || !conn.ok) return;
    const call = (type, data) => a.cap((_e, [t, d]) => global.__vtuberCapture.obsCall(t, d), [type, data || null]);
    // The load scene.
    const file = process.env.OBS_LOAD_FILE, n = Number(process.env.OBS_LOAD_N || 4);
    const video = await call('GetVideoSettings');
    out.obsVideo = video;
    const scene = (await call('GetCurrentProgramScene')).currentProgramSceneName;
    const have = ((await call('GetSceneItemList', { sceneName: scene })).sceneItems || []).length;
    for (let i = have; i < n && file; i += 1) {
        const made = await call('CreateInput', { sceneName: scene, inputName: `load ${i + 1}`, inputKind: 'ffmpeg_source', inputSettings: { local_file: file, is_local_file: true, looping: true, hw_decode: true, restart_on_activate: false, close_when_inactive: false } });
        if (made && made.sceneItemId != null) {
            await call('SetSceneItemTransform', { sceneName: scene, sceneItemId: made.sceneItemId, sceneItemTransform: { boundsType: 'OBS_BOUNDS_STRETCH', boundsWidth: video.baseWidth, boundsHeight: video.baseHeight, positionX: 0, positionY: 0, boundsAlignment: 0 } });
            await call('CreateSourceFilter', { sourceName: `load ${i + 1}`, filterName: 'sharpen', filterKind: 'sharpness_filter_v2', filterSettings: { sharpness: 0.3 } });
            await call('CreateSourceFilter', { sourceName: `load ${i + 1}`, filterName: 'colour', filterKind: 'color_filter_v2', filterSettings: { saturation: 0.1 } });
        }
    }
    // (StartRecord answers nothing when it works: its error, or the record status a few seconds on.)
    const rec = await call('StartRecord');
    await wait(5000);
    const rs = await call('GetRecordStatus');
    check('OBS records', !(rec && rec.error) && !!(rs && rs.outputActive), { start: rec, status: rs });
    const stats = () => call('GetStats');
    /** OBS over `seconds`, every 500 ms: its skipped frames (render and output), render time, frames. */
    const watchObs = async (seconds, during) => {
        const a0 = await stats();
        const render = [], skipsAt = [];
        let s1 = a0;
        const t0 = Date.now(), end = t0 + seconds * 1000;
        const job = during ? during() : null;
        while (Date.now() < end) {
            await wait(500);
            const s = await stats();
            if (s && !s.error) {
                // (When OBS skipped: seconds from the watch's start, and how many.)
                const d = (s.renderSkippedFrames - s1.renderSkippedFrames) + (s.outputSkippedFrames - s1.outputSkippedFrames);
                if (d > 0 && skipsAt.length < 40) skipsAt.push([r2((Date.now() - t0) / 1000), d]);
                s1 = s; render.push(s.averageFrameRenderTime);
            }
        }
        const res = job ? await job : null;
        return {
            renderSkipped: s1.renderSkippedFrames - a0.renderSkippedFrames, outputSkipped: s1.outputSkippedFrames - a0.outputSkippedFrames,
            renderFrames: s1.renderTotalFrames - a0.renderTotalFrames, outputFrames: s1.outputTotalFrames - a0.outputTotalFrames,
            renderMs: { mean: r2(mean(render)), max: r2(Math.max(...render)) }, fps: r2(s1.activeFps), cpu: r2(s1.cpuUsage), skipsAt, session: res,
        };
    };
    out.giveway = {};
    out.giveway.alone = await watchObs(60);
    console.log(`  OBS alone: ${JSON.stringify(out.giveway.alone)}`);
    for (const [name, off] of [['control', true], ['give-way', false]]) {
        await a.cap((_e, o) => global.__vtuberCapture.giveWayOff(o), off);
        const w = await watchObs(GW_S + 3, async () => {
            const s = await session(a, `obs ${name}`, { cameras: fourCameras(device), mode: 'stream' }, GW_S);
            if (!s) return null;
            const r = await readBack(s.started.dir, { decode: false });
            return { ...bare(r), giveWay: r.session.giveWay, cpu: s.cpu, gpu: s.gpu, maxLevel: Math.max(0, ...s.levels) };
        });
        out.giveway[name] = w;
        console.log(`  OBS ${name}: ${JSON.stringify({ ...w, session: w.session && { maxLevel: w.session.maxLevel, steps: w.session.giveWay && w.session.giveWay.steps } })}`);
        await wait(15000);
    }
    await call('StopRecord');
    await a.cap(() => global.__vtuberCapture.obsClose());
    const al = out.giveway.alone, c = out.giveway.control, g = out.giveway['give-way'];
    const sk = (x) => x.renderSkipped + x.outputSkipped;
    check('OBS alone skips nothing (the load is OBS\'s to carry)', sk(al) === 0, al);
    check('the control: the recording (give-way off) makes OBS skip frames (the load is hard enough)', sk(c) > 0, { render: c.renderSkipped, output: c.outputSkipped });
    check('with the give-way on: OBS skips no frame', sk(g) === 0, { render: g.renderSkipped, output: g.outputSkipped });
    check('with the give-way on: the recording gave way', g.session && g.session.maxLevel > 0, g.session && g.session.giveWay);
}

/* ---- sessions: the encoder sessions beside OBS (his PC's NVENC; on a Mac the plumbing only) ----------------------------------------- */

/** nvidia-smi's encoder sessions now (Windows with NVIDIA), or null. */
function nvencNow() {
    if (process.platform !== 'win32') return null;
    try {
        const t = execFileSync('nvidia-smi', ['--query-gpu=encoder.stats.sessionCount', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
        return t.split(/\r?\n/).filter((l) => /^\d+$/.test(l.trim())).reduce((x, l) => x + Number(l), 0);
    } catch { return null; }
}

async function runSessions(a) {
    const device = await trackerOn(a);
    const conn = process.env.LBCBOT_TEST_OBS_PASSWORD ? await a.cap((_e, url) => global.__vtuberCapture.obsDirect(url), OBS_URL) : null;
    const call = (type, data) => a.cap((_e, [t, d]) => global.__vtuberCapture.obsCall(t, d), [type, data || null]);
    // (Eight cameras: the fake one and seven stand-ins, more than the encoders' budget beside OBS.)
    const cams = [{ deviceId: device }, ...Array.from({ length: 7 }, (_, i) => ({ standin: { fps: 30, offsetMs: i * 13, jitterMs: 8 } }))];
    out.sessions = { before: nvencNow() };
    for (const [name, off] of [['budget', false], ['no budget', true]]) {
        await a.cap((_e, o) => global.__vtuberCapture.budgetOff(o), off);
        const seen = [];
        let obsRec = null;
        const s = await session(a, `sessions ${name}`, { cameras: cams, mode: 'stream' }, 45, {
            each: async (st) => {
                if (st.seconds % 5 < 1) seen.push(nvencNow());
                // (OBS starts recording 15 s in, with the app's sessions open: whether it gets an encoder.)
                if (conn && conn.ok && !obsRec && st.seconds >= 15) {
                    const r0 = await call('GetStats');
                    const started = await call('StartRecord');
                    await wait(8000);
                    const status = await call('GetRecordStatus');
                    const r1 = await call('GetStats');
                    await call('StopRecord');
                    obsRec = { started: !(started && started.error), active: !!(status && status.outputActive), why: started && started.error,
                        // (OBS zeroes its counters when its first output starts: a counter that went back counts from there.)
                        skipped: r1 && r0 ? [['outputSkippedFrames'], ['renderSkippedFrames']].reduce((x, [f]) => { const a = Number(r0[f]) || 0, b = Number(r1[f]) || 0; return x + (b >= a ? b - a : b); }, 0) : null };
                }
            },
        });
        if (!s) continue;
        const doc = JSON.parse(fs.readFileSync(path.join(s.started.dir, 'session.json'), 'utf8'));
        const res = { encoders: doc.encoders, cameras: doc.cameras.map((c) => ({ k: c.k, state: c.state, why: c.why || null, kept: c.kept })), nvenc: seen.filter((x) => x != null), obs: obsRec };
        out.sessions[name] = res;
        console.log(`  ${name}: ${JSON.stringify(res)}`);
        const on = res.cameras.filter((c) => c.kept > 0).length;
        const refusedRight = res.cameras.every((c) => c.kept > 0 || /video encoder/.test(String(c.why)));
        check(`sessions ${name}: each camera records, or is off saying no encoder was free`, refusedRight, res.cameras);
        if (name === 'budget' && res.encoders && Number.isInteger(res.encoders.budget)) {
            check('sessions budget: the cameras on fit the budget (OBS keeps 2)', on <= res.encoders.budget, { on, ...res.encoders });
            if (obsRec) check('sessions budget: OBS starts a recording while the app records, and skips nothing', obsRec.active && obsRec.skipped === 0, obsRec);
        }
    }
    await a.cap(() => global.__vtuberCapture.budgetOff(false));
    if (conn && conn.ok) await a.cap(() => global.__vtuberCapture.obsClose());
}

/* ---- report: the quick report against a scene's truth ------------------------------------------------------------------------------- */

/** A point's place in camera c (CV: x right, y down, z forward), or null behind it. */
function project(c, X) {
    const R = c.R, t = c.t;
    const x = R[0] * X[0] + R[1] * X[1] + R[2] * X[2] + t[0], y = R[3] * X[0] + R[4] * X[1] + R[5] * X[2] + t[1], z = R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + t[2];
    if (z <= 0) return null;
    return [c.K.fx * x / z + c.K.cx, c.K.fy * y / z + c.K.cy];
}

async function runReport(a) {
    const scene = process.env.CAPTURE_SCENE;
    const file = path.join(OUT, 'report.json');
    const t0 = Date.now();
    await a.cap((_e, [d, o]) => global.__vtuberCapture.report(d, o), [scene, file]);
    const rep = JSON.parse(fs.readFileSync(file, 'utf8'));
    out.report = { seconds: rep.seconds, wall: r2((Date.now() - t0) / 1000), lines: rep.lines, cameras: rep.cameras };
    check('the report ran', rep.kind === 'lbcbot-capture-report' && rep.samples.length > 0 && !rep.why, { samples: rep.samples.length, why: rep.why, seconds: rep.seconds });
    const truth = JSON.parse(fs.readFileSync(path.join(scene, 'truth.json'), 'utf8'));
    const samples = truth.track.samples;
    const at = (t) => { let lo = 0, hi = samples.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (samples[m].t <= t) lo = m; else hi = m; } return Math.abs(samples[lo].t - t) <= Math.abs(samples[hi].t - t) ? samples[lo] : samples[hi]; };
    const W = 1920, H = 1080;
    const inPic = (c, X) => { const p = project(c, X); return !!p && p[0] >= 0 && p[0] < W && p[1] >= 0 && p[1] < H; };
    out.reportTruth = [];
    for (const cam of rep.cameras) {
        const c = truth.cameras[cam.k];
        const frameT = new Map((truth.frames[cam.k] || []).map(([n, e]) => [n, e]));
        const mine = rep.samples.filter((x) => x.k === cam.k);
        let agreeE = 0, agreeW = 0, inE = 0, inW = 0, inH = 0, n = 0;
        for (const x of mine) {
            const e = frameT.get(x.n);
            if (e == null) continue;
            const s = at(e);
            const tE = [inPic(c, s.pose[13]), inPic(c, s.pose[14])], tW = [inPic(c, s.pose[15]), inPic(c, s.pose[16])];
            const hands = ['l', 'r'].filter((h) => s.hands && s.hands[h] && s.hands[h].filter((X) => inPic(c, X)).length >= 17).length;
            n += 1;
            inE += (tE[0] + tE[1]) / 2; inW += (tW[0] + tW[1]) / 2; inH += hands / 2;
            // (Which elbow is which: the detector's left is the person's left, as the truth's 13 is.)
            agreeE += ((x.elbowL === tE[0]) + (x.elbowR === tE[1])) / 2;
            agreeW += ((x.wristL === tW[0]) + (x.wristR === tW[1])) / 2;
        }
        const row = {
            k: cam.k, samples: n, report: cam.seen, truth: { elbows: r2(inE / n), wrists: r2(inW / n), hands: r2(inH / n) },
            agree: { elbows: r2(agreeE / n), wrists: r2(agreeW / n) },
        };
        out.reportTruth.push(row);
        check(`report cam${cam.k}: its counts of elbows and wrists seen within 15 points of the truth's in the picture`,
            n >= 20 && Math.abs(cam.seen.elbows - row.truth.elbows) <= 0.15 && Math.abs(cam.seen.wrists - row.truth.wrists) <= 0.15, row);
        check(`report cam${cam.k}: the report's shares are its samples' (the arithmetic)`, cam.samples === mine.length
            && Math.abs(cam.seen.elbows - mean(mine.map((x) => (x.elbowL + x.elbowR) / 2))) < 0.006, { samples: cam.samples });
    }
}

/* ---- crash: killed mid-write --------------------------------------------------------------------------------------------------------- */

async function killApp(a, userData) {
    const pid = a.app.process().pid;
    process.kill(pid, 'SIGKILL');
    // (Its helpers by the folder they were given: none left.)
    await wait(1000);
    try { execFileSync('pkill', ['-9', '-f', userData]); } catch { /* none */ }
    await until(() => { try { execFileSync('pgrep', ['-f', userData]); return false; } catch { return true; } }, 10000, 250);
}

async function runCrash(userData) {
    const move = await import(pathToFileURL(process.env.CAPTURE_MOVE).href);
    const dest = path.join(OUT, 'nas');
    fs.mkdirSync(dest, { recursive: true });
    const killedSession = async (a, name) => {
        const s = await a.cap((_e, o) => global.__vtuberCapture.start(o), { cameras: STANDINS.slice(0, 2).map((x) => ({ standin: x })) });
        check(`${name}: started`, s && s.ok, s && s.why);
        await until(async () => (await a.status()).cameras.every((c) => c.kept >= 300), 30000, 250);
        await wait(1500);
        await killApp(a, userData);
        const doc = JSON.parse(fs.readFileSync(path.join(s.dir, 'session.json'), 'utf8'));
        const idx = fs.readFileSync(path.join(s.dir, 'cam-0.idx'), 'utf8');
        check(`${name}: killed mid-write (session.json without a stop)`, !doc.stop, { stop: doc.stop, idxEndsClean: idx.endsWith('\n') });
        return s.dir;
    };
    // A: killed, the app started again.
    let a = await launch({ userData });
    const dirA = await killedSession(a, 'crash A');
    a = await launch({ userData });
    const closed = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(dirA, 'session.json'), 'utf8')).stop; } catch { return null; } }, 15000, 250);
    check('crash A: the app, started again, closed it as crashed', closed && /^crashed/.test(closed.why), closed);
    const rA = await readBack(dirA);
    wholeChecks('crash A', rA, { leftOut: true, crash: true });
    out.crashA = { ...bare(rA), stop: rA.session.stop, counts: rA.session.cameras.map((c) => ({ k: c.k, frames: c.frames, kept: c.kept, dropped: c.dropped })) };
    check('crash A: session.json\'s counts are its index\'s', rA.cams.every((c) => { const j = rA.session.cameras.find((x) => x.k === c.k); return j.frames === c.rows && j.kept === c.kept; }), out.crashA.counts);
    // B: killed, never started again: the move closes it once its files have been still a while.
    const dirB = await killedSession(a, 'crash B');
    const refused = await move.moveSession(dirB, { to: dest, sameDiskOk: true, crashIdleMs: 60000 }).then(() => null, (e) => e.message);
    check('crash B: not moved while its files may still be written (under a minute still)', refused && /still recording/.test(refused), refused);
    await wait(3000);
    for (const [name, dir, opts] of [['crash A', dirA, {}], ['crash B', dirB, { crashIdleMs: 2000 }]]) {
        const id = path.basename(dir);
        let r = null, why = null;
        try { r = await move.moveSession(dir, { to: dest, sameDiskOk: true, ...opts }); } catch (e) { why = e.message; }
        check(`${name}: moved, every file matching, the local copy gone`, r && r.deleted && !fs.existsSync(dir) && r.files.length >= 5, r ? { files: r.files.length, readBack: r.readBack } : why);
        if (r) {
            const doc = JSON.parse(fs.readFileSync(path.join(dest, id, 'session.json'), 'utf8'));
            check(`${name}: its copy says crashed`, doc.stop && /^crashed/.test(doc.stop.why), doc.stop);
            const rr = await readBack(path.join(dest, id));
            wholeChecks(`${name} moved`, rr, { leftOut: true, crash: true });
        }
    }
}

/* ---- The run --------------------------------------------------------------------------------------------------------------------------- */

(async function main() {
    const modes = { four: runFour, stream: runStream, giveway: runGiveWay, sessions: runSessions, report: runReport, crash: null };
    if (!(MODE in modes) || (MODE !== 'report' && MODE !== 'crash' && (!CAMERA || !fs.existsSync(CAMERA)))) {
        console.error('usage: node tools/vtuber-capture-stream-check.js <four|stream|giveway|sessions|report|crash> <camera.y4m|-> [out dir]');
        process.exit(2);
    }
    fs.mkdirSync(OUT, { recursive: true });
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-capture-data-'));
    process.on('exit', () => { if (process.env.CAPTURE_KEEP !== '1') fs.rmSync(userData, { recursive: true, force: true }); });
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ autoConnectObs: false }));
    const t0 = Date.now();
    let a = null;
    try {
        if (MODE === 'crash') {
            await runCrash(userData);
        } else {
            a = await launch({ userData, camera: CAMERA !== '-' ? CAMERA : null });
            const visible = await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
            check('no window on screen', visible.every((v) => !v), visible);
            await modes[MODE](a);
            check('no page errors', a.errors.length === 0, a.errors.slice(0, 5));
        }
    } catch (e) {
        check(`the run (${String(e && e.message).split('\n')[0]})`, false, String(e && e.stack).split('\n').slice(0, 4));
    }
    if (a) await a.app.close().catch(() => {});
    try { execFileSync('pkill', ['-9', '-f', userData]); } catch { /* none left */ }
    out.runSeconds = Math.round((Date.now() - t0) / 1000);
    fs.writeFileSync(path.join(OUT, `result-${MODE}.json`), `${JSON.stringify({ failed, results, ...out }, null, 2)}\n`);
    console.log(`${failed ? 'FAILED' : 'ALL PASSED'}: ${results.length - failed}/${results.length} (${out.runSeconds}s) -> ${path.join(OUT, `result-${MODE}.json`)}`);
    process.exit(failed ? 1 : 0);
}());
