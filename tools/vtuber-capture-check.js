#!/usr/bin/env node
'use strict';

/**
 * VTuber capture's check (HANDOFF-vtuber-capture CAP-1): the recording engine (main/vtuberCapture.js) in the app from source, no window on
 * screen, no real camera. The VTuber page tracks a recorded clip (Chromium's fake camera, as tools/vtuber-check.js) while sessions record
 * stand-in cameras made inside the capture window (MediaStreamTrackGenerator: each frame barcoded with its own time).
 *
 *   node tools/vtuber-capture-check.js <camera.y4m> [out dir]
 *     PLAYWRIGHT_CORE   where playwright-core is (it drives Electron; not a dependency of the app)
 *     CAPTURE_MINUTES   the three-camera session's length (10)
 *     CAPTURE_BASE_S    the tracker alone, before any session (60); CAPTURE_ONE_S the one-camera session (60)
 *     CAPTURE_KEEP=1    keep the app's data folder (the sessions) instead of deleting it
 *
 * In order: the tracker alone (its frames a second, the app's CPU); one stand-in at 30 fps (the cost of one camera); three stand-ins at
 * 30, 30 and 60 fps, 40 and 110 ms late with 8 ms of jitter, for CAPTURE_MINUTES (the tracker's frames a second beside it, CPU, drops);
 * the fake camera by its device id (the getUserMedia path and the camera rule's widening); a killed capture window; a full disk (refused
 * to start, then stopped); a quit while recording. Then every file: modes, session.json, the index, and each stand-in's video decoded by
 * ffmpeg, each frame's barcode matched to its index row, and the camera-to-session mapping against the frames' true times.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { parseIndex } = require('../src/main/vtuberCapture');
const { barcodeRead, BARCODE } = require('../src/renderer/vtuberCaptureQueue');

const CAMERA = process.argv[2];
const OUT = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-capture-check-'));
const ROOT = path.join(__dirname, '..');
const MINUTES = Number(process.env.CAPTURE_MINUTES || 10);
const BASE_S = Number(process.env.CAPTURE_BASE_S || 60);
const ONE_S = Number(process.env.CAPTURE_ONE_S || 60);
const THREE = [{ fps: 30, offsetMs: 0, jitterMs: 8 }, { fps: 30, offsetMs: 40, jitterMs: 8 }, { fps: 60, offsetMs: 110, jitterMs: 8 }];

const loadPlaywright = () => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
};

let failed = 0;
const results = [];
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
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

/* ---- Reading a session back ------------------------------------------------------------------------------------------------------------ */

/** Every frame's barcode in a stand-in's video (ffmpeg decodes the top strip only): [{ timeUs, count } | null]. */
function decodeBarcodes(file, width) {
    return new Promise((resolve, reject) => {
        const H = BARCODE.heightPx, frame = width * H, out = [];
        const ff = spawn('ffmpeg', ['-v', 'error', '-f', 'h264', '-i', file, '-fps_mode', 'passthrough', '-vf', `crop=${width}:${H}:0:0,format=gray`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
        let buf = Buffer.alloc(0), err = '';
        ff.stdout.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= frame) {
                const f = buf.subarray(0, frame);
                const bytes = new Array(8).fill(0);
                for (let c = 0; c < BARCODE.cells; c += 1) if (f[(H >> 1) * width + c * BARCODE.cellPx + (BARCODE.cellPx >> 1)] < 128) bytes[c >> 3] |= 1 << (c & 7);
                out.push(barcodeRead(bytes));
                buf = buf.subarray(frame);
            }
        });
        ff.stderr.on('data', (d) => { err += d; });
        ff.on('error', reject);
        ff.on('close', (code) => resolve({ frames: out, code, err: err.slice(0, 500) }));
    });
}
/** Frames ffmpeg decodes from a video (any picture). */
function countFrames(file) {
    return new Promise((resolve) => {
        const ff = spawn('ffprobe', ['-v', 'error', '-f', 'h264', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]);
        let out = '';
        ff.stdout.on('data', (d) => { out += d; });
        ff.on('close', () => resolve(parseInt(out, 10)));
    });
}

