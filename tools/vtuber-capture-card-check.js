#!/usr/bin/env node
'use strict';

/**
 * The Capture card's path check (HANDOFF-vtuber-capture CAP-2): the app from source, no window on screen, no real camera. The VTuber page's
 * tracker reads a recorded clip (Chromium's fake camera); the card, with the test tools on, records three stand-in cameras from its own
 * buttons, its prompter run by the timer, the keys and the buttons, then Stop. Then the files: CAP-1's (each camera's video and index,
 * session.json), the live record for the whole session, and the moves' marks.
 *
 *   node tools/vtuber-capture-card-check.js <camera.y4m> [out dir]
 *     PLAYWRIGHT_CORE   where playwright-core is (it drives Electron; not a dependency of the app)
 *     CARD_SECONDS      the session's length (150: past the tracker's 120 s ring)
 *     CARD_OPEN_S       the card open, before Record, for its cost (20)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { parseIndex } = require('../src/main/vtuberCapture');
const { readLive } = require('../src/main/vtuberLive');

const CAMERA = process.argv[2];
const OUT = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-card-check-'));
const ROOT = path.join(__dirname, '..');
const SECONDS = Number(process.env.CARD_SECONDS || 150);
const OPEN_S = Number(process.env.CARD_OPEN_S || 20);
const STANDINS = [{ fps: 30, offsetMs: 0, jitterMs: 8 }, { fps: 30, offsetMs: 40, jitterMs: 8 }, { fps: 60, offsetMs: 110, jitterMs: 8 }];

const loadPlaywright = () => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
};

let failed = 0;
const check = (name, ok, extra) => {
    if (!ok) failed += 1;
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
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

function countFrames(file) {
    return new Promise((resolve) => {
        const ff = spawn('ffprobe', ['-v', 'error', '-f', 'h264', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]);
        let out = '';
        ff.stdout.on('data', (d) => { out += d; });
        ff.on('close', () => resolve(parseInt(out, 10)));
    });
}

(async function main() {
    if (!CAMERA || !fs.existsSync(CAMERA)) { console.error('usage: node tools/vtuber-capture-card-check.js <camera.y4m> [out dir]'); process.exit(2); }
    fs.mkdirSync(OUT, { recursive: true });
    const { _electron } = loadPlaywright();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-card-data-'));
    process.on('exit', () => fs.rmSync(userData, { recursive: true, force: true }));
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ autoConnectObs: false, testTools: true }));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, { LBCBOT_DEV_APP_NAME: 'LBCBot card check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_CAMERA: CAMERA, LBCBOT_TEST_HIDDEN: '1' });
    const app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [ROOT], env, cwd: ROOT, timeout: 30000 });
    const out = { seconds: SECONDS, cost: {} };
    try {
        const page = await app.firstWindow({ timeout: 20000 });
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e.message || e)));
        await page.waitForLoadState('domcontentloaded');
        const status = () => app.evaluate(() => global.__vtuberCapture.status());
        const card = () => page.evaluate(() => window.captureCardState());
        const shown = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !e.hidden && e.getClientRects().length > 0; }, sel);
        const text = (sel) => page.evaluate((s) => (document.querySelector(s) || {}).textContent || '', sel);
        const mark = async () => ({ at: Date.now(), m: await app.evaluate(({ app: a }) => a.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: m.cpu.cumulativeCPUUsage }))) });
        const cores = (a, b, capPid) => {
            const sec = (b.at - a.at) / 1000, by = {};
            for (const x of b.m) {
                const was = a.m.find((y) => y.pid === x.pid);
                const k = x.pid === capPid ? 'Capture' : x.type;
                by[k] = r2((by[k] || 0) + (x.cpu - (was ? was.cpu : 0)) / sec);
            }
            return { seconds: r2(sec), cores: r2(Object.values(by).reduce((p, x) => p + x, 0)), by };
        };

        const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
        check('no window on screen', visible.length > 0 && visible.every((v) => !v), visible);

        // The page's own asks are checked: a Record with nothing, a stand-in none offered, a mark with no session.
        const asks = await page.evaluate(async () => {
            const c = window.lbcbot.vtuber.capture;
            return [await c.start({ cameras: [] }), await c.start({ cameras: [{ standin: 0 }] }), await c.start({ cameras: [{ deviceId: 'x', path: '../../x' }], front: 'a' }), await c.mark(1, Date.now(), 'key')];
        });
        check('bad asks refused, each with its reason', asks.every((r) => r && r.ok === false && r.why), asks.map((r) => r && r.why));

        // The card: the stand-ins offered, then the VTuber page shown (it reads the cameras again).
        await app.evaluate((_e, list) => global.__vtuberCapture.offerStandins(list), STANDINS);
        await page.click('.nav__item[data-pane="vtuber"]');
        const listed = await until(async () => { const c = await card(); return c.on && c.cams.filter((x) => x.kind === 'standin').length === 3 ? c : null; }, 10000);
        check('the card shows with the test tools on, the stand-ins listed', !!listed && (await shown('#vt-cap')), listed && listed.cams.map((c) => `${c.kind}:${c.name}`));
        const preview = await until(async () => (await card()).cams.some((c) => c.kind === 'device' && c.preview), 10000);
        check("the clip camera's preview is on before Record", !!preview);
        check('the disk line', /(free|left of \d+ GB) · about \d+ h/.test(await text('#vt-cap-disk')), await text('#vt-cap-disk'));

        // The card open (its previews; the tracker off): the cost.
        const o0 = await mark();
        await wait(OPEN_S * 1000);
        out.cost.cardOpen = cores(o0, await mark());

        // Only the stand-ins: the clip camera is left out (and the front moves to the first stand-in).
        const devIdx = listed.cams.findIndex((c) => c.kind === 'device');
        if (devIdx >= 0) await page.locator('.vt-cap__cam').nth(devIdx).locator('.vt-cap__inc input').click();
        const picked = await card();
        check('the clip camera left out; the front on a stand-in', picked.cams.filter((c) => c.include).every((c) => c.kind === 'standin') && /^s:/.test(picked.front || ''), { front: picked.front });

        // Record.
        const pageOrigin = await page.evaluate(() => performance.timeOrigin);
        await page.click('#vt-cap-rec');
        const running = await until(async () => { const c = await card(); return c.running && c.move === 0 ? c : null; }, 20000);
        check('Record: running, the first move up', !!running, running || (await card()));
        if (!running) throw new Error(`not running: ${(await card()).msg}`);
        const st0 = await status();
        const dir = st0.dir;
        const pid = await app.evaluate(() => global.__vtuberCapture.pid());
        check('the session from the card: three stand-ins, the front and the page clock', st0.cameras.length === 3 && st0.front === 0, { cameras: st0.cameras.map((c) => c.state), front: st0.front });
        check('the stop icon, the time and the prompter on screen', (await shown('#vt-cap-time')) && (await shown('#vt-cap-prompt')) && (await page.getAttribute('#vt-cap-rec', 'title')) === 'Stop', await text('#vt-cap-move'));
        const trackerOn = await until(async () => (await page.evaluate(() => window.vtuberStats())).frames > 30, 30000);
        check('the tracker started for the live record', !!trackerOn);
        await wait(1000);
        const r0 = await mark();

        // The prompter: the timer from move 1 (8 s), then a key forward, a key back, Space to pause and again, the button forward.
        const at = async () => (await card()).move;
        const timed = await until(async () => (await at()) === 1, 12000);
        check('the timer moves on (move 1 to 2)', !!timed);
        await page.keyboard.press('ArrowRight');
        check('→: the next move', (await until(async () => (await at()) === 2, 2000)) === true);
        await page.keyboard.press('ArrowLeft');
        check('←: back a move', (await until(async () => (await at()) === 1, 2000)) === true);
        await page.keyboard.press('Space');
        check('Space: paused', !!(await until(async () => (await card()).paused, 2000)), await text('#vt-cap-next'));
        await wait(2000);
        await page.keyboard.press('Space');
        check('Space again: the move again', !!(await until(async () => { const c = await card(); return !c.paused && c.move === 1; }, 2000)));
        await page.click('#vt-cap-next-btn');
        check('the next button', (await until(async () => (await at()) === 2, 2000)) === true);

        // The recording shown from another page too.
        await page.click('.nav__item[data-pane="dashboards"]');
        check('the recording badge on the nav from another page', await shown('#nav-rec'), await text('#nav-rec-time'));
        await page.click('.nav__item[data-pane="vtuber"]');

        // The rest by the timer, to SECONDS.
        const end = Date.now() + SECONDS * 1000 - 12000;
        while (Date.now() < end) {
            await wait(Math.min(30000, end - Date.now()));
            const st = await status();
            const c = await card();
            if (!st.running) break;
            console.log(`  ${st.seconds}s move ${c.move + 1}: ${st.cameras.map((x) => `cam${x.k} ${x.fps}fps kept ${x.kept}`).join(' | ')} live ${JSON.stringify(st.live)} marks ${st.marks}`);
        }
        const r1 = await mark();
        const stLast = await status();
        out.cost.recording = cores(r0, r1, pid);
        const rates = await page.evaluate(() => [...document.querySelectorAll('.vt-cap__rate')].filter((e) => !e.hidden).map((e) => e.textContent));
        check("each camera's frames a second and drops on its tile", rates.length === 3 && rates.every((t) => /\d+ fps · \d+ dropped/.test(t)), rates);
        const thumbs = await page.evaluate(() => [...document.querySelectorAll('.vt-cap__pic canvas')].filter((c) => !c.hidden).map((c) => c.width));
        check('the recorded thumbs drawn', thumbs.length === 3 && thumbs.every((w) => w === 160), thumbs);

        // Stop.
        await page.click('#vt-cap-rec');
        const stopped = await until(async () => { const c = await card(); return !c.running && /Saved/.test(c.msg) ? c : null; }, 20000);
        check('Stop: saved, said in place', !!stopped, stopped && stopped.msg);
        check('the badge gone', !(await shown('#nav-rec')));
        check('no page errors', errors.length === 0, errors.slice(0, 5));

        // The files.
        const files = fs.readdirSync(dir).sort();
        const modes = Object.fromEntries(files.map((f) => [f, (fs.statSync(path.join(dir, f)).mode & 0o777).toString(8)]));
        check("CAP-1's files and the live record, each 0600", ['cam-0.h264', 'cam-0.idx', 'cam-1.h264', 'cam-1.idx', 'cam-2.h264', 'cam-2.idx', 'live.jsonl.gz', 'session.json'].every((f) => modes[f] === '600'), modes);
        const session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
        const t0 = Date.parse(session.start.wall), t1 = Date.parse(session.stop.wall);
        const span = (t1 - t0) / 1000;
        const bytes = files.reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0);
        out.cost.recording.mbPerS = r2(bytes / 1e6 / span);
        out.files = { dir: path.basename(dir), files, bytes, seconds: r2(span) };
        for (const cam of session.cameras) {
            const rows = parseIndex(fs.readFileSync(path.join(dir, cam.index), 'utf8'));
            const kept = rows.filter((x) => x.dropped === 0).length;
            const decoded = await countFrames(path.join(dir, cam.video));
            check(`camera ${cam.k}: decoded = kept rows`, decoded === kept && kept > 0, { rows: rows.length, kept, decoded, fps: cam.got && cam.got.frameRate, state: cam.state });
        }
        check('session.json: the front, the page clock, the move list', session.front === 0 && session.live.pageOrigin === pageOrigin && session.moves.list.length === 48, { front: session.front, pageOrigin: session.live.pageOrigin, moves: session.moves.id });

        // The live record: the whole session, on the page's clock.
        const live = readLive(fs.readFileSync(path.join(dir, 'live.jsonl.gz')));
        const times = live.frames.map((f) => live.header.pageOrigin + f.page);
        const first = Math.min(...times), last = Math.max(...times);
        out.live = { frames: live.frames.length, seconds: r2((last - first) / 1000), events: live.events.map((e) => e.ev), lost: session.live.lost, firstAfterStartS: r2((first - t0) / 1000), lastBeforeStopS: r2((t1 - last) / 1000) };
        check('the live record: its header holds the page clock', live.header && live.header.pageOrigin === pageOrigin && live.header.id === session.id);
        // (Page and capture window started together here, neither asleep since: their clocks agree to the few ms the two hand-overs take.)
        const off = session.clock && session.clock.page && session.clock.page.offsetMs;
        out.clockOffsetMs = off;
        check("session.json: the page clock's gap to the session's measured, within 5 ms", Number.isFinite(off) && Math.abs(off) < 5, off);
        check('session.json: the live record says it never failed', !session.live.failed, session.live.failed || null);
        check('the live record runs past the 120 s ring, inside the session', (last - first) / 1000 > 120 && first >= t0 - 1000 && last <= t1 + 1000 && session.live.frames === live.frames.length, out.live);

        // The marks.
        const marks = session.marks;
        out.marks = marks.map((m) => `${m.move}:${m.by}${m.endBy ? `>${m.endBy}` : ''}:${r2((m.end - m.start) / 1000)}s`);
        const bys = new Set(marks.flatMap((m) => [m.by, m.endBy]));
        check('marks: every one ended, in order, inside the session', marks.length >= 6 && marks.every((m, i) => m.end !== null && m.end >= m.start && (i === 0 || m.start >= marks[i - 1].end) && m.start >= t0 - 1000 && m.end <= t1 + 1000), out.marks);
        check('marks: by the button, the timer, the keys, back, pause and Stop', ['button', 'timer', 'key', 'back', 'pause', 'stop'].every((b) => bys.has(b)), [...bys]);
        check('marks: the moves as the prompter showed them', marks[0].move === 1 && marks[1].move === 2 && marks[2].move === 3 && marks[3].move === 2 && marks[4].move === 2 && marks[5].move === 3, marks.slice(0, 6).map((m) => m.move));
        out.stLast = { cameras: stLast.cameras.map((c) => ({ fps: c.fps, kept: c.kept, dropped: c.dropped })), live: stLast.live };
    } catch (e) {
        check('ran to the end', false, String(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    } finally {
        fs.writeFileSync(path.join(OUT, 'card-check.json'), JSON.stringify(out, null, 2));
        await app.close().catch(() => {});
    }
    console.log(JSON.stringify(out.cost));
    console.log(failed ? `${failed} FAILED` : 'ALL PASS');
    process.exit(failed ? 1 : 0);
})();
