#!/usr/bin/env node
'use strict';

/**
 * The VTuber page's check (HANDOFF-vtuber step 4 part 2, VT-9): the app from source with no window on screen, a recorded face as its camera
 * and a stand-in for OBS, driven as a person would.
 *
 *   node tools/vtuber-check.js <camera.y4m> [out dir]
 *     PLAYWRIGHT_CORE  where playwright-core is (it drives Electron; not a dependency of the app)
 *     VTUBER_APP       an app.asar from `electron-builder --dir` instead of the source: the packaged files (MediaPipe's wasm, the model)
 *                      read from inside the archive. Run by this repo's Electron, so it is still a test run (not `app.isPackaged`).
 *     VTUBER_OBS_URL   a real OBS's obs-websocket (ws://127.0.0.1:4455) instead of the stand-in (VT-13); VTUBER_OBS_PASSWORD its
 *                      password, if it asks one (handed to the app in its test settings only, deleted however the check ends; never
 *                      printed, and kept out of the app's environment). That OBS must hold what the stand-in holds: scenes "Live" and
 *                      "Be right back", and in "Live" a browser source "Avatar" showing the overlay `ovl-follow` (its URL's `data`;
 *                      VTUBER_OVERLAY names another). It refuses to start in studio mode or while any output is on (streaming,
 *                      recording, replay buffer, virtual camera, a plugin's), and stops touching OBS if one starts. The app talks to OBS
 *                      through a tap on a local port that passes every message as it is, notes each CallVendorRequest and OBS's answer
 *                      to it, and itself answers "no" to anything but reads and emit_event; the check hides and shows "Avatar" and
 *                      switches scenes through a connection of its own, and puts both back as they were at the end. Seen on a Mac
 *                      (OBS 33.0.0, obs-browser 2.27.4): when OBS starts with no browser source at all, no browser source made later
 *                      opens its page until OBS restarts, so keep "Avatar" in the scene collection.
 *     OVERLAY_BASE     the stand-in's overlay page (https://lbcbot.com); the app reads only the URL's `data`.
 *
 * The camera is a FILE: Chromium's fake device plays it (test mode only: main/index.js's LBCBOT_TEST_CAMERA), so no check turns a camera on.
 * The stand-in speaks obs-websocket 5 (Hello, Identify, requests, events) over a local port, holds one scene with the overlay's browser source
 * and records each CallVendorRequest the app makes: obs-browser's emit_event, as OBS would hand it to the page. It is never OBS itself.
 *
 * It proves, one pass each: the page tracks the camera's face and Calibrates (saved); frames reach "OBS" only while a following source is
 * shown (not before, not once hidden, not in another scene); a mood's button and its shortcut set the mood; OBS lost is said. The frames OBS
 * received are written to <out>/received.json for the web app's avatar check (LBCBot-frontend tools/avatar-track-check.js, TRACK_RECEIVED),
 * which plays them to an avatar. Screenshots of each state go to <out>/*.png (946x920 at 110%, the half-screen size).
 *
 * The arms and hands (VT-10): run on the web app's arms reel (LBCBot-frontend tools/tracker/fixtures.sh: ~/.lbcbot/vtuber-fixtures/arms-reel.y4m,
 * six real people waving, pointing, crossing their arms), it also proves the Arms and Hands switches (Arms on and Hands off at first, styled as
 * the page's other switch, in the camera's row), that frames with an arm or a hand reach "OBS" as version 2 (and received.json), Hands switched on
 * and Arms off while it runs, and Calibrate taking the arms' rest. Each reading (the face alone, with the arms, with the hands too) is measured
 * over 300 frames: each model's time a frame, the camera-to-sent time and each process's CPU (the GPU process's among them): result.json's
 * `reads` and COST.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const msgpack = require('@msgpack/msgpack');

const CAMERA = process.argv[2];
const OUT = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-check-'));
const ROOT = path.join(__dirname, '..');
const APP = process.env.VTUBER_APP || ROOT;
const OVERLAY = process.env.VTUBER_OVERLAY || 'ovl-follow';
const ARGS_CAMERA = process.env.VTUBER_CAMERA_ARGS === '1';
const GONE_CAMERA = 'a-camera-unplugged-since';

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

/** Wait for a condition, asking every 50 ms, at most `ms`: its last answer (falsy when it never came). */
async function until(fn, ms, every = 50) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v || Date.now() > end) return v;
        await new Promise((r) => setTimeout(r, every));
    }
}

/* ---- The stand-in for OBS --------------------------------------------------------------------------------------------------------- */

const overlayUrl = (overlayId) => `${process.env.OVERLAY_BASE || 'https://lbcbot.com'}/component-view?isComponentView=true&componentType=OVERLAY&data=${
    Buffer.from(JSON.stringify({ key: 'not-a-real-key', overlayId })).toString('base64')}`;

