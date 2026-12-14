#!/usr/bin/env node
'use strict';

/**
 * Linux self-update, end to end (DP-1), on a runner under xvfb: the real AppImages, UPD-1's promise.
 *
 *   xvfb-run -a node tools/update-e2e-linux.js --a A.AppImage --feed <dir> [--port 8765] [--out <dir>]
 *
 * A and B are the same code built as two versions with the feed swapped at pack time to http://127.0.0.1:<port> (the workflow's
 * update_e2e job does that); <dir>/linux/ holds B's AppImage and latest-linux.yml, served here. A is copied to a folder of its own as
 * LBCBot.AppImage, as a person keeps it. Then, in order:
 *   1. A downloads B in the background; closing A installs nothing (the file is still A, nothing reopens, the mark still ready).
 *   2. A launch with the feed down opens A at once (well inside LAUNCH_WAIT_MS), still A.
 *   3. Killing the install part-way (SIGKILL the moment the hidden copy appears beside the AppImage) leaves A, and the next launch
 *      opens that A.
 *   4. The next launch of A installs B: the file is B, the copy the kill left is gone, B opens by itself, and B forgets the mark.
 * Steps 3 and 4 re-arm the mark by hand (a ready mark for B), since each earlier step spends it, as a person's would be spent.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const A_SRC = path.resolve(arg('a', ''));
const FEED = path.resolve(arg('feed', ''));
const PORT = Number(arg('port', '8765'));
const OUT = path.resolve(arg('out', path.join(os.tmpdir(), 'update-e2e')));
const APPS = fs.mkdtempSync(path.join(os.homedir(), 'Applications-e2e-'));
const TARGET = path.join(APPS, 'LBCBot.AppImage');
const USER_DATA = path.join(os.homedir(), '.config', 'LBCBot');
const MARK = path.join(USER_DATA, 'update-pending.json');
const TEMP_PREFIX = '.LBCBot.AppImage.update-';

let failed = 0;
const results = [];
const check = (name, ok, extra) => {
    if (!ok) failed += 1;
    results.push({ name, ok, extra });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ` ${JSON.stringify(extra)}` : ''}`);
};
const sha = (f) => crypto.createHash('sha512').update(fs.readFileSync(f)).digest('base64');
const readMark = () => { try { return JSON.parse(fs.readFileSync(MARK, 'utf8')); } catch (_) { return null; } };
const writeMark = (m) => { fs.mkdirSync(USER_DATA, { recursive: true }); fs.writeFileSync(MARK, JSON.stringify(m)); };
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function waitFor(pred, ms, every = 100) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await pred();
        if (v || Date.now() > end) return v;
        await pause(every);
    }
}

/** Every process running from a mounted LBCBot AppImage: { pid, argv }. */
function appProcs() {
    const out = [];
    for (const d of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        let argv;
        try { argv = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch (_) { continue; }
        if (argv[0] && argv[0].includes('/.mount_LBCBot')) out.push({ pid: Number(d), argv });
    }
    return out;
}
const rendererUp = () => appProcs().some((p) => p.argv.includes('--type=renderer'));
const mainProc = () => appProcs()
    .filter((p) => !p.argv.some((a) => a.startsWith('--type=')) && !/crashpad/.test(path.basename(p.argv[0])))
    .sort((a, b) => a.pid - b.pid)[0];

let logN = 0;
function launch() {
    logN += 1;
    const log = fs.openSync(path.join(OUT, `app-${logN}.log`), 'a');
    const child = spawn(TARGET, [], { detached: true, stdio: ['ignore', log, log], env: { ...process.env } });
    child.unref();
    return { started: Date.now(), log: `app-${logN}.log` };
}

async function closeAll(signal = 'SIGTERM') {
    const m = mainProc();
    if (m) { try { process.kill(m.pid, signal); } catch (_) { /* gone */ } }
    const gone = await waitFor(() => appProcs().length === 0, 30000);
    if (!gone) for (const p of appProcs()) { try { process.kill(p.pid, 'SIGKILL'); } catch (_) { /* gone */ } }
    return !!gone;
}

function feedServer() {
    const server = http.createServer((req, res) => {
        const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
        const file = path.join(FEED, rel);
        if (!file.startsWith(FEED + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
        const size = fs.statSync(file).size;
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const start = Number(range[1]);
            const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' });
            fs.createReadStream(file, { start, end }).pipe(res);
            return;
        }
        res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' });
        fs.createReadStream(file).pipe(res);
    });
    return {
        start: () => new Promise((r) => { server.listen(PORT, '127.0.0.1', r); }),
        stop: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
    };
}

async function main() {
    fs.mkdirSync(OUT, { recursive: true });
    const yml = fs.readFileSync(path.join(FEED, 'linux', 'latest-linux.yml'), 'utf8');
    const B = /^version:\s*(\S+)/m.exec(yml)[1];
    const shaB = sha(path.join(FEED, 'linux', 'LBCBot.AppImage'));
    fs.copyFileSync(A_SRC, TARGET);
    fs.chmodSync(TARGET, 0o755);
    const shaA = sha(TARGET);
    check('A and B differ', shaA !== shaB);
    fs.rmSync(USER_DATA, { recursive: true, force: true });
    fs.rmSync(path.join(os.homedir(), '.cache', 'lbcbot-desktop-updater'), { recursive: true, force: true });
    const feed = feedServer();
    await feed.start();

    // 1. A downloads B in the background; closing A installs nothing.
    launch();
    check('1. A opens', !!(await waitFor(rendererUp, 90000)));
    const ready = await waitFor(() => { const m = readMark(); return m && m.version === B && m.state === 'ready' ? m : null; }, 240000, 500);
    check(`1. A downloads ${B} in the background and marks it ready`, !!ready, readMark());
    check('1. A closes', await closeAll('SIGTERM'));
    const reopened = await waitFor(() => appProcs().length > 0, 5000);
    check('1. closing A installs nothing: the file is still A, nothing reopens, the mark still ready',
        sha(TARGET) === shaA && !reopened && (readMark() || {}).state === 'ready', { reopened: !!reopened, mark: readMark() });
    if (reopened) await closeAll('SIGKILL');

    // 2. The feed down: A opens at once.
    await feed.stop();
    const t2 = launch();
    const up2 = await waitFor(rendererUp, 90000);
    const secs2 = (Date.now() - t2.started) / 1000;
    check('2. with the feed down A opens at once (under 15 s; LAUNCH_WAIT_MS is 20 s) and is still A', !!up2 && secs2 < 15 && sha(TARGET) === shaA, { seconds: secs2, mark: readMark() });
    await closeAll('SIGTERM');

    // 3. Killed part-way: A stays, and opens.
    writeMark({ version: B, state: 'ready' });
    await feed.start();
    let killedAt = null;
    const watcher = fs.watch(APPS, (ev, name) => {
        if (killedAt || !name || !String(name).startsWith(TEMP_PREFIX)) return;
        const m = mainProc();
        if (m) { try { process.kill(m.pid, 'SIGKILL'); killedAt = { name: String(name), pid: m.pid }; } catch (_) { /* gone */ } }
    });
    launch();
    await waitFor(() => killedAt, 120000);
    watcher.close();
    check('3. the install was killed the moment its copy appeared', !!killedAt, killedAt);
    await waitFor(() => appProcs().length === 0, 30000);
    const left = fs.readdirSync(APPS).filter((n) => n.startsWith(TEMP_PREFIX));
    check('3. a kill part-way leaves A: the file is still A', sha(TARGET) === shaA, { leftBehind: left });
    const t3 = launch();
    const up3 = await waitFor(rendererUp, 90000);
    check('3. and the next launch opens that A, without trying again', !!up3 && sha(TARGET) === shaA,
        { seconds: (Date.now() - t3.started) / 1000, mark: readMark() });
    await closeAll('SIGTERM');

    // 4. The next launch of A installs B.
    writeMark({ version: B, state: 'ready' });
    launch();
    const swapped = await waitFor(() => { try { return sha(TARGET) === shaB; } catch (_) { return false; } }, 120000, 250);
    check(`4. the next launch of A installs ${B}: the file is B`, !!swapped);
    check('4. the half copy the kill left is gone, and nothing new is left', fs.readdirSync(APPS).filter((n) => n.startsWith(TEMP_PREFIX)).length === 0, fs.readdirSync(APPS));
    check(`4. ${B} opens by itself`, !!(await waitFor(() => rendererUp() && sha(TARGET) === shaB, 90000)));
    const forgot = await waitFor(() => { const m = readMark(); return !m || m.version !== B || m.state !== 'ready'; }, 30000, 250);
    check(`4. ${B} forgets the mark`, !!forgot, readMark());
    await closeAll('SIGTERM');
    check('4. the file stays executable', (fs.statSync(TARGET).mode & 0o111) !== 0, (fs.statSync(TARGET).mode & 0o777).toString(8));

    await feed.stop();
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ A: shaA.slice(0, 16), B: shaB.slice(0, 16), version: B, results }, null, 2));
    fs.rmSync(APPS, { recursive: true, force: true });
    console.log(failed ? `FAILED: ${failed}` : `ALL PASS (${results.length} checks)`);
    process.exit(failed ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeAll('SIGKILL').catch(() => {}); process.exit(1); });