const modeOf = (p) => fs.statSync(p).mode & 0o777;

/** A session's folder read back: its files' modes, session.json, each camera's index and (stand-ins) every barcode matched. */
async function readSession(dir, { barcodes = true } = {}) {
    const r = { dir: path.basename(dir), modes: { dir: modeOf(dir).toString(8) }, cameras: [] };
    const files = fs.readdirSync(dir);
    r.files = files;
    for (const f of files) r.modes[f] = modeOf(path.join(dir, f)).toString(8);
    r.session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
    const origin = r.session.clock.origin;
    for (const cam of r.session.cameras) {
        const rows = parseIndex(fs.readFileSync(path.join(dir, cam.index), 'utf8'));
        const kept = rows.filter((x) => x.dropped === 0).sort((a, b) => a.offset - b.offset);
        const size = fs.statSync(path.join(dir, cam.video)).size;
        const c = { k: cam.k, rows: rows.length, kept: kept.length, dropped: rows.length - kept.length, bytes: size, state: cam.state, got: cam.got, codec: cam.codec, hardware: cam.hardware };
        // The index names only bytes that are on disk, each chunk right after the one before.
        let at = 0, contiguous = true;
        for (const x of kept) { if (x.offset !== at) contiguous = false; at = x.offset + x.size; }
        c.indexWithinFile = at <= size && contiguous;
        c.ordered = rows.every((x, i) => i === 0 || x.n > rows[i - 1].n);
        if (cam.standin && barcodes) {
            const s = cam.standin;
            const dec = await decodeBarcodes(path.join(dir, cam.video), cam.got.width);
            c.decoded = dec.frames.length;
            c.decodeErr = dec.err || null;
            let unread = 0, mismatched = 0, countOff = 0;
            for (let j = 0; j < Math.min(dec.frames.length, kept.length); j += 1) {
                const b = dec.frames[j], row = kept[j];
                if (!b) { unread += 1; continue; }
                if (row.ts !== b.timeUs - s.zeroUs + s.base) mismatched += 1;
                if ((row.n & 0xffff) !== b.count) countOff += 1;
            }
            c.unread = unread; c.mismatched = mismatched; c.countOff = countOff;
            // Every frame the stand-in made has a row (kept or dropped): the rest were lost before the pump.
            // (A row's n counts every frame its pump read, so made - rows is what never reached the pump.)
            const made = (r.session.standinsMade || []).find((m) => m.k === cam.k);
            c.made = made ? made.made : null;
            c.lostBeforePump = c.made != null ? c.made - rows.length : null;
            if (c.lostBeforePump) {
                const got = new Set(dec.frames.filter(Boolean).map((b) => b.count));
                c.missing = [];
                for (let j = 0; j < c.made && c.missing.length < 5; j += 1) if (!got.has(j & 0xffff)) c.missing.push(j);
            }
            // The mapping: camera time + the session's least wait, against the frame's true time in hand without jitter or a busy thread:
            // its exposure + its offset + Chrome's own delivery floor (the least hand-over-to-in-hand the stand-in saw). The floor is a
            // constant delay like the offset (a real camera has it too, and Sync measures the sum, plan §2.1); mapRawMs leaves it in.
            const d = rows.map((x) => x.inHand - x.ts / 1000);
            const fit = Math.min(...d);
            c.floorMs = made && made.floorMs != null ? made.floorMs : null;
            const truth = (x) => origin + (x.ts - s.base + s.zeroUs) / 1000 + s.offsetMs;
            const raw = rows.map((x) => Math.abs((x.ts / 1000 + fit) - truth(x)));
            const err = rows.map((x) => Math.abs((x.ts / 1000 + fit) - truth(x) - (c.floorMs || 0)));
            c.mapRawMs = r2(q(raw, 0.99));
            c.mapMs = { p50: r2(q(err, 0.5)), p99: c.floorMs == null ? null : r2(q(err, 0.99)), max: r2(Math.max(...err)) };
            c.waitMs = { p50: r2(q(d.map((x) => x - fit), 0.5)), p99: r2(q(d.map((x) => x - fit), 0.99)) };
            // The running fit main kept (status) against the whole session's.
            c.runningFitMs = cam.fit.offsetMs != null ? r2(Math.abs(cam.fit.offsetMs - fit)) : null;
        } else if (barcodes) {
            c.decoded = await countFrames(path.join(dir, cam.video));
        }
        r.cameras.push(c);
    }
    return r;
}

