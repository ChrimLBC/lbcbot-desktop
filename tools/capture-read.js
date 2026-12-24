#!/usr/bin/env node
'use strict';

/**
 * The offline reader (HANDOFF-vtuber-capture CAP-3, capture-plan.md §2.0): a recorded session's cameras decoded by their index (WebCodecs)
 * and every frame read by the trackers the app ships (src/shared/tracker, MediaPipe Face + Pose lite + Hands, as the VTuber page runs them
 * with Arms and Hands on), in hidden Electron windows. Nothing on screen, no camera, no network.
 *   The cameras are read one after another, each in `--split` parts at once (a 60 fps camera twice as many; each part starts at a keyframe
 * WARM_S before its first row, read but not written, so the tracker has settled where the part before it ends). The CPU delegate is the
 * default, and each part runs in its own Electron process: one process's windows share its GPU process's one thread, so in one process
 * eight GPU windows read about 33 frames a second between them (one reads 29) and four or eight CPU windows about 55.
 *
 *   node tools/capture-read.js <session dir> [--cams 0,2] [--delegate CPU|GPU] [--split 4] [--together] [--serial] [--one-process]
 *     writes <session>/read/<reader id>/: cam-<k>.jsonl.gz (each frame's reading on the session clock, with its index row's times),
 *     a v1 record of the front camera (vtuber-*.json.gz, what the VTuber page's "Save the last 2 minutes" writes, so the existing tools
 *     read it), and read.json (the run: frames, hits, speed and CPU a camera). The reader id names the tracker build and its settings, and
 *     a folder that's there already is never written into.
 *     --pose-model <file>: read Pose with this .task file (an absolute path outside the repo, e.g. pose_landmarker_heavy.task) in place of
 *     the shipped lite one: offline truth only, never shipped. The models' sha then hashes that file (so the reader id differs), `reads` names
 *     it (lite / full / heavy, by the file's name), and read.json and each camera file's header record its name and sha256. Absent: unchanged.
 *   node tools/capture-read.js --bitrate <out.json> (--src <session dir>:<k> | --y4m <file>) [--rates 5,10,20] [--seconds 20] [--at <s>] [--delegate CPU|GPU] [--video] [--bitrate-mode constant] [--latency quality] [--touch] [--dot <dots.json>]
 *       [--gate] [--hold <at s>:<s>[:<noise>]] [--codec h264|hevc]
 *     the bitrate check (risk 5): the same frames read before encoding and after encoding at each rate (Mbps) with the capture window's
 *     encoder settings, the joints' distances (px) as p50 / p99 a rate. Each frame is read on its own (the tracker's pose and hand models in
 *     IMAGE mode), so the distances are the picture's; --video reads as the reader does, where any change to a frame also moves where the
 *     tracker looks next. --touch also reads every other frame with -1, 0 or +1 of 255 added at random to each channel, against the
 *     same frame through the same canvas untouched: the models' own floor, a change no one can see, to set the compression's against.
 *     --at 3600: a recorded camera's window starts at its last keyframe at or before 3600 s of session time after its first frame (CAP-S2).
 *     --gate: stream mode (CAP-S): the capture window's motion gate (src/renderer/vtuberCaptureGate.js) runs on the frames as it does live,
 *     and only the frames it keeps are encoded, read and compared (while still, one a second, a keyframe ten times less often); each rate
 *     also scores the frames kept while still apart, and splits its Mbps into moving and still. --hold 8:60: the source paused 8 s in
 *     for 60 s (a still camera), each held frame with fresh noise like a sensor's (sd 3 of 255 a channel, or the third number); --seconds
 *     counts the source's, so the run is that much longer; the held frames are scored apart (kept densely, kept sparsely while still) with
 *     the floor on them alone. --codec hevc: the same check with HEVC (Main, Annex B), measured only: the app records H.264.
 *
 * Run it under the timing lock (lockf -k -t 1800 /private/tmp/claude-501/gamefeel-timing.lock node tools/capture-read.js …).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// (Windows: a profile's files stay held for a moment after its process ends, so a folder's removal is tried again for up to 5 s.)
const RM = { recursive: true, force: true, maxRetries: 25, retryDelay: 200 };

if (!process.versions.electron) {
    // (From Node: Electron runs this same file as its main.)
    const { spawn } = require('child_process');
    const electron = require(path.join(ROOT, 'node_modules', 'electron'));
    // (Electron's profile in a folder made here and removed after it exits, however it ends.)
    const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'capread-'));
    const env = { ...process.env, CAPREAD_HOME: home };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [__filename, ...process.argv.slice(2)], { stdio: 'inherit', env });
    child.on('exit', (code) => { fs.rmSync(home, RM); process.exit(code == null ? 1 : code); });
    return;
}

const { app, BrowserWindow, ipcMain } = require('electron');
const L = require('./captureReadLib');
const { parseIndex } = require('../src/main/vtuberCapture');
const { writeRecord } = require('../src/main/vtuberRecord');
const { execFileSync, spawn } = require('child_process');
const os = require('os');
const v8 = require('v8');

const argv = process.argv.slice(process.argv.indexOf(__filename) + 1);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const LIMIT_MS = Number(process.env.CAPTURE_READ_LIMIT_MS || 4 * 3600 * 1000);
const DELEGATE = opt('delegate', 'CPU') === 'GPU' ? 'GPU' : 'CPU';
// (--pose-model: the Pose model from this file in place of the shipped lite one; checked in trackerBuild, passed to each window as `poseFile` in its job.)
function poseModelFile() {
    if (!argv.includes('--pose-model')) return null;
    const f = opt('pose-model');
    if (!f || f.startsWith('--')) return fail('--pose-model needs a file');
    if (!path.isAbsolute(f)) return fail('--pose-model: an absolute path');
    if (!/\.task$/i.test(f) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return fail(`--pose-model: no .task file at ${f}`);
    const real = fs.realpathSync(f), root = fs.realpathSync(ROOT) + path.sep;
    if (real.startsWith(root)) return fail('--pose-model: a file outside the repo (it is never shipped)');
    return real;
}
let POSE_FILE = null; // (set by trackerBuild in main, before any job is made)

const log = (...a) => console.log(...a);
const fail = (why) => { const e = new Error(why); e.exitCode = 2; throw e; };

function trackerBuild(delegate) {
    POSE_FILE = poseModelFile();
    const source = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/SOURCE.json'), 'utf8')).commit;
    const mediapipe = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/@mediapipe/tasks-vision/package.json'), 'utf8')).version;
    const dir = path.join(ROOT, 'src/assets/vtuber');
    if (!POSE_FILE) {
        const modelsSha = L.modelsShaOf(dir);
        const id = L.readerId({ source, mediapipe, modelsSha, delegate, filter: true });
        return { id, source, mediapipe, modelsSha, delegate, filter: true, reads: 'face+pose(lite)+hands', models: L.MODEL_FILES };
    }
    // (As modelsShaOf hashes the three models, with the given file's bytes where the lite Pose model's would be.)
    const sha = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');
    const poseBytes = fs.readFileSync(POSE_FILE);
    const poseSha = sha(poseBytes);
    const modelsSha = sha(Object.entries(L.MODEL_FILES).map(([k, f]) => (k === 'pose' ? poseSha : sha(fs.readFileSync(path.join(dir, f))))).join('|'));
    const id = L.readerId({ source, mediapipe, modelsSha, delegate, filter: true });
    const poseName = path.basename(POSE_FILE);
    const size = (/heavy/i.test(poseName) && 'heavy') || (/full/i.test(poseName) && 'full') || (/lite/i.test(poseName) && 'lite') || poseName;
    return {
        id, source, mediapipe, modelsSha, delegate, filter: true, reads: `face+pose(${size})+hands`,
        models: { ...L.MODEL_FILES, pose: poseName }, poseModel: { file: poseName, sha256: poseSha },
    };
}

let jobCount = 0;
/** One hidden window running `job` (the page: capture-read-page.mjs); resolves with its 'done' message. */
function runWindow(job, onProgress) {
    // (In this process's own profile folder (0700), which its maker removes even if the process is killed.)
    const jobFile = path.join(home, `job-${(jobCount += 1)}.json`);
    fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600, flag: 'wx' });
    const drop = () => fs.rmSync(jobFile, { force: true });
    return new Promise((resolve, reject) => {
        const win = new BrowserWindow({
            show: false, width: 320, height: 240, paintWhenInitiallyHidden: true,
            webPreferences: {
                nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false,
                additionalArguments: [`--capread=${jobFile}`],
            },
        });
        const id = win.webContents.id;
        const timer = setTimeout(() => { finish(new Error('time limit')); }, LIMIT_MS);
        const onMsg = (event, m) => {
            if (event.sender.id !== id || !m) return;
            if (m.type === 'progress') onProgress && onProgress(m);
            else if (m.type === 'done') finish(null, m);
            else if (m.type === 'error') finish(new Error(m.why));
        };
        let over = false;
        function finish(e, m) {
            if (over) return;
            over = true;
            clearTimeout(timer);
            ipcMain.removeListener('capread', onMsg);
            if (!win.isDestroyed()) win.destroy();
            drop();
            if (e) reject(e); else resolve(m);
        }
        ipcMain.on('capread', onMsg);
        win.webContents.on('render-process-gone', (_e, d) => finish(new Error(`window gone (${d.reason})`)));
        win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) log(`  [page] ${message}`); });
        win.loadFile(path.join(__dirname, 'capture-read.html')).catch((e) => finish(e));
    });
}