function standIn() {
    const scenes = {
        Live: [
            { sceneItemId: 1, sourceName: 'Game', inputKind: 'game_capture', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, isGroup: null },
            { sceneItemId: 2, sourceName: 'Avatar', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: false, isGroup: null },
        ],
        'Be right back': [],
    };
    const inputs = { Avatar: { inputKind: 'browser_source', inputSettings: { url: overlayUrl(OVERLAY), width: 1920, height: 1080 } } };
    let program = 'Live';
    const vendor = [];
    const wire = []; // each CallVendorRequest's size on the wire, in bytes
    const asked = {};
    const sockets = new Set();
    // (obs-websocket 5 speaks JSON or MessagePack, as the client asks: the app's obs-websocket-js, required from Node, asks for MessagePack.)
    const wss = new WebSocketServer({
        host: '127.0.0.1', port: 0,
        handleProtocols: (p) => (p.has('obswebsocket.msgpack') ? 'obswebsocket.msgpack' : p.has('obswebsocket.json') ? 'obswebsocket.json' : false),
    });
    const pack = (ws) => (ws.protocol === 'obswebsocket.msgpack' ? (m) => ws.send(msgpack.encode(m)) : (m) => ws.send(JSON.stringify(m)));
    const unpack = (ws, buf) => (ws.protocol === 'obswebsocket.msgpack' ? msgpack.decode(buf) : JSON.parse(String(buf)));

    const answer = (type, d) => {
        asked[type] = (asked[type] || 0) + 1;
        switch (type) {
            case 'GetVersion': return { obsVersion: '31.0.0', obsWebSocketVersion: '5.5.4', rpcVersion: 1, availableRequests: [], supportedImageFormats: [], platform: 'macos', platformDescription: '' };
            case 'GetCurrentProgramScene': return { sceneName: program, sceneUuid: program, currentProgramSceneName: program, currentProgramSceneUuid: program };
            case 'GetStudioModeEnabled': return { studioModeEnabled: false };
            case 'GetSceneItemList': return scenes[d.sceneName] ? { sceneItems: scenes[d.sceneName] } : null;
            case 'GetInputSettings': return inputs[d.inputName] || null;
            case 'GetStreamStatus': return { outputActive: false, outputReconnecting: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputCongestion: 0, outputBytes: 0, outputSkippedFrames: 0, outputTotalFrames: 0 };
            case 'GetSceneList': return { currentProgramSceneName: program, currentPreviewSceneName: null, scenes: Object.keys(scenes).map((n, i) => ({ sceneName: n, sceneIndex: i })) };
            case 'CallVendorRequest':
                vendor.push({ at: Date.now(), d });
                return { vendorName: d.vendorName, requestType: d.requestType, responseData: {} };
            default: return null;
        }
    };

    wss.on('connection', (ws) => {
        const send = pack(ws);
        sockets.add(ws);
        ws.on('close', () => sockets.delete(ws));
        send({ op: 0, d: { obsWebSocketVersion: '5.5.4', rpcVersion: 1 } });
        ws.on('message', (buf) => {
            let m;
            try { m = unpack(ws, buf); } catch { return; }
            if (m.op === 1) send({ op: 2, d: { negotiatedRpcVersion: 1 } });
            if (m.op !== 6) return;
            const { requestType, requestId, requestData } = m.d || {};
            if (requestType === 'CallVendorRequest') wire.push(buf.length);
            const data = answer(requestType, requestData || {});
            send({
                op: 7,
                d: {
                    requestType, requestId,
                    requestStatus: data ? { result: true, code: 100 } : { result: false, code: 600, comment: 'Not in the stand-in' },
                    ...(data ? { responseData: data } : {}),
                },
            });
        });
    });
    const emit = (eventType, eventData) => {
        for (const ws of sockets) pack(ws)({ op: 5, d: { eventType, eventIntent: 1 << 2, eventData } });
    };
    return {
        vendor,
        wire,
        asked,
        listening: () => new Promise((resolve) => (wss.address() ? resolve() : wss.once('listening', resolve))),
        port: () => wss.address().port,
        connected: () => sockets.size > 0,
        show(on) {
            scenes.Live[1].sceneItemEnabled = on;
            emit('SceneItemEnableStateChanged', { sceneName: 'Live', sceneUuid: 'Live', sceneItemId: 2, sceneItemEnabled: on });
        },
        switchTo(name) {
            program = name;
            emit('CurrentProgramSceneChanged', { sceneName: name, sceneUuid: name });
        },
        close: () => new Promise((resolve) => {
            for (const ws of sockets) ws.terminate();
            wss.close(() => resolve());
        }),
    };
}

/* ---- A real OBS, through a tap (VTUBER_OBS_URL) ----------------------------------------------------------------------------------- */

// What the app may ask of a real OBS through the tap: reads, and obs-browser's emit_event. The tap itself answers anything else "no", so no
// change to the app can start an output or change a scene during a check.
const tapAllows = (d) => /^Get/.test(d.requestType)
    || (d.requestType === 'CallVendorRequest' && d.requestData && d.requestData.vendorName === 'obs-browser' && d.requestData.requestType === 'emit_event');
// A close passed on keeps its code (OBS's 4009 for a wrong password among them); one that can't be sent becomes 1011.
const closeCode = (code) => ((code >= 3000 && code <= 4999) || [1000, 1001, 1011].includes(code) ? code : 1011);