/* ---- The run ------------------------------------------------------------------------------------------------------------------------------ */

(async function main() {
    if (!CAMERA || !fs.existsSync(CAMERA)) { console.error('usage: node tools/vtuber-capture-check.js <camera.y4m> [out dir]'); process.exit(2); }
    fs.mkdirSync(OUT, { recursive: true });
    const { _electron } = loadPlaywright();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-capture-data-'));
    if (process.env.CAPTURE_KEEP !== '1') process.on('exit', () => fs.rmSync(userData, { recursive: true, force: true }));
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ autoConnectObs: false }));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, { LBCBOT_DEV_APP_NAME: 'LBCBot capture check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_CAMERA: CAMERA, LBCBOT_TEST_HIDDEN: '1' });
    const app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [ROOT], env, cwd: ROOT, timeout: 30000 });
    const t0 = Date.now();
    const out = { minutes: MINUTES, cost: {}, tracker: {}, sessions: {} };
    const sessions = {};
    try {
        const page = await app.firstWindow({ timeout: 20000 });
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e.message || e)));
        await page.waitForLoadState('domcontentloaded');
        const cap = (fn, arg) => app.evaluate(fn, arg);
        const status = () => cap(() => global.__vtuberCapture.status());
        const stats = () => page.evaluate(() => window.vtuberStats());
        // (Until the session's first camera has kept n frames: about n/30 s of recording, 20 s at most.)
        const recorded = (n) => until(async () => { const st = await status(); return !st.running || st.cameras[0].kept >= n; }, 20000);
        // Each process's CPU seconds since it started (Electron's cumulativeCPUUsage), and the tracker's frames, at a moment.
        const mark = async () => ({ at: Date.now(), frames: (await stats()).frames,
            m: await app.evaluate(({ app: a }) => a.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: m.cpu.cumulativeCPUUsage }))) });
        /** Between two marks: the tracker's frames a second, and each kind of process's CPU in cores (the capture window's apart). */
        const between = (name, a, b, capPid) => {
            const sec = (b.at - a.at) / 1000, by = {};
            for (const x of b.m) {
                const was = a.m.find((y) => y.pid === x.pid);
                const k = x.pid === capPid ? 'Capture' : x.type;
                by[k] = r2((by[k] || 0) + (x.cpu - (was ? was.cpu : 0)) / sec);
            }
            out.cost[name] = { seconds: r2(sec), cores: r2(Object.values(by).reduce((p, x) => p + x, 0)), by };
            out.tracker[name] = r2((b.frames - a.frames) / sec);
        };

        const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
        check('no window on screen', visible.length > 0 && visible.every((v) => !v), visible);
        await page.click('.nav__item[data-pane="vtuber"]');
        await page.click('#vt-go');
        const on = await until(async () => (await stats()).frames >= 60, 60000);
        check('the VTuber page tracks the fake camera', !!on, await stats());

        // The tracker alone.
        const a0 = await mark();
        await wait(BASE_S * 1000);
        between('tracker alone', a0, await mark());

        /** A session: start, hold `seconds` (status every 30 s), stop. */
        const session = async (name, cameras, seconds, during) => {
            const started = await cap((_e, c) => global.__vtuberCapture.start({ cameras: c }), cameras);
            check(`${name}: started`, started && started.ok, started && (started.ok ? started.cameras.map((c) => [c.state, c.got && `${c.got.width}x${c.got.height}@${c.got.frameRate}`]) : started.why));
            if (!started || !started.ok) return null;
            sessions[name] = started.dir;
            const pid = await cap(() => global.__vtuberCapture.pid());
            // (From a second in: the window's start-up isn't the cost of recording.)
            await wait(1000);
            const m0 = await mark();
            if (during) await during();
            const end = Date.now() + seconds * 1000 - 1000;
            while (Date.now() < end) {
                await wait(Math.min(30000, end - Date.now()));
                const st = await status();
                if (!st.running) break;
                console.log(`  ${name} ${st.seconds}s: ${st.cameras.map((c) => `cam${c.k} ${c.fps}fps kept ${c.kept} dropped ${JSON.stringify(c.dropped)} lost ${c.lost} wait ${c.waitMs}ms`).join(' | ')}`);
            }
            const last = await status();
            if (last.running) between(name, m0, await mark(), pid);
            const stopped = await cap(() => global.__vtuberCapture.stop());
            return { pid, started, last, stopped };
        };

        // One camera, then three.
        const one = await session('one', [{ standin: { fps: 30, offsetMs: 0, jitterMs: 8 } }], ONE_S);
        const visible2 = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
        const three = await session('three', THREE.map((s) => ({ standin: s })), MINUTES * 60);
        out.sessions.one = one && one.stopped;
        out.sessions.three = three && three.stopped;
        check('the capture window was never on screen', visible2.every((v) => !v), visible2);
        check('the tracker kept its frames a second beside three cameras (within 5%)', out.tracker.three >= 0.95 * out.tracker['tracker alone'],
            { alone: out.tracker['tracker alone'], three: out.tracker.three, one: out.tracker.one });
        check('the tracker ran the whole time', (await stats()).phase === 'on');

        // The fake camera by its device id: the getUserMedia path, the camera rule's widening.
        const dev = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').map((d) => ({ id: d.deviceId, label: d.label })));
        const real = await session('device', [{ deviceId: dev[0].id }], 10);
        out.sessions.device = real && real.stopped;
        check('a camera by its device id records (the page keeps its own)', real && real.stopped.cameras[0].kept > 100 && (await stats()).phase === 'on', real && real.stopped.cameras[0]);

        // A killed window: the session ends, its files stay readable.
        const kill = await session('killed', [{ standin: { fps: 30, offsetMs: 0, jitterMs: 2 } }], 0, async () => {
            await recorded(180);
            const pid = await cap(() => global.__vtuberCapture.pid());
            process.kill(pid, 'SIGKILL');
            await until(async () => !(await status()).running, 10000);
        });
        out.sessions.killed = kill && kill.last;
        check('a killed capture window ends the session', kill && !kill.last.running && /window gone/.test(kill.last.why), kill && kill.last.why);

        // A full disk: refused to start; a session running stops when the disk is nearly full.
        await cap(() => global.__vtuberCapture.setFree(1e9));
        const refused = await cap(() => global.__vtuberCapture.start({ cameras: [{ standin: { fps: 30, offsetMs: 0, jitterMs: 2 } }] }));
        check('a disk without room for an hour: refused', refused && !refused.ok && /room/.test(refused.why), refused);
        await cap(() => global.__vtuberCapture.setFree(NaN));
        const full = await session('full disk', [{ standin: { fps: 30, offsetMs: 0, jitterMs: 2 } }], 0, async () => {
            await recorded(150);
            await cap(() => global.__vtuberCapture.setFree(1e9));
            await until(async () => !(await status()).running, 10000);
        });
        await cap(() => global.__vtuberCapture.setFree(NaN));
        out.sessions.full = full && full.last;
        check('a nearly full disk stops the session', full && !full.last.running && full.last.why === 'disk nearly full', full && full.last.why);

        // A quit while recording: the files are closed before the app goes.
        const quitStart = await cap(() => global.__vtuberCapture.start({ cameras: [{ standin: { fps: 30, offsetMs: 0, jitterMs: 2 } }] }));
        sessions.quit = quitStart && quitStart.dir;
        await recorded(150);
        check('no page errors', errors.length === 0, errors.slice(0, 5));
        const gone = new Promise((r) => app.process().once('exit', r));
        await app.evaluate(({ app: a }) => { setTimeout(() => a.quit(), 10); }).catch(() => {});
        check('the app quits with a session running', await Promise.race([gone.then(() => true), wait(15000).then(() => false)]));
    } catch (e) {
        check(`the run (${String(e && e.message).split('\n')[0]})`, false);
        await app.close().catch(() => {});
    }
    out.runSeconds = Math.round((Date.now() - t0) / 1000);

    // Every session read back.
    out.files = {};
    for (const [name, dir] of Object.entries(sessions)) {
        if (!dir || !fs.existsSync(dir)) { check(`${name}: its folder`, false); continue; }
        const r = await readSession(dir, { barcodes: true });
        out.files[name] = r;
        const ok600 = Object.entries(r.modes).every(([f, m]) => (f === 'dir' ? m === '700' : m === '600'));
        const json = r.session.kind === 'lbcbot-capture' && r.session.v === 1 && Array.isArray(r.session.marks) && r.session.stop && r.session.stop.why;
        check(`${name}: folder 0700, files 0600, session.json whole (stopped: ${r.session.stop && r.session.stop.why})`, ok600 && json && !r.files.includes('session.json.tmp'), r.modes);
        for (const c of r.cameras) {
            const extra = { rows: c.rows, kept: c.kept, dropped: c.dropped, decoded: c.decoded, unread: c.unread, mismatched: c.mismatched, lostBeforePump: c.lostBeforePump, missing: c.missing, made: c.made, floorMs: c.floorMs, mapRawMs: c.mapRawMs, mapMs: c.mapMs, waitMs: c.waitMs };
            check(`${name} cam${c.k}: the index names only written bytes, in frame order`, c.indexWithinFile && c.ordered && c.rows > 0, extra);
            if (c.mapMs) {
                check(`${name} cam${c.k}: every frame's barcode matches its index row, or the row says dropped`, c.decoded === c.kept && c.unread === 0 && c.mismatched === 0 && (c.lostBeforePump === 0 || (name === 'killed' && c.lostBeforePump === null)), extra);
                if (name === 'three' || name === 'one') check(`${name} cam${c.k}: camera time to session time within 1 ms p99`, c.mapMs.p99 != null && c.mapMs.p99 <= 1, { ...c.mapMs, floorMs: c.floorMs, rawP99: c.mapRawMs });
            } else {
                check(`${name} cam${c.k}: every kept frame decodes`, c.decoded === c.kept, extra);
            }
        }
    }
    // The cost line.
    const gbHour = (name) => {
        const r = out.files[name];
        if (!r) return null;
        const sec = (Date.parse(r.session.stop.wall) - Date.parse(r.session.start.wall)) / 1000;
        const made = r.session.standinsMade || [];
        return r.cameras.map((c) => { const m = made.find((x) => x.k === c.k); return { k: c.k, gbHour: r2((c.bytes / sec) * 3600 / 1e9), mbS: r2(c.bytes / sec / 1e6), dropped: c.dropped, rows: c.rows, standinDrawCores: m && m.drawMs != null ? r2(m.drawMs / 1000 / sec) : null }; });
    };
    out.cost.disk = { one: gbHour('one'), three: gbHour('three') };
    fs.writeFileSync(path.join(OUT, 'result.json'), `${JSON.stringify({ failed, results, ...out }, null, 2)}\n`);
    console.log(`COST ${JSON.stringify({ tracker: out.tracker, cpu: Object.fromEntries(Object.entries(out.cost).filter(([k]) => k !== 'disk')), disk: out.cost.disk })}`);
    console.log(`${failed ? 'FAILED' : 'ALL PASSED'}: ${results.length - failed}/${results.length} (${out.runSeconds}s) -> ${path.join(OUT, 'result.json')}`);
    process.exit(failed ? 1 : 0);
}());