/** This process and everything under it (the part processes and their helpers): pid → CPU seconds, from one ps. */
function treeTimes() {
    const kids = new Map(), time = new Map();
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,time='], { encoding: 'utf8' }).trim().split('\n')) {
        const [pid, ppid, t = ''] = line.trim().split(/\s+/).map((x, i) => (i < 2 ? Number(x) : x));
        time.set(pid, t.split(':').map(Number).reduce((x, v) => x * 60 + v, 0));
        if (!kids.has(ppid)) kids.set(ppid, []);
        kids.get(ppid).push(pid);
    }
    const out = new Map(), todo = [process.pid];
    while (todo.length) { const p = todo.pop(); if (!out.has(p)) { out.set(p, time.get(p) || 0); todo.push(...(kids.get(p) || [])); } }
    return out;
}
/**
 * The CPU of a run (cores): every process's CPU time under this one, sampled each second (a part's processes are gone by the end, so
 * their last sample counts: up to a second of each one's last work is missed), less its time at the start, over the wall time.
 * (getAppMetrics' share read 0.07 cores for a window busy 32 ms a frame.)
 */
function cpuMeter() {
    if (process.platform === 'win32') return { stop: () => null }; // (Windows has no ps: not measured there)
    const start = treeTimes(), last = new Map(start), t0 = Date.now();
    const sample = () => { for (const [pid, s] of treeTimes()) last.set(pid, s); };
    const t = setInterval(sample, 1000);
    return {
        stop() {
            clearInterval(t);
            sample();
            let sum = 0;
            for (const [pid, s] of last) sum += s - (start.get(pid) || 0);
            return Math.round((sum / ((Date.now() - t0) / 1000)) * 100) / 100;
        },
    };
}