async function realObs(url, password) {
    const { WebSocket } = require('ws');
    const OBSWebSocket = require('obs-websocket-js').default;
    const { overlayIdOf } = require(path.join(ROOT, 'src/main/vtuber'));
    const control = new OBSWebSocket();
    // (Every wait on OBS has a limit: obs-websocket-js never settles a call whose connection dropped.)
    const limit = (p, ms, what) => {
        let timer;
        return Promise.race([p, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`OBS didn't answer ${what} in ${ms / 1000} s`)), ms); timer.unref(); })])
            .finally(() => clearTimeout(timer));
    };
    const call = (type, data) => limit(control.call(type, data), 5000, type);
    await limit(control.connect(url, password || undefined, { rpcVersion: 1 }), 10000, 'the login');
    const outputsOn = async () => {
        const on = [];
        for (const [name, req] of [['streaming', 'GetStreamStatus'], ['recording', 'GetRecordStatus'], ['virtual camera', 'GetVirtualCamStatus'], ['replay buffer', 'GetReplayBufferStatus']]) {
            // (No replay buffer set up: OBS answers 604, so it can't be on. No answer at all counts as on.)
            try { if ((await call(req)).outputActive) on.push(name); } catch (e) { if (e.code !== 604) on.push(`${name}?`); }
        }
        // (Plugins' outputs too: multistream, vertical, NDI, Source Record.)
        try { for (const o of (await call('GetOutputList')).outputs || []) if (o.outputActive) on.push(o.outputName); } catch { on.push('outputs?'); }
        return on;
    };
    const refuse = async (why) => { await limit(control.disconnect(), 5000, 'the goodbye').catch(() => {}); throw new Error(why); };
    const on = await outputsOn();
    if (on.length) await refuse(`OBS is ${on.join(', ')}: not touched`);
    // (In studio mode the app counts the preview as shown too: the check's "another scene on" would not hold.)
    if ((await call('GetStudioModeEnabled')).studioModeEnabled) await refuse('OBS is in studio mode: not touched');
    const scenes = (await call('GetSceneList')).scenes.map((x) => x.sceneName);
    const avatar = scenes.includes('Live') && (await call('GetSceneItemList', { sceneName: 'Live' })).sceneItems.find((x) => x.sourceName === 'Avatar');
    const shows = avatar && avatar.inputKind === 'browser_source' && overlayIdOf((await call('GetInputSettings', { inputName: 'Avatar' })).inputSettings.url) === OVERLAY;
    if (!shows || !scenes.includes('Be right back')) {
        await refuse(`OBS needs scenes "Live" and "Be right back" and, in "Live", a browser source "Avatar" showing the overlay ${OVERLAY} (has: ${scenes.join(', ')})`);
    }
    // (As the stand-in starts: "Live" on, "Avatar" hidden. Put back as it was at the end.)
    const before = { program: (await call('GetCurrentProgramScene')).currentProgramSceneName, avatar: avatar.sceneItemEnabled };
    await call('SetSceneItemEnabled', { sceneName: 'Live', sceneItemId: avatar.sceneItemId, sceneItemEnabled: false });
    await call('SetCurrentProgramScene', { sceneName: 'Live' });
    // An output started by anyone mid-run: the check touches OBS no more (and fails).
    const started = [];
    for (const ev of ['StreamStateChanged', 'RecordStateChanged', 'VirtualcamStateChanged', 'ReplayBufferStateChanged']) {
        control.on(ev, (d) => {
            if (!(d.outputActive || /STARTING/.test(d.outputState || '')) || started.includes(ev)) return;
            started.push(ev);
            console.log(`NOTE an OBS output started mid-run (${ev}): the check stops touching OBS`);
        });
    }

    const vendor = [];
    const wire = [];
    const asked = {};
    const refused = [];
    const pending = new Map();
    const sockets = new Set();
    const identified = new Set();
    let closed = false;
    const wss = new WebSocketServer({
        host: '127.0.0.1', port: 0,
        handleProtocols: (p) => (p.has('obswebsocket.msgpack') ? 'obswebsocket.msgpack' : p.has('obswebsocket.json') ? 'obswebsocket.json' : false),
    });
    const unpack = (protocol, buf) => (protocol === 'obswebsocket.msgpack' ? msgpack.decode(buf) : JSON.parse(String(buf)));
    wss.on('connection', (ws) => {
        const up = new WebSocket(url, ws.protocol || undefined);
        const early = [];
        sockets.add(ws);
        const reply = (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(ws.protocol === 'obswebsocket.msgpack' ? msgpack.encode(m) : JSON.stringify(m)); };
        const gone = () => { sockets.delete(ws); identified.delete(ws); };
        const broken = () => { gone(); ws.terminate(); up.terminate(); };
        ws.on('close', (code, reason) => { gone(); if (up.readyState === WebSocket.OPEN) up.close(closeCode(code), reason); else up.terminate(); });
        up.on('close', (code, reason) => { gone(); if (ws.readyState === WebSocket.OPEN) ws.close(closeCode(code), reason); });
        ws.on('error', broken);
        up.on('error', broken);
        up.on('open', () => { for (const [m, binary] of early.splice(0)) up.send(m, { binary }); });
        ws.on('message', (buf, binary) => {
            let m = null;
            try { m = unpack(ws.protocol, buf); } catch { /* unreadable: not passed on */ }
            if (!m || typeof m !== 'object') { refused.push('(unreadable)'); return; }
            if (m.op === 8) {
                // (A batch: the app sends none. Refused whole.)
                refused.push('RequestBatch');
                const rs = (m.d && Array.isArray(m.d.requests)) ? m.d.requests : [];
                reply({ op: 9, d: { requestId: m.d && m.d.requestId, results: rs.map((r) => ({ requestType: r && r.requestType, requestId: r && r.requestId, requestStatus: { result: false, code: 600, comment: 'Not through the check\'s tap' } })) } });
                return;
            }
            if (m.op === 6 && m.d) {
                asked[m.d.requestType] = (asked[m.d.requestType] || 0) + 1;
                if (!tapAllows(m.d)) {
                    refused.push(m.d.requestType);
                    reply({ op: 7, d: { requestType: m.d.requestType, requestId: m.d.requestId, requestStatus: { result: false, code: 600, comment: 'Not through the check\'s tap' } } });
                    return;
                }
                if (m.d.requestType === 'CallVendorRequest') {
                    wire.push(buf.length);
                    const row = { at: Date.now(), d: m.d.requestData || {} };
                    vendor.push(row);
                    pending.set(m.d.requestId, row);
                }
            }
            if (up.readyState === WebSocket.OPEN) up.send(buf, { binary }); else early.push([buf, binary]);
        });
        up.on('message', (buf, binary) => {
            let m = null;
            try { m = unpack(ws.protocol, buf); } catch { /* passed on as it is */ }
            if (m && m.op === 2) identified.add(ws);
            const row = m && m.op === 7 && m.d && pending.get(m.d.requestId);
            if (row) { pending.delete(m.d.requestId); row.answeredAt = Date.now(); row.ok = !!(m.d.requestStatus && m.d.requestStatus.result); }
            if (ws.readyState === WebSocket.OPEN) ws.send(buf, { binary });
        });
    });
    const touch = (what, p) => p.catch((e) => console.log(`NOTE OBS refused ${what}: ${e.message}`));
    return {
        vendor,
        wire,
        asked,
        refused,
        started,
        real: true,
        listening: () => new Promise((resolve) => (wss.address() ? resolve() : wss.once('listening', resolve))),
        port: () => wss.address().port,
        // (Connected = OBS let the app in: its Identified passed through the tap.)
        connected: () => identified.size > 0,
        // (Not waited on, as the stand-in's: the check waits for what the app does next. A refusal is said, not thrown.)
        show(on) {
            if (!started.length) touch('the show', call('SetSceneItemEnabled', { sceneName: 'Live', sceneItemId: avatar.sceneItemId, sceneItemEnabled: on }));
        },
        switchTo(name) {
            if (!started.length) touch('the switch', call('SetCurrentProgramScene', { sceneName: name }));
        },
        // OBS lost, as the app sees it: the tap drops the app and takes no one again. OBS itself is left running, as it was before the check.
        close: async () => {
            if (closed) return;
            closed = true;
            for (const ws of sockets) ws.terminate();
            await new Promise((resolve) => wss.close(() => resolve()));
            if (!started.length) {
                await touch('the put-back', call('SetSceneItemEnabled', { sceneName: 'Live', sceneItemId: avatar.sceneItemId, sceneItemEnabled: before.avatar }));
                await touch('the put-back', call('SetCurrentProgramScene', { sceneName: before.program }));
            }
            const still = await outputsOn().catch(() => []);
            if (still.length) console.log(`NOTE OBS is ${still.join(', ')} (not started by this check)`);
            await limit(control.disconnect(), 5000, 'the goodbye').catch(() => {});
        },
    };
}

/* ---- The run ---------------------------------------------------------------------------------------------------------------------- */

