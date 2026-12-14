#!/usr/bin/env node
'use strict';

/**
 * The Capture card's CAP-S check: the app from source, no window on screen, never a real camera (Chromium's fake camera plays a clip, and
 * the card's cameras are the page's own stand-ins: enumerateDevices and getUserMedia answered with drawn pictures, or the error asked for).
 *
 *   1, 3 and 8 cameras listed: the virtual ones start unticked, and the hours count only the ticked ones.
 *   OBS's camera before its Virtual Camera is started: what the tile says, a busy camera tried again by itself, OBS's back after a refresh.
 *   The ticks and Front: chosen, the page loaded again, as he left them (and in main's file).
 *   A session of three stand-ins from the card: the card's measured hours against the bytes on disk (within 10%), then the next estimate.
 *   Near the cap before Record, and a session that reaches it.
 *
 * Every state is a picture of the card at 946 px (the half-screen width), named for the sheet. APP_ROOT runs another checkout (a Before run
 * of the app before CAP-S: the checks that need CAP-S are left out, the pictures are taken the same).
 *
 *   node tools/vtuber-capture-caps-check.js <camera.y4m> <out dir>
 *     PLAYWRIGHT_CORE   where playwright-core is (it drives Electron; not a dependency of the app)
 *     APP_ROOT          the app to run (this checkout)
 *     CAPS_SECONDS      the stand-in session (75: a minute for the measured rate, and some)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const CAMERA = process.argv[2];
const OUT = process.argv[3];
const ROOT = path.resolve(process.env.APP_ROOT || path.join(__dirname, '..'));
const SECONDS = Number(process.env.CAPS_SECONDS || 75);
const STANDINS = [{ fps: 30, offsetMs: 0, jitterMs: 8 }, { fps: 30, offsetMs: 40, jitterMs: 8 }, { fps: 60, offsetMs: 110, jitterMs: 8 }];
const W = 946, H = 920;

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
async function until(fn, ms, every = 150) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v || Date.now() > end) return v;
        await wait(every);
    }
}
const within = (a, b, share = 0.1) => Number.isFinite(a) && Number.isFinite(b) && b > 0 && Math.abs(a - b) / b <= share;
const dirBytes = (dir) => fs.readdirSync(dir).reduce((n, f) => n + fs.lstatSync(path.join(dir, f)).size, 0);

/* The cameras the card is shown. */
const cam = (id, label) => ({ id, label });
const ONE = [cam('brio', 'Logitech BRIO')];
const THREE = [...ONE, cam('c920', 'HD Pro Webcam C920'), cam('kiyo', 'Razer Kiyo Pro')];
const EIGHT = [...THREE, cam('obs', 'OBS Virtual Camera'), cam('nv', 'NVIDIA Broadcast'), cam('snap', 'Snap Camera'), cam('camo', 'Camo'), cam('elg', 'Elgato Virtual Camera')];

/** The page's cameras: enumerateDevices lists `list`; getUserMedia for one of them is a drawn picture of its name, or `fail[label]`'s error. */
function fakeCameras() {
    if (window.__fake) return;
    const md = navigator.mediaDevices;
    const real = md.getUserMedia.bind(md);
    const fake = window.__fake = { list: [], fail: {}, opens: 0 };
    md.enumerateDevices = async () => fake.list.map((d) => ({ deviceId: d.id, groupId: `g-${d.id}`, kind: 'videoinput', label: d.label, toJSON() { return { ...this }; } }));
    md.getUserMedia = async (c) => {
        const v = c && c.video;
        const want = v && v.deviceId && (v.deviceId.exact || v.deviceId);
        const d = fake.list.find((x) => x.id === want);
        if (!d) return real(c);
        fake.opens += 1;
        await new Promise((r) => setTimeout(r, 120));
        if (fake.fail[d.label]) throw new DOMException('fake', fake.fail[d.label]);
        const cv = document.createElement('canvas');
        cv.width = 320; cv.height = 180;
        const g = cv.getContext('2d');
        const hue = [...d.label].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
        const s = cv.captureStream(5);
        const draw = () => {
            if (s.getTracks()[0].readyState === 'ended') { clearInterval(t); return; }
            g.setTransform(1, 0, 0, 1, 0, 0);
            g.fillStyle = `hsl(${hue} 30% 24%)`;
            g.fillRect(0, 0, 320, 180);
            // (Drawn mirrored: the preview mirrors it back.)
            g.setTransform(-1, 0, 0, 1, 320, 0);
            g.fillStyle = '#e8eaf0';
            g.font = '600 22px sans-serif';
            g.textAlign = 'center';
            g.fillText(d.label, 160, 98);
        };
        const t = setInterval(draw, 200);
        draw();
        return s;
    };
    fake.set = (list, fail = {}) => { fake.list = list; fake.fail = fail; md.dispatchEvent(new Event('devicechange')); };
}