/**
 * One part in its own Electron process, so its own GPU process: a process's windows share its GPU process's one thread (the frames' uploads
 * and read-backs, even with the CPU delegate), which held every window of one process to about 55 frames a second between them.
 * Resolves with the window's 'done' message (its entries kept typed through v8's serializer).
 */
const partProcs = new Set();
function runPart(job, onProgress) {
    return new Promise((resolve, reject) => {
        const resultFile = path.join(job.out, `.part-${job.k}-${job.part}.bin`);
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        const partHome = fs.mkdtempSync(path.join(os.tmpdir(), 'capread-part-'));
        const child = spawn(process.execPath, [__filename, '--part', Buffer.from(JSON.stringify({ ...job, resultFile, home: partHome })).toString('base64')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        partProcs.add(child);
        const tail = [];
        const keep = (text) => { for (const l of String(text).split('\n')) if (l.trim()) { tail.push(l); if (tail.length > 30) tail.shift(); } };
        let buf = '';
        child.stdout.on('data', (d) => {
            buf += d;
            for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
                const l = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (l.startsWith('CAPREAD ')) { try { onProgress(JSON.parse(l.slice(8))); } catch (_) { /* a torn line */ } } else keep(l);
            }
        });
        child.stderr.on('data', keep);
        const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT_MS);
        child.on('exit', (code, sig) => {
            clearTimeout(timer);
            partProcs.delete(child);
            fs.rmSync(partHome, RM);
            try {
                if (code !== 0) throw new Error(`part ${job.k}.${job.part} ended (${code == null ? sig : code}): ${tail.filter((l) => /capture-read|Error/.test(l)).slice(-3).join(' | ')}`);
                resolve(v8.deserialize(fs.readFileSync(resultFile)));
            } catch (e) { reject(e); } finally { fs.rmSync(resultFile, { force: true }); }
        });
    });
}