(async () => {
    if (!CAMERA || !fs.existsSync(CAMERA) || !/\.(y4m|mjpeg)$/i.test(CAMERA)) {
        check('a camera FILE is given (.y4m or .mjpeg: Chromium\'s fake device plays it)', false, { CAMERA });
        process.exit(1);
    }
    fs.mkdirSync(OUT, { recursive: true });
    const { _electron } = loadPlaywright();
    let obs;
    try {
        obs = process.env.VTUBER_OBS_URL ? await realObs(process.env.VTUBER_OBS_URL, process.env.VTUBER_OBS_PASSWORD) : standIn();
    } catch (e) {
        check(`${process.env.VTUBER_OBS_URL ? 'a real OBS' : 'the stand-in for OBS'} to check with (${String(e && e.message).split('\n')[0]})`, false);
        process.exit(1);
    }
    await obs.listening();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-check-data-'));
    // (Its settings hold a real OBS's password: gone however the check ends.)
    process.on('exit', () => fs.rmSync(userData, { recursive: true, force: true }));
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({
        obsConnections: [{ id: 'standin', url: `ws://127.0.0.1:${obs.port()}`, name: obs.real ? 'OBS' : 'Stand-in', reported: '', local: true, enabled: true }],
        autoConnectObs: true,
        ...(ARGS_CAMERA ? { vtuber: { cameraId: GONE_CAMERA } } : {}),
        ...(obs.real && process.env.VTUBER_OBS_PASSWORD ? { obsPasswords: { standin: { plaintext: process.env.VTUBER_OBS_PASSWORD } } } : {}),
    }));
    const settingsNow = () => JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const k of ['VTUBER_OBS_URL', 'VTUBER_OBS_PASSWORD']) delete env[k];
    Object.assign(env, {
        LBCBOT_DEV_APP_NAME: 'LBCBot VTuber check',
        LBCBOT_DEV_USER_DATA: userData,
        // (VTUBER_CAMERA_ARGS=1: the camera as a person's test run gives it, Chromium's own switches on the command line, with a saved camera
        // that isn't there: the page takes the fake one, and the saved choice is left as it was.)
        ...(ARGS_CAMERA ? {} : { LBCBOT_TEST_CAMERA: CAMERA }),
        LBCBOT_TEST_HIDDEN: '1',
        LBCBOT_TEST_FOLLOWING: OVERLAY,
    });
    let app;
    try {
        const switches = ARGS_CAMERA ? ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${CAMERA}`] : [];
        app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [APP, ...switches], env, cwd: ROOT, timeout: 30000 });
    } catch (e) {
        check(`the app started (${String(e && e.message).split('\n')[0]})`, false);
        await obs.close().catch(() => {});
        process.exit(1);
    }
    const errors = [];
    try {
        const page = await app.firstWindow({ timeout: 20000 });
        page.on('pageerror', (e) => errors.push(String(e.message || e)));
        // (Expected, and checked below: MediaPipe's wasm prints its CPU helper's start on stderr, and its usage report to Google is refused.)
        const refused = [];
        page.on('console', (m) => {
            if (m.type() !== 'error') return;
            const text = m.text();
            if (/^INFO: Created TensorFlow Lite XNNPACK delegate/.test(text)) return;
            if (/odml\.pa\.googleapis\.com/.test(text) && /Content Security Policy/.test(text)) { refused.push(text); return; }
            errors.push(text);
        });
        const network = [];
        page.on('request', (r) => { if (!/^(file|data|blob|devtools|chrome-extension):/.test(r.url())) network.push(r.url()); });
        const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
        check('no window on screen', visible.length > 0 && visible.every((v) => !v), visible);
        // The half-screen size: 946x920 at 110%.
        await app.evaluate(({ BrowserWindow }) => {
            const w = BrowserWindow.getAllWindows()[0];
            w.setContentSize(946, 920);
            w.webContents.setZoomFactor(1.1);
        });
        await page.waitForLoadState('domcontentloaded');
        const cams = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').map((d) => d.label));
        // (The fake device is the only camera Chromium lists with these switches; if it ever weren't, nothing is started.)
        check('the only camera is the recorded face', cams.length >= 1 && cams.every((l) => !l || /fake|\.y4m|file/i.test(l)), cams);
        if (!(cams.length >= 1 && cams.every((l) => !l || /fake|\.y4m|file/i.test(l)))) throw new Error('not the fake camera: stopped');

        const shotAt = {};
        const shot = async (name) => {
            // (The pointer off the controls, so no hover ring is in the picture; then two frames drawn, at most half a second: the page's last
            // change is in the picture, not the one before it.)
            await page.mouse.move(1, 1);
            await page.evaluate(() => Promise.race([
                new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 500))]));
            shotAt[name] = Date.now();
            // (capturePage: the window is never shown, so Chromium's own screenshot of it can wait for a paint that never comes.)
            const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
            fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(png, 'base64'));
        };
        const stats = () => page.evaluate(() => window.vtuberStats());
        // What the app costs over a stretch: each process's CPU (Electron's share of one core since the last reading, so a reading first
        // starts the stretch) and its memory (MB).
        const metrics = () => app.evaluate(({ app: a }) => a.getAppMetrics().map((m) => ({ type: m.type, cpu: m.cpu.percentCPUUsage, mb: m.memory.workingSetSize / 1024 })));
        const cost = {};
        const costOver = async (name, wait) => {
            await metrics();
            const t = Date.now();
            await wait();
            const m = await metrics();
            const by = {};
            for (const x of m) { const b = by[x.type] || (by[x.type] = { cpu: 0, mb: 0 }); b.cpu += x.cpu; b.mb += x.mb; }
            for (const b of Object.values(by)) { b.cpu = Math.round(b.cpu * 10) / 10; b.mb = Math.round(b.mb); }
            cost[name] = { seconds: Math.round((Date.now() - t) / 100) / 10, cpu: Math.round(m.reduce((a, x) => a + x.cpu, 0) * 10) / 10, mb: Math.round(m.reduce((a, x) => a + x.mb, 0)), by };
        };
        const obsText = () => page.textContent('#vt-obs-text');

        check(`the app connects to the ${obs.real ? 'real' : 'stand-in'} OBS`, !!(await until(() => obs.connected(), 10000)));
        await page.click('.nav__item[data-pane="vtuber"]');
        await until(async () => (await obsText()) === 'OBS is connected.', 5000);
        await shot('1-off');
        await costOver('not started', () => new Promise((r) => setTimeout(r, 3000)));

        // (The check keeps a hand on each camera the page opens, to unplug it later: the page's own code is left as it ships.)
        await page.evaluate(() => {
            const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async (c) => { const s = await open(c); window.__checkCamera = s; return s; };
        });

        // 0. A Stop while it's still starting (the camera open, the tracker loading) turns the camera off at once, not once the tracker is in.
        const early = await page.evaluate(() => new Promise((resolve) => {
            const go = document.getElementById('vt-go');
            const end = performance.now() + 15000;
            go.click();
            const look = () => {
                if (window.__checkCamera && window.vtuberStats().phase === 'starting') {
                    const cam = window.__checkCamera;
                    go.click();
                    const t = performance.now();
                    const off = () => cam.getVideoTracks().every((x) => x.readyState === 'ended');
                    const wait = () => (off() || performance.now() - t > 5000
                        ? resolve({ opened: true, off: off(), offMs: Math.round(performance.now() - t) }) : setTimeout(wait, 5));
                    wait();
                } else if (performance.now() > end) resolve({ opened: false }); else setTimeout(look, 2);
            };
            look();
        }));
        await until(async () => (await stats()).phase === 'off', 5000);
        await page.evaluate(() => { window.__checkCamera = null; });
        check('Stop while starting: the camera goes off at once', early.opened && early.off && early.offMs < 100, early);

        // 1. It tracks the camera's face; nothing goes to OBS while no following source is shown.
        const t0 = Date.now();
        await page.click('#vt-go');
        const on = await until(async () => (await stats()).faces >= 30, 30000);
        const s1 = await stats();
        check(`Start: it tracks the camera's face (${s1.faces} faces in ${s1.frames} frames, on the ${s1.delegate}, first face ${Date.now() - t0} ms after Start)`, !!on && s1.faces >= 30, s1);
        await until(async () => /Show the overlay/.test(await obsText()), 5000);
        const before = await stats();
        await costOver('tracking, nothing shown', () => until(async () => (await stats()).frames >= before.frames + 90, 8000));
        check('not shown in OBS: no frame sent', obs.vendor.length === 0 && (await stats()).sent === 0, { vendor: obs.vendor.length, line: await obsText() });
        await shot('2-tracking-not-shown');

        // 2. Shown: frames go, as emit_event, near 30 a second.
        obs.show(true);
        let flowing = false;
        await costOver('tracking and sending', async () => { flowing = await until(() => obs.vendor.length >= 90, 10000); });
        const sent = obs.vendor.slice();
        const first = sent[0] && sent[0].d;
        const wellFormed = !!first && first.vendorName === 'obs-browser' && first.requestType === 'emit_event' && first.requestData.event_name === 'lbcbot-avatar-track'
            && (first.requestData.event_data.v === 1 || first.requestData.event_data.v === 2);
        const span = sent.length > 1 ? (sent[sent.length - 1].at - sent[0].at) / 1000 : 0;
        const hz = span ? (sent.length - 1) / span : 0;
        check(`shown: frames reach OBS as obs-browser's emit_event "lbcbot-avatar-track" (${sent.length} in ${span.toFixed(1)} s, ${hz.toFixed(1)} a second)`,
            !!flowing && wellFormed && hz <= 31.5 && hz >= 20, first && first.requestData);
        const keys = first ? Object.keys(first.requestData.event_data) : [];
        check(`each frame is numbers only (${keys.length} keys)`, !!first && keys.every((k) => typeof first.requestData.event_data[k] === 'number'), keys);
        await until(async () => /^Sending to Avatar/.test(await obsText()), 3000);
        await shot('3-sending');

        // 2b. The arms and hands (VT-10). The switches sit in the camera's row: Arms on, Hands off at first, each drawn as the page's other
        // switch (the held smile's), the row on one line. Frames with an arm seen are version 2, with no hand while Hands is off.
        const sw = await page.evaluate(() => {
            const look = (el) => { const c = getComputedStyle(el); return [c.width, c.height, c.borderRadius, c.appearance, c.backgroundColor].join(' '); };
            const arms = document.getElementById('vt-arms'), hands = document.getElementById('vt-hands'), smile = document.getElementById('vt-smile');
            const bar = arms.closest('.vt-bar'), kids = [...bar.children].filter((k) => k.offsetParent && !k.hidden);
            const mids = kids.map((k) => { const r = k.getBoundingClientRect(); return r.top + r.height / 2; });
            const label = getComputedStyle(arms.closest('label'));
            return {
                arms: arms.checked, hands: hands.checked, handsShown: getComputedStyle(hands.closest('label')).visibility === 'visible',
                // (The smile's switch is off here too: the same look, off.)
                looks: [look(hands), smile.checked ? null : look(smile)], armsOn: look(arms),
                oneLine: Math.max(...mids) - Math.min(...mids) < 2 && bar.scrollWidth <= bar.clientWidth, font: label.fontSize,
                // (Each as wide as its word and switch: the room left goes to the camera's name.)
                widths: [arms, hands].map((el) => Math.round(el.closest('label').getBoundingClientRect().width)),
            };
        });
        const v2 = await until(() => obs.vendor.find((x) => x.d.requestData.event_data.v === 2), 20000, 100);
        const noHand = obs.vendor.every((x) => !(x.d.requestData.event_data.nl === 1 || x.d.requestData.event_data.nr === 1));
        const s3 = await stats();
        // The preview draws the face's outline and the arms (a picture with both seen).
        const drewArms = await until(async () => { const d = (await stats()).drawn; return d && d.face > 50 && d.pose > 0 && d; }, 5000, 30);
        check(`Arms and Hands switches in the camera's row, drawn as the page's own: Arms on, Hands off at first; frames with an arm are version 2 (${
            obs.vendor.filter((x) => x.d.requestData.event_data.v === 2).length} of ${obs.vendor.length}), none with a hand; the preview outlines the face and draws the arms`,
        sw.arms && !sw.hands && sw.handsShown && sw.looks[0] === sw.looks[1] && sw.oneLine && sw.widths.every((x) => x < 100) && !!v2 && noHand && s3.reads.arms && !s3.reads.hands
            && !!drewArms, { sw, reads: s3.reads, drawn: drewArms, v2: v2 && v2.d.requestData.event_data });
        // Each reading measured over 300 frames once its tracker is in: each model's time a frame, camera to sent, each process's CPU.
        const reads = {};
        const measure = async (name, isIn) => {
            const ready = await until(async () => { const l = (await stats()).landmarker; return l && isIn(l); }, 20000, 100);
            await costOver(name, () => until(async () => { const l = (await stats()).landmarker; return l && isIn(l) && l.frames >= 300; }, 25000, 200));
            const s = await stats();
            reads[name] = { models: s.landmarker, frameToSentMs: s.frameToSentMs, delegate: s.delegate, cost: cost[name] };
            return !!ready && s.landmarker.frames >= 300;
        };
        const armsIn = await measure('face + arms', (l) => !!l.pose && !l.hands);
        // Hands switched on while it runs: a tracker with them takes over; frames then carry a hand when one is seen (its fingers' curls).
        const nHands = obs.vendor.length;
        await page.click('#vt-hands');
        const handsIn = await measure('face + arms + hands', (l) => !!l.pose && !!l.hands);
        const withHand = obs.vendor.slice(nHands).filter((x) => x.d.requestData.event_data.nl === 1 || x.d.requestData.event_data.nr === 1);
        // (A picture with both arms and a hand, the hand's 21 lines drawn on it.)
        const drewHand = await until(async () => {
            const s = await stats();
            return s.seen && (s.seen.hands.l >= 0 || s.seen.hands.r >= 0) && s.seen.arms.l && s.seen.arms.r && s.drawn && s.drawn.hands >= 20 && s.drawn.face > 50 && s.drawn;
        }, 20000, 30);
        if (drewHand) await shot('3b-hands');
        const savedHands = settingsNow().vtuber;
        // (A hand seen with its fingers curled: some seen hand's cl* or cr* above 0. Before VT-16 the first frame with a hand had to carry cl1,
        // the left hand's, and a frame with only the right side seen has none (packTrack leaves an unseen side out): it failed whenever the
        // right hand was seen first.)
        const curled = withHand.filter((x) => { const e = x.d.requestData.event_data; return [0, 1, 2, 3, 4].some((k) => (e.nl === 1 && e[`cl${k}`] > 0) || (e.nr === 1 && e[`cr${k}`] > 0)); });
        check(`Hands switched on while it runs: saved, and frames carry a hand with its fingers (${withHand.length} of ${obs.vendor.length - nHands}, ${
            curled.length} with a finger curled); the preview draws the hand`,
            handsIn && armsIn && withHand.length > 10 && curled.length > 10 && savedHands.hands === true
            && !!drewHand, { saved: { arms: savedHands.arms, hands: savedHands.hands }, drawn: drewHand, handsIn, armsIn });
        // Arms off: Hands goes with them (kept where it is, so nothing moves), only the face is read and every frame is version 1 again.
        await page.click('#vt-arms');
        const faceIn = await measure('face only', (l) => !l.pose && !l.hands);
        const tail = obs.vendor.slice(-60);
        const away = await page.evaluate(() => ({ hands: getComputedStyle(document.getElementById('vt-hands-switch')).visibility, disabled: document.getElementById('vt-hands').disabled }));
        const drewFace = await until(async () => { const d = (await stats()).drawn; return d && d.face > 50 && d; }, 5000, 30);
        await shot('3c-face-only');
        check(`Arms off: only the face read, every frame version 1 again (the last ${tail.length}); Hands hidden in its place; the preview the face's outline alone`,
            faceIn && tail.length > 30 && tail.every((x) => x.d.requestData.event_data.v === 1) && away.hands === 'hidden' && away.disabled && settingsNow().vtuber.arms === false
            && !!drewFace && drewFace.pose === 0 && drewFace.hands === 0, { ...away, drawn: drewFace });
        // Back as at first (Arms on, Hands off), as the rest of the run expects.
        await page.click('#vt-arms');
        await until(async () => page.evaluate(() => !document.getElementById('vt-hands').disabled), 3000);
        await page.click('#vt-hands');

        // 3. Calibrate: saved, used. Pressed right after the switch (VT-16): the tracker that reads the arms is still loading, or has read no
        // face yet, so it's taken on that tracker's first face (pressed so before VT-16, it was dropped, or saved without the arms' rest: 2 of
        // 6 runs on 2026-12-06).
        // (VT-25e: a press counts 3 s down over the preview, "Look at the screen", then reads the face alone; nothing around it moves.)
        const box = () => page.evaluate(() => ['vt-calibrate', 'vt-view', 'vt-state'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(','); }).join(' '));
        const boxBefore = await box();
        const pressAt = Date.now();
        await page.click('#vt-calibrate');
        const counting = await page.evaluate(() => ({ shown: !document.getElementById('vt-countdown').hidden, n: document.getElementById('vt-countdown-n').textContent,
            say: document.querySelector('#vt-countdown .vt-countdown__say').textContent, pressed: document.getElementById('vt-calibrate').getAttribute('aria-pressed') }));
        const boxCounting = await box();
        await shot('4a-calibrate-counting');
        check('Calibrate counts down in place over the preview ("Look at the screen"), pressed while it counts; nothing around it moves',
            counting.shown && /^[123]$/.test(counting.n) && counting.say === 'Look at the screen' && counting.pressed === 'true' && boxCounting === boxBefore, { ...counting, boxBefore, boxCounting });
        const tookAt = await until(async () => (await page.evaluate(() => document.getElementById('vt-calibrate').classList.contains('is-ok'))) && Date.now(), 20000, 20);
        await shot('4-calibrated');
        const cal = await until(() => { const s = settingsNow(); return s.vtuber && s.vtuber.calibration; }, 3000);
        const calTracker = await stats().then((s) => s.landmarker);
        check(`Calibrate right after Arms and Hands are switched: one press, taken by the new tracker (${tookAt ? tookAt - pressAt : '-'
        } ms after the press), saved on this computer (v1, the head's rest and its eyes; no arm rest: they rest hanging, VT-25e)`,
        !!tookAt && !!cal && cal.v === 1 && Array.isArray(cal.rot) && cal.rot.length === 9 && !('arms' in cal) && !!calTracker && !!calTracker.pose && !calTracker.hands,
        cal && { v: cal.v, t: cal.t, arms: cal.arms, took: !!tookAt });
        // A Calibrate with Arms off: the head's rest is taken again.
        await page.click('#vt-arms');
        await until(async () => { const l = (await stats()).landmarker; return l && !l.pose && l.frames >= 5; }, 20000, 100);
        // (Pressed again while it counts: called off.)
        await page.click('#vt-calibrate');
        await page.click('#vt-calibrate');
        const calledOff = await page.evaluate(() => document.getElementById('vt-countdown').hidden && document.getElementById('vt-calibrate').getAttribute('aria-pressed') === 'false');
        await page.click('#vt-calibrate');
        const headOf = (c) => JSON.stringify([c.rot, c.t]);
        const cal2 = await until(() => { const c = settingsNow().vtuber.calibration; return c && headOf(c) !== headOf(cal) && c; }, 7000);
        check('…pressed again while it counts, called off; and one with Arms off takes the head\'s rest again',
            calledOff && !!cal2 && !('arms' in cal2), cal2 && { calledOff, arms: cal2.arms || null });
        // An arm rest sent with a Calibrate (as v1.3.18 saved one, perhaps raised: a hand on the mouse) isn't kept: the arms rest hanging.
        const raised = { u: [-0.383, -0.17, 0.908], f: [0.345, 0.824, 0.45] };
        const back = await page.evaluate((c) => window.lbcbot.vtuber.update({ calibration: c }), { ...cal2, arms: { v: 1, l: null, r: raised } });
        await page.click('#vt-arms');
        await until(async () => { const l = (await stats()).landmarker; return l && l.pose && !l.hands; }, 20000, 100);
        const savedNow = settingsNow().vtuber.calibration || {};
        check('an arm rest sent with a Calibrate (a raised one, as v1.3.18 could save) is dropped, the head\'s kept',
            !!back && !!back.calibration && !('arms' in back.calibration) && !('arms' in savedNow) && headOf(savedNow) === headOf(cal2), { arms: savedNow.arms || null });

        // 4. A mood's button, then its shortcut.
        const moodIn = async (key, ms = 3000) => until(() => {
            const last = obs.vendor[obs.vendor.length - 1];
            return last && last.d.requestData.event_data[key] >= 0.99;
        }, ms);
        await page.click('.vt-mood[data-mood="happy"] .vt-mood__btn');
        const happy = await moodIn('ha');
        const pressed = await page.getAttribute('.vt-mood[data-mood="happy"] .vt-mood__btn', 'aria-pressed');
        check('a mood\'s button puts it on (happy, eased in within 3 s)', !!happy && pressed === 'true', { pressed });
        await shot('5-mood-happy');
        const held = await app.evaluate(() => global.__vtuberTestKeys.held());
        const pressedKey = await app.evaluate(() => global.__vtuberTestKeys.press('Control+Shift+2'));
        // (The two cross over 200 ms at the same pace, so the frame angry first reads 0.99 can still carry happy's last 0.01 (VT-15, one run
        // in three): the switch is done when both are.)
        const angry = await until(() => { const l = obs.vendor[obs.vendor.length - 1].d.requestData.event_data; return l.an >= 0.99 && l.ha === 0; }, 3000);
        const last = obs.vendor[obs.vendor.length - 1].d.requestData.event_data;
        check(`its shortcut switches to another (Control+Shift+2: angry, happy off; ${held.length} shortcuts held while it runs)`, pressedKey && !!angry && last.ha === 0 && held.length === 6, { ha: last.ha, an: last.an });
        await app.evaluate(() => global.__vtuberTestKeys.press('Control+Shift+2'));
        const off = await until(() => { const l = obs.vendor[obs.vendor.length - 1].d.requestData.event_data; return l.an === 0; }, 3000);
        check('pressed again, it goes off', !!off);
        // (A still for the progress page: the head turned well aside, as the web check's avatar will draw it from the same frame.)
        if (await until(() => { const l = obs.vendor[obs.vendor.length - 1].d.requestData.event_data; return Math.abs(l.hy) >= 22; }, 20000, 20)) await shot('5b-turned');

        // 5. Hidden, then shown in a scene that isn't on: nothing more.
        obs.show(false);
        await until(async () => /Show the overlay/.test(await obsText()), 3000);
        const n1 = obs.vendor.length, f1 = (await stats()).frames;
        await until(async () => (await stats()).frames >= f1 + 45, 5000);
        const after1 = obs.vendor.length;
        obs.show(true);
        await until(async () => obs.vendor.length > after1 + 5, 5000);
        obs.switchTo('Be right back');
        await until(async () => /Show the overlay/.test(await obsText()), 3000);
        const n2 = obs.vendor.length, f2 = (await stats()).frames;
        await until(async () => (await stats()).frames >= f2 + 45, 5000);
        check(`hidden, or another scene on: no more frames (${after1 - n1} after the hide's answer, ${obs.vendor.length - n2} after the switch)`,
            after1 - n1 <= 3 && obs.vendor.length - n2 <= 3);
        obs.switchTo('Live');
        await until(async () => /^Sending to/.test(await obsText()), 3000);

        // 6. The face lost (the reel's last two seconds are no one), said on the picture.
        const lost = await until(async () => (await page.textContent('#vt-state')) === 'No face', 40000, 100);
        check('the face lost: the page says so', !!lost);
        if (lost) await shot('6-face-lost');
        await until(async () => (await page.textContent('#vt-state')) === 'Tracking', 10000, 100);

        // 6b. Save the last 2 minutes (VT-25c): its button, then its shortcut, each a new file in the app's own folder; the preview says
        // where. The frames it holds as sent are the frames this OBS got, every one, in order.
        let recordOut = null;
        const counterOn = await page.textContent('#vt-count');
        await page.click('#vt-save');
        const byButton = await until(async () => { const s = (await stats()).saved; return s && s.ok ? s : null; }, 15000, 100);
        const recDir = path.join(userData, 'vtuber-records');
        if (byButton) await shot('6b-saved');
        const savedText = await page.textContent('#vt-saved');
        check(`"Save the last 2 minutes": written to the app's own folder, the preview says where (${byButton && byButton.name}; frame counter at ${counterOn})`,
            !!byButton && path.dirname(byButton.file) === recDir && fs.existsSync(byButton.file) && savedText.includes(byButton.name) && /^\d+$/.test(counterOn || ''), byButton);
        if (byButton) {
            await new Promise((r) => setTimeout(r, 300)); // (the last frames' answers)
            const rec = JSON.parse(require('zlib').gunzipSync(fs.readFileSync(byButton.file)).toString('utf8'));
            fs.copyFileSync(byButton.file, path.join(OUT, 'record.json.gz'));
            const sent = rec.frames.filter((f) => f.result === 'sent').map((f) => JSON.stringify(f.frame));
            const got = obs.vendor.map((x) => JSON.stringify(x.d.requestData.event_data));
            const from = got.indexOf(sent[0]);
            const same = from >= 0 && sent.every((f, i) => got[from + i] === f);
            const gaps = rec.frames.slice(1).filter((f, i) => f.n !== rec.frames[i].n + 1).length;
            check(`the record holds each frame as OBS got it (${sent.length} sent of ${rec.frames.length} read, ${rec.span.seconds} s; app ${rec.app.version}, ${rec.delegate}), with its reading (${rec.frames.filter((f) => f.pose).length} with a pose)`,
                rec.kind === 'lbcbot-vtuber-record' && sent.length > 30 && same && gaps === 0 && rec.frames.some((f) => f.pose && f.gate), { from, same, gaps, results: rec.results });
            await app.evaluate(() => global.__vtuberTestKeys.press('Control+Shift+9'));
            const byKey = await until(async () => { const s = (await stats()).saved; return s && s.ok && s.file !== byButton.file ? s : null; }, 15000, 100);
            check('its shortcut saves too (Control+Shift+9), into a new file', !!byKey && fs.readdirSync(recDir).filter((f) => f.endsWith('.json.gz')).length === 2, byKey);
            const st = await stats();
            recordOut = { file: path.basename(byButton.file), frames: rec.frames.length, seconds: rec.span.seconds, results: rec.results, bytes: fs.statSync(byButton.file).size, recordMs: st.recordMs };
        }

        // The time, camera to OBS: the page's in hand to sent, main's send to answer. (Before OBS goes: main lets its times go with it.)
        const s2 = await stats();
        const main = await page.evaluate(() => window.lbcbot.vtuber.get().then((g) => g.timing));

        // 7. OBS gone: said, and nothing breaks.
        const received = obs.vendor.map((x) => ({ at: x.at, ...(x.answeredAt ? { answeredAt: x.answeredAt } : {}), frame: x.d.requestData.event_data }));
        await obs.close();
        const gone = await until(async () => (await obsText()) === "OBS isn't connected.", 10000);
        check('OBS lost: the page says so, and keeps tracking', !!gone && (await stats()).phase === 'on');
        await shot('7-obs-lost');

        check('…and still says so', (await obsText()) === "OBS isn't connected.");

        // The states seen less often, for the design pass: a shortcut being changed; no overlay following and a shortcut another app
        // holds (the status as main would send it); the system's camera switch off (main's answer to Start, as on a Mac that said no).
        await page.click('.vt-mood[data-mood="relaxed"] .vt-key');
        const letGo = await until(async () => (await app.evaluate(() => global.__vtuberTestKeys.held())).length === 0, 3000);
        await shot('8-shortcut-listening');
        await page.keyboard.press('Escape');
        const heldBack = await until(async () => (await app.evaluate(() => global.__vtuberTestKeys.held())).length === 6, 3000);
        check('changing a shortcut: the held ones let go meanwhile (the keys come to the page), and are held again after', !!letGo && !!heldBack);
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('vtuber-status', {
            tracking: true, obs: 'on', following: 0, shown: [], mood: null, hotkeys: { happy: 'ok', angry: 'ok', sad: 'taken', relaxed: 'ok', surprised: 'ok' } }));
        await until(async () => /Follow my face/.test(await obsText()), 2000);
        await shot('9-no-overlay-follows');

        fs.writeFileSync(path.join(OUT, 'received.json'), JSON.stringify({ v: 1, source: 'vtuber-check', camera: path.basename(CAMERA), shots: shotAt, frames: received }));
        const bytes = obs.wire.length ? obs.wire.reduce((a, b) => a + b, 0) / obs.wire.length : 0;
        // A frame's JSON by version: the face alone, and with an arm or hand (what obs-browser hands the page).
        const jsonBytes = (v) => { const l = received.filter((x) => x.frame.v === v).map((x) => JSON.stringify(x.frame).length).sort((a, b) => a - b); return l.length ? { n: l.length, median: l[l.length >> 1], max: l[l.length - 1] } : null; };
        const byVersion = { v1: jsonBytes(1), v2: jsonBytes(2) };
        check(`received.json holds the frames OBS got, those with arms (version 2: ${byVersion.v2 ? byVersion.v2.n : 0}) among them`, !!byVersion.v2 && byVersion.v2.n > 30, byVersion);

        // 8. Stop: the camera and the tracker let go.
        await page.click('#vt-go');
        const stopped = await until(async () => (await stats()).phase === 'off', 3000);
        // (Stopped, the page still open: a measured stretch of three seconds, not a wait for anything.)
        await costOver('stopped, page open', () => new Promise((r) => setTimeout(r, 3000)));
        const heldAfter = await app.evaluate(() => global.__vtuberTestKeys.held());
        check('Stop: the camera let go, its shortcuts too', !!stopped && heldAfter.length === 0, heldAfter);

        // The camera unplugged while it runs: the page stops and says so, its shortcuts let go (not "Tracking" over a frozen picture).
        await page.click('#vt-go');
        const again = await until(async () => (await stats()).faces >= 5, 30000);
        // (…while a shortcut is being changed: the recording ends with it, so the next key pressed anywhere isn't taken as the shortcut.)
        const keyBefore = await page.textContent('.vt-mood[data-mood="relaxed"] .vt-key');
        await page.click('.vt-mood[data-mood="relaxed"] .vt-key');
        await page.evaluate(() => window.__checkCamera.getVideoTracks().forEach((t) => t.stop()));
        const unplugged = await until(async () => (await stats()).phase === 'off' && /camera stopped/.test(await page.textContent('#vt-why')), 3000);
        const heldUnplugged = await app.evaluate(() => global.__vtuberTestKeys.held());
        check('the camera unplugged: the page stops and says so, its shortcuts let go', !!again && !!unplugged && heldUnplugged.length === 0,
            { phase: (await stats()).phase, why: await page.textContent('#vt-why'), held: heldUnplugged });
        if (unplugged) await shot('11-camera-stopped');
        const recording = await page.evaluate(() => !!document.querySelector('.is-listening'));
        await page.keyboard.press('Control+Shift+K');
        const keyAfter = await page.textContent('.vt-mood[data-mood="relaxed"] .vt-key');
        check('…a shortcut being changed then stops being changed (a key pressed after is not taken)', !recording && keyAfter === keyBefore,
            { recording, keyBefore, keyAfter });
        await app.evaluate(({ ipcMain }) => {
            ipcMain.removeHandler('vtuber-start');
            ipcMain.handle('vtuber-start', () => ({ ok: false, blocked: 'mac' }));
        });
        await page.click('#vt-go');
        const blocked = await until(async () => /allowed to use the camera/.test(await page.textContent('#vt-why'))
            && page.isVisible('#vt-camera-settings'), 3000);
        check('the camera switched off in the system: said, with the way to its setting', !!blocked);
        await shot('10-camera-blocked');
        check('the page threw nothing', errors.length === 0, errors.slice(0, 3));
        check(`nothing left the computer: no request but the app's own files (MediaPipe's usage report to Google refused by the page's rules ${refused.length ? 'when it tried' : '(not tried in this run)'})`,
            network.length === 0, network.slice(0, 3));
        let obsAnswer;
        if (obs.real) {
            // (A real OBS: each frame's time from the app's send, as the tap passed it on, to OBS's answer; every one answered yes.)
            const ms = obs.vendor.filter((x) => x.answeredAt).map((x) => x.answeredAt - x.at).sort((a, b) => a - b);
            obsAnswer = ms.length ? { frames: ms.length, median: ms[ms.length >> 1], p95: ms[Math.floor(ms.length * 0.95)], max: ms[ms.length - 1] } : null;
            // (Those still on their way when the tap dropped the app, at OBS lost, have no answer: a few at most.)
            const unanswered = obs.vendor.filter((x) => !x.answeredAt).length;
            check(`real OBS: every frame answered yes (${obs.vendor.filter((x) => x.ok).length} of ${obs.vendor.length}, ${unanswered} on the way when OBS went)`,
                obs.vendor.length > 0 && unanswered <= 3 && obs.vendor.every((x) => x.ok || !x.answeredAt));
            check('real OBS: the app asked only to read and to emit (nothing refused at the tap)', obs.refused.length === 0, obs.refused.slice(0, 5));
            check('real OBS: no output started during the run', obs.started.length === 0, obs.started);
        }
        if (ARGS_CAMERA) {
            const kept = (settingsNow().vtuber || {}).cameraId;
            check(`the camera given on the command line: the page took it over the saved one that isn't there, and the saved choice is kept (${kept})`, kept === GONE_CAMERA);
        }
        const out = {
            record: recordOut, ok: failed === 0, results, latency: { frameToSentMs: s2.frameToSentMs, landmarker: s2.landmarker, sendToObsAnswerMs: main },
            bytesPerFrame: Math.round(bytes), jsonBytes: byVersion, framesReceived: received.length, delegate: s2.delegate, cost, reads, asked: obs.asked,
        };
        if (obs.real) out.latency.tapToObsAnswerMs = obsAnswer || null;
        fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(out, null, 2));
        console.log(JSON.stringify({ latency: out.latency, bytesPerFrame: out.bytesPerFrame, jsonBytes: byVersion, delegate: out.delegate, asked: out.asked }));
        console.log(`READS ${JSON.stringify(reads)}`);
        console.log(`COST ${JSON.stringify(cost)}`);
    } catch (e) {
        check(`the check ran (${String(e && e.message).split('\n')[0]})`, false);
    } finally {
        const log = await app.windows()[0].textContent('#log').catch(() => '');
        fs.writeFileSync(path.join(OUT, 'app-log.txt'), log || '');
        // (The app first: its store rewrites settings.json while it runs. Then the password's file, then OBS.)
        await app.close().catch(() => {});
        fs.rmSync(userData, { recursive: true, force: true });
        await obs.close().catch(() => {});
    }
    console.log(`${failed ? 'FAILED' : 'ALL PASS'} (${results.length} checks) -> ${OUT}`);
    process.exit(failed ? 1 : 0);
})();
