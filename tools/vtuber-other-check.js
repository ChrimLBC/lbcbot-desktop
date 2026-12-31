#!/usr/bin/env node
'use strict';

/**
 * The "Other tracker" card's check (VT-36): the app from source with no window on screen, Chromium's pattern as its camera, a stand-in for OBS and
 * the stand-in tracker (tools/vmc-send.js), driven as a person would.
 *
 *   node tools/vtuber-other-check.js <out dir>
 *     PLAYWRIGHT_CORE  where playwright-core is (it drives Electron; not a dependency of the app)
 *     PAGE_ONLY=1      only a picture of the page as it opens (for a build from before)
 *
 * No check opens a port to the network: before anything is pressed, main's dgram is wrapped so that only 127.0.0.1 is really opened. A socket asked
 * for on any other address is noted and never made, and this computer's own addresses are replaced with a made-up one. Ports 4231 to 4238.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const { fork } = require('child_process');
const { WebSocketServer } = require('ws');
const msgpack = require('@msgpack/msgpack');

const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-other-'));
const ROOT = process.env.VTUBER_ROOT || path.join(__dirname, '..');
const PORT = 4231, OBS_PORT = 4238, HOME = '192.168.1.20';
const { _electron } = (() => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
})();

let failed = 0, step = 'the start';
const check = (name, ok, extra) => { step = name; if (!ok) failed += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ` ${JSON.stringify(extra)}` : ''}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await wait(40); } };

/** A stand-in for OBS (obs-websocket 5) with the avatar's overlay showing: it keeps each frame it's sent. */
function standInObs() {
    const url = `https://lbcbot.com/component-view?isComponentView=true&componentType=OVERLAY&data=${Buffer.from(JSON.stringify({ key: 'not-a-real-key', overlayId: 'ovl-follow' })).toString('base64')}`;
    const frames = [], answers = {
        GetVersion: { obsVersion: '31.0.0', obsWebSocketVersion: '5.5.4', rpcVersion: 1, availableRequests: [], supportedImageFormats: [], platform: 'x', platformDescription: '' },
        GetCurrentProgramScene: { sceneName: 'Live', currentProgramSceneName: 'Live' }, GetStudioModeEnabled: { studioModeEnabled: false },
        GetSceneItemList: { sceneItems: [{ sceneItemId: 1, sourceName: 'Avatar', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, isGroup: null }] },
        GetInputSettings: { inputKind: 'browser_source', inputSettings: { url } }, GetSceneList: { currentProgramSceneName: 'Live', scenes: [{ sceneName: 'Live', sceneIndex: 0 }] },
    };
    const wss = new WebSocketServer({ host: '127.0.0.1', port: OBS_PORT, handleProtocols: (p) => (p.has('obswebsocket.msgpack') ? 'obswebsocket.msgpack' : 'obswebsocket.json') });
    wss.on('connection', (ws) => {
        const packed = ws.protocol === 'obswebsocket.msgpack', say = (m) => ws.send(packed ? msgpack.encode(m) : JSON.stringify(m));
        say({ op: 0, d: { obsWebSocketVersion: '5.5.4', rpcVersion: 1 } });
        ws.on('message', (b) => {
            const m = packed ? msgpack.decode(b) : JSON.parse(String(b));
            if (m.op === 1) say({ op: 2, d: { negotiatedRpcVersion: 1 } });
            if (m.op !== 6) return;
            const { requestType, requestId, requestData } = m.d;
            if (requestType === 'CallVendorRequest') frames.push({ at: performance.now(), f: requestData.requestData.event_data });
            const data = requestType === 'CallVendorRequest' ? {} : answers[requestType];
            say({ op: 7, d: { requestType, requestId, requestStatus: data ? { result: true, code: 100 } : { result: false, code: 600 }, ...(data ? { responseData: data } : {}) } });
        });
    });
    return { frames, ready: new Promise((r) => wss.once('listening', r)), close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}

/** The stand-in tracker, a process of its own. */
const playing = new Set();
function play(args) {
    const p = fork(path.join(__dirname, 'vmc-send.js'), ['--port', String(PORT), ...args], { silent: true });
    playing.add(p);
    p.on('exit', () => playing.delete(p));
    return { stop: () => new Promise((r) => { if (p.exitCode !== null) r(); else { p.once('exit', r); p.kill(); } }) };
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const obs = standInObs();
    await obs.ready;
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-other-data-'));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({
        obsConnections: [{ id: 'standin', url: `ws://127.0.0.1:${OBS_PORT}`, name: 'Stand-in', reported: '', local: true, enabled: true }], autoConnectObs: true,
    }));
    const saved = () => JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).vtuber || {};
    const env = { ...process.env, LBCBOT_DEV_APP_NAME: 'LBCBot other tracker check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_FAKE_CAMERAS: '1', LBCBOT_TEST_HIDDEN: '1', LBCBOT_TEST_FOLLOWING: 'ovl-follow' };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await _electron.launch({ executablePath: require(path.join(__dirname, '..', 'node_modules', 'electron')), args: [ROOT], env, cwd: ROOT, timeout: 30000 });
    const errors = [];
    try {
        const page = await app.firstWindow({ timeout: 20000 });
        page.on('pageerror', (e) => errors.push(`${e.message || e} (after: ${step})`));
        page.on('console', (m) => { if (m.type() === 'error' && !/XNNPACK|odml\.pa\.googleapis\.com/.test(m.text())) errors.push(`${m.text()} (after: ${step})`); });
        const hidden = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible()));
        check('no window on screen', hidden);
        // Only this computer's own address is ever really opened; any other is noted, and answers as if it had.
        await app.evaluate(({ app: a }, home) => {
            const real = process.getBuiltinModule('dgram'), create = real.createSocket;
            a.asked = [];
            real.createSocket = (...args) => {
                const s = create.apply(real, args), bind = s.bind.bind(s);
                s.bind = (o, done) => {
                    a.asked.push(o); a.last = s;
                    if (o && o.address === '127.0.0.1') return bind(o, done);
                    setImmediate(done);
                    return s;
                };
                return s;
            };
            process.getBuiltinModule('os').networkInterfaces = () => ({ 'Wi-Fi': [{ address: home, family: 'IPv4', internal: false }] });
        }, HOME);
        const asked = () => app.evaluate(({ app: a }) => a.asked);
        await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.setContentSize(946, 1180); w.webContents.setZoomFactor(1.1); });
        await page.waitForLoadState('domcontentloaded');
        await page.evaluate(() => {
            const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            window.opened = [];
            navigator.mediaDevices.getUserMedia = async (c) => { const s = await open(c); window.opened.push(s); return s; };
        });
        const cameras = () => page.evaluate(() => window.opened.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length);
        const shot = async (name) => {
            await page.mouse.move(1, 1);
            // (Drawn twice since the last change, and a picture thrown away: a window that's never shown can hand over the one before.)
            await page.evaluate(() => { document.activeElement.blur(); return new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300))); }); });
            const take = () => app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
            await take();
            await wait(200);
            const png = await take();
            fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(png, 'base64'));
        };
        const text = (id) => page.textContent(`#${id}`);
        const says = (id, re, ms = 6000) => until(async () => re.test(await text(id)), ms);
        const pick = (key, value) => page.click(`#vto input[data-key="${key}"][value="${value}"]`);
        const phase = () => page.evaluate(() => window.vtuberStats().phase);
        await page.click('.nav__item[data-pane="vtuber"]');
        await says('vt-obs-text', /OBS is connected/);
        await shot('1-off');
        if (process.env.PAGE_ONLY) return;

        // Off: nothing is open, and the page has already said what Windows will ask.
        const ask = await text('vto-ask');
        check('off: no port, the choices put away, and what the system will ask said beforehand', (await asked()).length === 0 && await page.isHidden('#vto-body')
            && /pick your network/.test(ask) && (process.platform === 'linux' || /choose Allow/.test(ask)) && await page.isVisible('#vto-ask') && saved().other === undefined, ask);

        // On: this computer alone, quiet.
        await page.evaluate(() => window.lbcbot.vtuber.update({ other: { port: 4231 } }));
        await page.click('#vto-on');
        await says('vto-text', /Nothing is arriving yet/);
        const first = await asked();
        check('on: the port opens on this computer alone, and the light says nothing is arriving', JSON.stringify(first) === JSON.stringify([{ port: PORT, address: '127.0.0.1' }]) && await text('vto-address') === '127.0.0.1'
            && saved().other.on === true, { asked: first, light: await text('vto-text') });
        await shot('2-on-quiet');

        // A phone's face and head: said, with the webcam's arms beside them.
        await page.click('#vt-go');
        check('Start: the webcam opens (its arms are wanted)', await until(async () => await phase() === 'on' && await cameras() === 1, 30000), { cameras: await cameras() });
        let p = play(['--parts', 'face,head', '--seconds', '60', '--face', 'iphone']);
        // (Timed by the page's own hand, with the longest it stood still meanwhile: a busy machine holds it up as the webcam's reader warms up.)
        const light = await page.evaluate(() => new Promise((done) => {
            const t0 = performance.now();
            let before = t0, still = 0;
            const look = () => {
                const now = performance.now(), right = document.getElementById('vto-text').textContent === 'Arriving: face and head.';
                still = Math.max(still, now - before); before = now;
                if (right || now - t0 > 30000) done({ right, ms: Math.round(now - t0), still: Math.round(still) }); else setTimeout(look, 20);
            };
            look();
        }));
        const from = performance.now(), had = obs.frames.length;
        await until(async () => obs.frames.length >= had + 10, 6000);
        const some = obs.frames.slice(-10).map((x) => x.f), took = Math.round(performance.now() - from);
        check('arriving: "Arriving: face and head.", and frames reach OBS', light.right && light.ms - light.still < 6000 && some.length === 10 && some.some((f) => f.hy !== 0 || f.hp !== 0), { light: await text('vto-text'), ms: light.ms, still: light.still, tenIn: took, last: some.at(-1) });
        await shot('3-arriving-face-and-head');

        // All of it: the webcam is let go, and comes back when it's asked for.
        await p.stop();
        p = play(['--seconds', '90']);
        await pick('hands', 'other');
        const let1 = await until(async () => await cameras() === 0, 5000);
        const all = await says('vto-text', /^Arriving: face, head, arms and hands\.$/, 9000);
        const n0 = obs.frames.length, t0 = performance.now();
        await wait(3000);
        const hz = (obs.frames.length - n0) / ((performance.now() - t0) / 1000);
        check(`all of it from the other tracker: the webcam is let go, still running, ${hz.toFixed(1)} frames a second to OBS`, let1 && all && await phase() === 'on' && /webcam is off/.test(await text('vt-why')) && hz <= 31 && hz >= 20,
            { light: await text('vto-text'), corner: await text('vt-state'), last: obs.frames.at(-1).f });
        await shot('4-all-of-it');
        // (Another camera picked from the list meanwhile: saved for when it's wanted, not opened.)
        const opened = await page.evaluate(() => {
            const n = window.opened.length, s = document.getElementById('vt-camera');
            s.append(new Option('Another', 'another')); s.value = 'another';
            s.dispatchEvent(new Event('change'));
            return n;
        });
        await until(async () => saved().cameraId === 'another', 3000);
        await wait(700);
        check('another camera picked while the webcam is off: saved, not opened', saved().cameraId === 'another' && await cameras() === 0 && await page.evaluate(() => window.opened.length) === opened && await phase() === 'on');
        await page.click('#vto-ahead');
        check('"Look straight ahead now" is taken and saved', await until(async () => Array.isArray(saved().other.zero), 3000));
        await page.click('#vto-swap');
        check('"Swap left and right" is saved', await until(async () => saved().other.swap === true, 3000));
        await page.click('#vto-swap');
        await pick('face', 'webcam');
        check('the face back to the webcam: it opens again', await until(async () => await cameras() === 1 && await phase() === 'on', 30000));
        await pick('face', 'other');
        await until(async () => await cameras() === 0, 5000);
        await page.click('#vt-go');
        check('Stop: nothing more goes to OBS, the light goes on saying what arrives, and to press Start', await until(async () => await phase() === 'off', 3000) && await (async () => { await wait(150); const n = obs.frames.length; await wait(500); return obs.frames.length === n; })()
            && /^Arriving: .*\. Press Start to move your avatar\.$/.test(await text('vto-text')), { light: await text('vto-text') });

        // The webcam that stops, and one that can't be had: the phone's face goes on, and the page says why there is no webcam.
        await pick('hands', 'webcam');
        await page.click('#vt-go');
        await until(async () => await phase() === 'on' && await cameras() === 1, 30000);
        await page.evaluate(() => { window.opened.at(-1).getTracks()[0].stop(); });
        const goesOn = async () => { const n = obs.frames.length; await wait(700); return obs.frames.length - n > 8; };
        const stopped = await says('vt-why', /The camera stopped\. The other tracker goes on without it\./);
        check('the webcam stops: the other tracker goes on, and the page says so', stopped && await phase() === 'on' && await goesOn(), { why: await text('vt-why') });
        await page.click('#vt-go');
        await until(async () => await phase() === 'off', 3000);
        await page.evaluate(() => { const m = navigator.mediaDevices; window.realCamera = m.getUserMedia; m.getUserMedia = async () => { throw new DOMException('none', 'NotFoundError'); }; });
        await page.click('#vt-go');
        const none = await says('vt-why', /No camera found\. The other tracker goes on without it\./);
        check('no webcam at all: Start still starts, with the other tracker alone', none && await phase() === 'on' && await goesOn(), { why: await text('vt-why') });
        await shot('7-no-webcam');
        await page.evaluate(() => { navigator.mediaDevices.getUserMedia = window.realCamera; });
        await page.click('#vto-on');
        check('switched off then: the webcam is asked for again, and has it all', await until(async () => await phase() === 'on' && await cameras() === 1, 30000) && !/goes on/.test(await text('vt-why')));
        await page.click('#vt-go');
        await until(async () => await phase() === 'off', 3000);
        await page.click('#vto-on');
        await says('vto-text', /^Arriving/);
        await p.stop();
        check('it stops: the light says so', await says('vto-text', /Nothing is arriving yet/, 4000));

        // The port taken by another app: said by its number, a free one offered, and it opens.
        await page.click('#vto-on');
        await until(async () => await page.isHidden('#vto-body'), 3000);
        const holder = dgram.createSocket('udp4');
        await new Promise((r) => holder.bind({ port: PORT, address: '127.0.0.1' }, r));
        await page.click('#vto-on');
        await says('vto-text', /already using port 4231/);
        await until(async () => await page.isVisible('#vto-free'), 3000);
        await shot('5-port-taken');
        const free = await text('vto-free');
        check('the port taken: said by its number, with a free one offered', /^Use 423[2-7]$/.test(free) && await page.isVisible('#vto-again'), { light: await text('vto-text'), free });
        await page.click('#vto-free');
        check('the free one opens, and is the port to type', await says('vto-text', /Nothing is arriving yet/) && await page.inputValue('#vto-port') === free.slice(4), { port: await page.inputValue('#vto-port') });
        await page.fill('#vto-port', String(PORT));
        await page.press('#vto-port', 'Enter');
        await says('vto-text', /already using port 4231/);
        await new Promise((r) => holder.close(r));
        await page.click('#vto-again');
        check('"Try again" once the other app is closed: it opens', await says('vto-text', /Nothing is arriving yet/));
        await app.evaluate(({ app: a }) => { a.last.emit('error', Object.assign(new Error('gone'), { code: 'ENETDOWN' })); });
        const gone = await says('vto-text', /^Port 4231 stopped working\.$/), offer = [await page.isVisible('#vto-again'), await page.isHidden('#vto-free')], said = await text('vto-text');
        await page.click('#vto-again');
        check('the port stops working while it is open: said as that, with no other app blamed, and "Try again" opens it', gone && offer.every(Boolean) && await says('vto-text', /Nothing is arriving yet/), { light: said });
        await page.fill('#vto-port', '80');
        await page.press('#vto-port', 'Enter');
        check('a number that is no port to use is put back', await page.inputValue('#vto-port') === String(PORT) && saved().other.port === PORT);

        // The network: this PC's address to type into the phone. (What it asks for, not opened: see the head.)
        await pick('net', 'network');
        await until(async () => (await asked()).at(-1).address !== '127.0.0.1' && /Nothing is arriving/.test(await text('vto-text')), 6000);
        const last = (await asked()).at(-1);
        check("on the network: every address asked for, and this PC's shown to type into the phone", last.address === '0.0.0.0' && last.port === PORT && await text('vto-address') === HOME, { asked: last, address: await text('vto-address') });
        await shot('6-on-the-network');
        await pick('net', 'pc');
        await until(async () => (await asked()).at(-1).address === '127.0.0.1', 3000);

        // The words and the fit.
        const words = await page.evaluate(() => { const c = document.getElementById('vto').cloneNode(true); return [c.textContent, ...[...c.querySelectorAll('[title],[aria-label]')].map((n) => `${n.title} ${n.getAttribute('aria-label') || ''}`)].join(' '); });
        check('no word on it that only a programmer knows', !/\b(?:OSC|UDP|blend ?shapes?|bones?|quaternion|socket|localhost|packets?|protocol|IP)\b/i.test(words), words.match(/\b(?:OSC|UDP|blend ?shapes?|bones?|quaternion|socket|localhost|packets?|protocol|IP)\b/i));
        const fits = await page.evaluate(() => { const c = document.getElementById('vto'), pane = document.getElementById('pane-vtuber'); return { card: c.scrollWidth <= c.clientWidth, pane: pane.scrollWidth <= pane.clientWidth }; });
        check('nothing runs over its edge at half a screen', fits.card && fits.pane, fits);
        await page.click('#vto-on');
        const count = (await asked()).length;
        await wait(500);
        check('off again: no port asked for', await page.isHidden('#vto-body') && (await asked()).length === count);
        check('no errors on the page', errors.length === 0, errors.slice(0, 5));
    } catch (e) {
        check(`the run finished (${String(e && e.stack).split('\n').slice(0, 3).join(' | ')})`, false);
    } finally {
        for (const p of playing) p.kill();
        await app.close().catch(() => {});
        obs.close();
        fs.rmSync(userData, { recursive: true, force: true });
        console.log(failed ? `${failed} FAILED` : 'all passed');
        process.exitCode = failed ? 1 : 0;
    }
})();