async function readSession() {
    const dir = path.resolve(argv[0] || '');
    const sj = path.join(dir, 'session.json');
    if (!fs.existsSync(sj)) return fail(`no session.json in ${dir}`);
    const session = JSON.parse(fs.readFileSync(sj, 'utf8'));
    if (session.kind !== 'lbcbot-capture') return fail('not a capture session');
    const build = trackerBuild(DELEGATE);
    const want = opt('cams') ? opt('cams').split(',').map(Number) : null;
    const cams = session.cameras.filter((c) => c.state !== 'error' && fs.existsSync(path.join(dir, c.video)) && (!want || want.includes(c.k)));
    if (!cams.length) return fail('no camera to read');
    let out;
    try { out = L.makeReadDir(dir, build.id); } catch (e) { return fail(e.code === 'EEXIST' ? `already read by ${build.id}: ${path.join(dir, 'read', build.id)}` : e.message); }
    log(`reader ${build.id} → ${out}`);
    // (A failed read leaves nothing: the other parts stopped and the folder gone, so the same reader can run again.)
    try { await readInto(dir, out, session, build, cams); } catch (e) {
        for (const c of partProcs) c.kill('SIGKILL');
        fs.rmSync(out, RM);
        throw e;
    }
}

async function readInto(dir, out, session, build, cams) {
    const front = Number.isInteger(session.front) ? session.front : (session.cameras[0] && session.cameras[0].k);
    const t0 = Date.now();
    const split = Math.max(1, Number(opt('split', 4)));
    const jobs = [];
    for (const c of cams) {
        const rows = parseIndex(fs.readFileSync(path.join(dir, c.index), 'utf8'));
        const parts = L.splitRows(rows, c.got && c.got.frameRate > 45 ? split * 2 : split, L.WARM_S);
        parts.forEach((p, part) => jobs.push({
            mode: 'read', root: ROOT, poseFile: POSE_FILE, dir, out, build, k: c.k, codec: c.codec, video: c.video, index: c.index, front: c.k === front, part, ...p,
            session: { id: session.id, origin: session.clock && session.clock.origin, scene: session.scene || null },
        }));
    }
    const progress = (m) => log(`  cam ${m.k}: ${m.frames} frames, ${m.speed}x`);
    const results = [];
    const coresOf = new Map();
    // (One camera after another, its parts at once; --together: every camera's parts at once; --serial: one window at a time.)
    const groups = flag('together') ? [jobs] : flag('serial') ? jobs.map((j) => [j]) : cams.map((c) => jobs.filter((j) => j.k === c.k));
    for (const g of groups) {
        const meter = cpuMeter();
        results.push(...await Promise.all(g.map((j) => (flag('one-process') ? runWindow(j, progress) : runPart(j, progress)))));
        const c = meter.stop();
        for (const j of g) coresOf.set(j.k, c);
    }
    const perCam = [];
    for (const c of cams) {
        const mine = results.filter((r) => r.stats.k === c.k);
        const sum = (key) => mine.reduce((a, r) => a + r.stats[key], 0);
        // (The parts joined into one file: gzip members back to back read as one stream.)
        const file = path.join(out, `cam-${c.k}.jsonl.gz`);
        const fd = fs.openSync(file, 'wx', 0o600);
        for (const r of mine) { const part = path.join(out, r.stats.file); fs.writeSync(fd, fs.readFileSync(part)); fs.rmSync(part); }
        fs.closeSync(fd);
        const first = Math.min(...mine.map((r) => r.stats.startMs)), last = Math.max(...mine.map((r) => r.stats.endMs));
        const videoS = mine.reduce((a, r) => a + r.stats.videoS, 0) + (mine.length - 1) / ((c.got && c.got.frameRate) || 30);
        const st = {
            k: c.k, fps: c.got && c.got.frameRate, parts: mine.length, rows: mine[0].stats.rows, frames: sum('frames'), read: sum('read'), errors: sum('errors'),
            face: sum('face'), pose: sum('pose'), handsAny: sum('handsAny'), hands2: sum('hands2'), videoS: Math.round(videoS * 100) / 100,
            wallS: Math.round(last - first) / 1000, cores: coresOf.get(c.k), readMsMean: Math.round((sum('readSum') / sum('frames')) * 10) / 10, bytes: fs.statSync(file).size, file: path.basename(file),
        };
        st.speed = Math.round((st.videoS / st.wallS) * 100) / 100;
        if (c.k === front) {
            const entries = [].concat(...mine.map((r) => r.entries || []));
            const names = mine.map((r) => r.names).find(Boolean) || null;
            const r = await writeRecord({
                dir: out, entries, names, events: [],
                header: { reader: build.id, session: session.id, camera: c.k, clock: 'page = at = session ms (the reader\'s; tools/captureReadLib.js)', source: 'capture-read' },
                now: new Date(Number.isFinite(session.clock && session.clock.origin) ? session.clock.origin : Date.now()),
            });
            st.record = { file: path.basename(r.file), bytes: r.bytes, frames: r.frames };
        }
        perCam.push(st);
    }
    const summary = {
        kind: 'lbcbot-capture-read-run', v: L.READER_V, reader: build, session: session.id, wallS: (Date.now() - t0) / 1000,
        windows: jobs.length, split, order: flag('together') ? 'together' : flag('serial') ? 'serial' : 'a camera at a time', cameras: perCam,
    };
    fs.writeFileSync(path.join(out, 'read.json'), JSON.stringify(summary, null, 1), { mode: 0o600, flag: 'wx' });
    for (const st of perCam) log(`cam ${st.k}: ${JSON.stringify(st)}`);
    log(`${summary.wallS} s, ${jobs.length} windows, ${summary.order}`);
}