async function launch(userData) {
    const { _electron } = loadPlaywright();
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, { LBCBOT_DEV_APP_NAME: 'LBCBot caps check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_CAMERA: CAMERA, LBCBOT_TEST_HIDDEN: '1' });
    const app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [ROOT], env, cwd: ROOT, timeout: 30000 });
    const page = await app.firstWindow({ timeout: 20000 });
    page.on('pageerror', (e) => { failed += 1; console.log(`FAIL page error ${e.message || e}`); });
    await page.waitForLoadState('domcontentloaded');
    await app.evaluate(({ BrowserWindow }, [w, h]) => { for (const b of BrowserWindow.getAllWindows()) if (/index\.html/.test(b.webContents.getURL())) b.setContentSize(w, h); }, [W, H]);
    // (Before the page's own scripts on any later load, and now for this one.)
    await app.context().addInitScript(fakeCameras);
    await page.evaluate(fakeCameras);
    return { app, page };
}

(async function main() {
    if (!CAMERA || !fs.existsSync(CAMERA) || !OUT) { console.error('usage: node tools/vtuber-capture-caps-check.js <camera.y4m> <out dir>'); process.exit(2); }
    fs.mkdirSync(OUT, { recursive: true });
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-caps-data-'));
    process.on('exit', () => fs.rmSync(userData, { recursive: true, force: true }));
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ autoConnectObs: false, testTools: true }));
    const out = { app: ROOT };
    const { app, page } = await launch(userData);
    const after = await page.evaluate(() => !!window.vtuberCaptureCams);
    out.after = after;

    const card = () => page.evaluate(() => window.captureCardState());
    const text = (sel) => page.evaluate((s) => (document.querySelector(s) || {}).textContent || '', sel);
    const shown = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !e.hidden && e.getClientRects().length > 0; }, sel);
    const shot = async (name) => {
        await wait(400);
        await page.locator('#vt-cap').screenshot({ path: path.join(OUT, `${name}.png`) });
        out[name] = { disk: await text('#vt-cap-disk'), msg: await text('#vt-cap-msg'), cams: (await card()).cams.map((c) => `${c.include ? '[x]' : '[ ]'} ${c.name}${c.why ? ` (${c.why})` : ''}${c.front ? ' FRONT' : ''}`) };
    };
    const set = (list, fail) => page.evaluate(([l, f]) => window.__fake.set(l, f), [list, fail || {}]);
    const listed = (n, previews = true) => until(async () => {
        const c = await card();
        const dev = c.cams.filter((x) => x.kind === 'device');
        return c.on && dev.length === n && (!previews || dev.every((x) => x.preview || x.why)) ? c : null;
    }, 12000);
    const tile = (name) => page.locator('.vt-cap__cam', { hasText: name }).first();
    const ask = (names) => page.evaluate((n) => window.lbcbot.vtuber.capture.get(n), names);

    try {
        const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
        check('no window on screen', visible.length > 0 && visible.every((v) => !v), visible);

        // ---- 1, 3 and 8 cameras -------------------------------------------------------------------------------------------------------
        await set(ONE);
        await page.click('.nav__item[data-pane="vtuber"]');
        // (The page may load again as the app settles, and its cameras with it: set again until the card lists them.)
        const one = await until(async () => {
            if (!(await page.evaluate(() => !!window.__fake && window.__fake.list.length === 1))) await page.evaluate(fakeCameras).then(() => set(ONE));
            const c = await card();
            return c.on && c.cams.length === 1 && c.cams[0].name === 'Logitech BRIO' && (c.cams[0].preview || c.cams[0].why) ? c : null;
        }, 15000, 500);
        check('1 camera listed, its preview on', !!one && one.cams[0].preview, one && one.cams);
        await shot('cams-1');
        await set(THREE);
        check('3 cameras listed', !!(await listed(3)));
        await shot('cams-3');
        // Eight: OBS's Virtual Camera not started (no picture), Snap's held by another app.
        await set(EIGHT, { 'OBS Virtual Camera': 'AbortError', 'Snap Camera': 'NotReadableError' });
        const eight = await listed(8);
        check('8 cameras listed', !!eight);
        await shot('cams-8');
        if (after && eight) {
            const inc = Object.fromEntries(eight.cams.map((c) => [c.name, c.include]));
            check('the virtual cameras start unticked, the real ones ticked', THREE.every((c) => inc[c.label]) && EIGHT.slice(3).every((c) => !inc[c.label]), inc);
            const st = await card();
            const r = await ask({ names: st.cams.filter((c) => c.include).map((c) => c.name) });
            const three = r.disk.moves;
            check('the hours count the 3 ticked cameras', three.measured === 0 && within(three.hour, 3 * 3385800000, 0.001), { hour: three.hour });
            check('the disk line says them', new RegExp(`about ${Math.floor(three.hours)} h`).test(st.disk), st.disk);
            const obs = st.cams.find((c) => c.name === 'OBS Virtual Camera'), snap = st.cams.find((c) => c.name === 'Snap Camera');
            check("OBS's camera: it sends no picture, start its Virtual Camera", /start the Virtual Camera in OBS/.test(obs.why), obs.why);
            check('a held camera: busy', /Another app is using/.test(snap.why), snap.why);
            check('the refresh button on screen before Record', await shown('#vt-cap-again'));
            check('the cap on screen before Record', (await shown('#vt-cap-capbox')) && (await page.inputValue('#vt-cap-cap')) === '250');
        }

        // ---- A failed camera tried again; OBS's after a refresh ------------------------------------------------------------------------
        // He ticks OBS's camera by hand: still no picture.
        await tile('OBS Virtual Camera').locator('.vt-cap__inc input').check().catch(() => {});
        await shot('obs-failed');
        // Snap's let go: tried again by itself (after), without a click.
        const opens0 = await page.evaluate(() => window.__fake.opens);
        await page.evaluate(() => { window.__fake.fail = { 'OBS Virtual Camera': 'AbortError' }; });
        const snapBack = await until(async () => (await card()).cams.some((c) => c.name === 'Snap Camera' && c.preview && !c.why), 14000, 250);
        const opens1 = await page.evaluate(() => window.__fake.opens);
        if (after) check('a camera another app let go comes back by itself, tried one at a time', !!snapBack && opens1 - opens0 <= 4, { opens: opens1 - opens0 });
        // OBS's Virtual Camera started; the refresh.
        await page.evaluate(() => { window.__fake.fail = {}; });
        if (after) {
            const t0 = Date.now();
            await page.click('#vt-cap-again');
            const obsBack = await until(async () => (await card()).cams.find((c) => c.name === 'OBS Virtual Camera' && c.preview && !c.why), 4000, 100);
            check("OBS's camera back after a refresh, still ticked", !!obsBack && obsBack.include, { ms: Date.now() - t0 });
        } else await wait(4000);
        await shot('obs-refreshed');

        // ---- His choices, the page opened again --------------------------------------------------------------------------------------
        await tile('HD Pro Webcam C920').locator('.vt-cap__inc input').uncheck();
        await tile('NVIDIA Broadcast').locator('.vt-cap__inc input').check();
        await tile('Razer Kiyo Pro').locator('.vt-cap__front input').check();
        await wait(300);
        const chose = await card();
        const mine = (c) => c.cams.filter((x) => x.kind === 'device').map((x) => [x.name, x.include]);
        const frontOf = (c) => (c.cams.find((x) => x.key === c.front) || {}).name;
        out.chose = { cams: mine(chose), front: frontOf(chose) };
        // (The page loaded again: nothing of the card's is left but what main saved. The app's restart reads the same file, checked below.)
        await page.reload();
        await page.waitForLoadState('domcontentloaded');
        await page.evaluate(fakeCameras);
        await set(EIGHT);
        await page.click('.nav__item[data-pane="vtuber"]');
        await until(async () => (await card()).on, 5000);
        await set(EIGHT);
        const again = await listed(8);
        if (!again) console.log('reopened:', JSON.stringify(await page.evaluate(() => ({ url: location.href, fake: !!window.__fake && window.__fake.list.length, card: window.captureCardState() }))));
        await shot('reopened');
        if (after) {
            check('the app opened again: every tick as he left it', !!again && JSON.stringify(mine(again)) === JSON.stringify(out.chose.cams), again && mine(again));
            check('… and Front', !!again && frontOf(again) === out.chose.front, again && frontOf(again));
            const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).capture || {};
            check('saved by name in main', saved.picks && saved.picks['HD Pro Webcam C920'] === false && saved.picks['NVIDIA Broadcast'] === true && saved.front === 'Razer Kiyo Pro', saved);
        }

        // ---- Near the cap, before Record ----------------------------------------------------------------------------------------------
        if (after) {
            await app.evaluate(() => global.__vtuberCapture.setUsed(249.5e9));
            await page.click('#vt-cap-again');
            await until(async () => /left of 250 GB/.test(await text('#vt-cap-disk')), 5000);
            await wait(300);
            await shot('near-cap');
            check('near the cap: no Record, the reason in place', (await page.isDisabled('#vt-cap-rec')) && /Under an hour left of your 250 GB/.test(await text('#vt-cap-msg')), { disk: await text('#vt-cap-disk'), msg: await text('#vt-cap-msg') });
            // A bigger cap, typed: autosaved, and the hours come back.
            await page.fill('#vt-cap-cap', '300');
            await page.locator('#vt-cap-cap').blur();
            const up = await until(async () => /left of 300 GB · about \d+ h/.test(await text('#vt-cap-disk')), 5000);
            const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).capture || {};
            check('the cap typed: autosaved, the hours back', !!up && saved.capGb === 300 && !(await page.isDisabled('#vt-cap-rec')), { disk: await text('#vt-cap-disk'), capGb: saved.capGb });
            await page.fill('#vt-cap-cap', '250');
            await page.locator('#vt-cap-cap').blur();
            await app.evaluate(() => global.__vtuberCapture.setUsed(0));
        }

        // ---- A session of three stand-ins from the card -------------------------------------------------------------------------------
        await app.evaluate((_e, list) => global.__vtuberCapture.offerStandins(list), STANDINS);
        await set([]);
        await page.click('.nav__item[data-pane="activity"]');
        await page.click('.nav__item[data-pane="vtuber"]');
        const ready = await until(async () => { const c = await card(); return c.cams.length === 3 && c.cams.every((x) => x.kind === 'standin' && x.include) ? c : null; }, 10000);
        check('three stand-ins listed and ticked', !!ready, ready && ready.cams.map((c) => c.name));
        await until(async () => /about \d+ h/.test(await text('#vt-cap-disk')), 5000);
        out.estimate = await text('#vt-cap-disk');
        await page.click('#vt-cap-rec');
        const running = await until(async () => (await card()).running, 20000);
        check('Record: running', !!running);
        const st0 = await app.evaluate(() => global.__vtuberCapture.status());
        const t0 = Date.parse(st0.start ? st0.start.wall : new Date().toISOString());
        await wait(4000);
        if (after) check('the refresh and the cap hidden while recording', !(await shown('#vt-cap-again')) && !(await shown('#vt-cap-capbox')));
        await shot('recording');
        await until(async () => Date.now() - t0 >= SECONDS * 1000, SECONDS * 1000 + 5000, 1000);
        const st = await app.evaluate(() => global.__vtuberCapture.status());
        const disk = await text('#vt-cap-disk');
        const onDisk = dirBytes(st.dir);
        const secs = (Date.now() - t0) / 1000;
        out.session = { dir: path.basename(st.dir), secs, onDisk, counted: st.disk.bytes, hour: st.disk.hour, measured: st.disk.measured, hours: st.disk.hours, disk };
        if (after) {
            check('a minute in, the card uses the measured rate', st.disk.measured === true);
            check("the measured rate against the bytes on disk (10%)", within((st.disk.hour * secs) / 3600, onDisk), { estimate: Math.round((st.disk.hour * secs) / 3600), onDisk });
            // (The line is the last second's push, the status this one's: the same within 10%.)
            const said = /about (\d+) h left/.exec(disk);
            check('the card says those hours', !!said && within(Number(said[1]) + 0.5, st.disk.hours, 0.1), { disk, hours: st.disk.hours });
            // Near the cap while recording, then at it: the session stops by itself and says why, in place.
            await app.evaluate((_e, n) => global.__vtuberCapture.setUsed(n), 250e9 - st.disk.bytes - 0.15e9);
            await until(async () => /min left/.test(await text('#vt-cap-disk')), 4000);
            await shot('recording-near-cap');
            check('near the cap while recording: minutes left, in red', /left of 250 GB · about \d+ min left/.test(await text('#vt-cap-disk')) && (await page.evaluate(() => document.querySelector('#vt-cap-disk').classList.contains('is-bad'))), await text('#vt-cap-disk'));
            await app.evaluate((_e, n) => global.__vtuberCapture.setUsed(n), 250e9);
            const stopped = await until(async () => { const c = await card(); return !c.running && /cap/.test(c.msg) ? c : null; }, 8000);
            await shot('stopped-at-cap');
            check('at the cap: stopped cleanly, the reason in place', !!stopped && /Stopped: at your 250 GB cap/.test(stopped.msg), stopped && stopped.msg);
            await app.evaluate(() => global.__vtuberCapture.setUsed(0));
        } else {
            await shot('recording-near-cap');
            await page.click('#vt-cap-rec');
            await until(async () => !(await card()).running, 15000);
            await shot('stopped-at-cap');
        }
        const ended = await until(async () => { const s = await app.evaluate(() => global.__vtuberCapture.status()); return s.running ? null : true; }, 15000);
        check('the session over', !!ended);
        const fin = JSON.parse(fs.readFileSync(path.join(st.dir, 'session.json'), 'utf8'));
        const ran = (Date.parse(fin.stop && fin.stop.wall) - Date.parse(fin.start && fin.start.wall)) / 1000;
        const total = dirBytes(st.dir);
        out.done = { ran, total, bph: Math.round((total / ran) * 3600) };
        if (after) {
            // The next estimate for those three: their measured rates, against what the session wrote.
            const names = (await card()).cams.filter((c) => c.include).map((c) => c.name);
            const r = await ask({ names });
            out.next = { hour: r.disk.moves.hour, measured: r.disk.moves.measured, disk: await text('#vt-cap-disk') };
            check('between sessions: the three measured rates', r.disk.moves.measured === 3 && within(r.disk.moves.hour, out.done.bph), { estimate: r.disk.moves.hour, wrote: out.done.bph });
            await page.click('.nav__item[data-pane="activity"]');
            await page.click('.nav__item[data-pane="vtuber"]');
            await until(async () => /about \d+ h/.test(await text('#vt-cap-disk')), 5000);
            await shot('after-session');
        }
    } catch (e) {
        failed += 1;
        console.log(`FAIL ${e.stack || e}`);
    } finally {
        fs.writeFileSync(path.join(OUT, 'caps-check.json'), JSON.stringify(out, null, 2));
        await app.close().catch(() => {});
    }
    console.log(failed ? `${failed} FAILED` : 'ALL PASS');
    process.exit(failed ? 1 : 0);
}());