async function bitrateCheck() {
    const outFile = path.resolve(opt('bitrate'));
    const rates = (opt('rates') || '5,10,20').split(',').map((x) => Number(x) * 1e6);
    const seconds = Number(opt('seconds', 20));
    let src = null;
    if (opt('src')) {
        const [d, k] = opt('src').split(':');
        const session = JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8'));
        const c = session.cameras.find((x) => x.k === Number(k));
        src = { kind: 'h264', dir: path.resolve(d), video: c.video, index: c.index, codec: c.codec, fps: c.got && c.got.frameRate };
        src.rows = parseIndex(fs.readFileSync(path.join(d, c.index), 'utf8')).filter((r) => !r.dropped && r.size > 0);
        if (flag('at')) {
            const from = L.rowsFrom(src.rows, Number(opt('at')));
            if (!from) return fail('--at <s>: a number of seconds 0 or more, within the camera\'s frames, with a keyframe at or before it');
            src.at = { s: Number(opt('at')), n: from[0].n, skippedS: Math.round((from[0].inHand - src.rows[0].inHand) / 10) / 100 };
            src.rows = from;
        }
    } else if (opt('y4m')) {
        const file = path.resolve(opt('y4m'));
        const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(200);
        fs.readSync(fd, buf, 0, 200, 0);
        fs.closeSync(fd);
        const head = buf.toString('latin1').split('\n')[0].split(' ');
        const F = (head.find((x) => x[0] === 'F') || 'F30:1').slice(1).split(':').map(Number);
        src = { kind: 'y4m', file, fps: F[0] / (F[1] || 1) };
    }
    else return fail('--src or --y4m');
    if (flag('at') && src.kind !== 'h264') return fail('--at needs --src');
    // (--hold's time is the source's own frame time, which --at moves: the two aren't taken together.)
    if (flag('at') && opt('hold')) return fail('--at and --hold: one or the other');
    const build = trackerBuild(DELEGATE);
    const meter = cpuMeter();
    // (--dot: a made reel's known dot (tools/capture-calib.js dotreel), the wand's finder in place of the trackers.)
    const codec = opt('codec', 'h264');
    if (codec !== 'h264' && codec !== 'hevc') return fail('--codec h264 or hevc');
    let hold = null;
    if (opt('hold')) {
        const [at, s, noise = 3] = opt('hold').split(':').map(Number);
        if (!(at >= 0) || !(s > 0) || !(noise >= 0)) return fail('--hold <at s>:<s>[:<noise>]');
        hold = { at, seconds: s, noise };
    }
    const r = await runWindow({
        mode: 'bitrate', root: ROOT, poseFile: POSE_FILE, build, src, rates, seconds, video: flag('video'), touch: flag('touch'), bitrateMode: opt('bitrate-mode') || null,
        latency: opt('latency') || null, dot: opt('dot') ? path.resolve(opt('dot')) : null, gate: flag('gate'), hold, codec,
    }, (m) => log(`  ${m.frames} frames`));
    const cores = meter.stop();
    const doc = { kind: 'lbcbot-capture-bitrate', reader: build, src: { kind: src.kind, name: path.basename(src.file || src.dir), at: src.at || null }, seconds, cores, ...r.result };
    doc.encoder = { bitrateMode: opt('bitrate-mode') || 'variable', latency: opt('latency') || 'quality', codec, mode: flag('gate') ? 'stream' : 'moves', hold };
    doc.pick = opt('dot') ? null : L.pickBitrate(doc.results);
    fs.writeFileSync(outFile, JSON.stringify(doc, null, 1));
    log(JSON.stringify(doc.results));
    log(`pick ${doc.pick}`);
}

app.dock && app.dock.hide();
// (Each process keeps its Chromium profile apart (the app's and the other parts'), in a folder its maker made and removes: the Node
// wrapper for the main process, the main process for a part.)
const partJob = opt('part') ? JSON.parse(Buffer.from(opt('part'), 'base64').toString('utf8')) : null;
const ownHome = !partJob && !process.env.CAPREAD_HOME;
const home = partJob ? partJob.home : process.env.CAPREAD_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'capread-'));
app.setPath('userData', home);
async function runOnePart() {
    const job = partJob;
    const m = await runWindow(job, (p) => process.stdout.write(`CAPREAD ${JSON.stringify(p)}\n`));
    fs.writeFileSync(job.resultFile, v8.serialize(m), { mode: 0o600, flag: 'wx' });
}
// (The windows come and go: the last one closing must not quit the app while main still joins the parts and writes the record.)
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
    try {
        if (partJob) await runOnePart(); else if (flag('bitrate') || opt('bitrate')) await bitrateCheck(); else await readSession();
        if (ownHome) fs.rmSync(home, RM);
        app.exit(0);
    } catch (e) {
        console.error(e && e.exitCode ? `capture-read: ${e.message}` : (e && e.stack) || e);
        if (ownHome) fs.rmSync(home, RM);
        app.exit((e && e.exitCode) || 1);
    }
});
