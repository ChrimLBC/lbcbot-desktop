#!/usr/bin/env node
'use strict';

/**
 * Who may turn on a camera in the dashboard partition (capturePolicy.js), asked of the real app: from source, no window on screen, a
 * video FILE as the camera (Chromium's fake device: no check turns a camera on), and every page served by the check itself (the
 * partition's https answered in the app, so nothing is fetched from lbcbot.com or Twitch).
 *
 *   node tools/capture-check.js <camera.y4m>
 *     PLAYWRIGHT_CORE  where playwright-core is (it drives Electron; not a dependency of the app)
 *
 * Each page calls getUserMedia({video}) and says what it got. Only the Stream Together call (a <webview> on www.twitch.tv) gets the camera;
 * the dashboard, the Twitch window, the presence-only client and a frame of another origin inside the call are refused.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const CAMERA = process.argv[2];
const ROOT = path.join(__dirname, '..');
const APP = process.env.CAPTURE_APP || ROOT; // (another checkout of the app, to see the check fail on code before the fix)

const loadPlaywright = () => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
};

let failed = 0;
const check = (name, ok, extra) => {
    if (!ok) failed += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ` ${JSON.stringify(extra)}` : ''}`);
};

(async () => {
    if (!CAMERA || !fs.existsSync(CAMERA)) { check('a camera FILE is given', false, { CAMERA }); process.exit(1); }
    const { _electron } = loadPlaywright();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-check-data-'));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, { LBCBOT_DEV_APP_NAME: 'LBCBot capture check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_CAMERA: CAMERA, LBCBOT_TEST_HIDDEN: '1' });
    const app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [APP], env, cwd: ROOT, timeout: 30000 });
    try {
        await app.firstWindow({ timeout: 20000 });
        const got = await app.evaluate(async ({ BrowserWindow, session }) => {
            const s = session.fromPartition('persist:lbcbot-dashboard');
            // (The pages: each asks for the camera once loaded and keeps the answer in its title.)
            const ask = `<script>navigator.mediaDevices.getUserMedia({ video: true }).then((m) => { m.getTracks().forEach((t) => t.stop());
                document.title = 'granted'; }, (e) => { document.title = 'refused:' + e.name; });</script>`;
            const pages = {
                'lbcbot.com': `<title>-</title>${ask}<webview id="call" src="https://www.twitch.tv/popout/x/guest-star" partition="persist:lbcbot-dashboard"></webview>
                    <webview id="presence" src="https://www.twitch.tv/settings/notifications?lbcbot=presence" partition="persist:lbcbot-dashboard"></webview>`,
                'www.twitch.tv': `<title>-</title>${ask}<iframe allow="camera" src="https://evil.example/frame"></iframe>`,
                'evil.example': `<title>-</title>${ask}`,
            };
            s.protocol.handle('https', (req) => new Response(pages[new URL(req.url).host] || 'none', { headers: { 'content-type': 'text/html' } }));
            const titleOf = (wc) => new Promise((resolve) => {
                const end = Date.now() + 15000;
                const look = () => {
                    const t = wc.isDestroyed() ? 'gone' : wc.getTitle();
                    if (/^(granted|refused)/.test(t) || Date.now() > end) resolve(t); else setTimeout(look, 50);
                };
                look();
            });
            const host = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:lbcbot-dashboard', webviewTag: true } });
            const guests = [];
            host.webContents.on('did-attach-webview', (_e, g) => guests.push(g));
            await host.loadURL('https://lbcbot.com/dashboards/1');
            const twitchWindow = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:lbcbot-dashboard' } });
            await twitchWindow.loadURL('https://www.twitch.tv/somebody');
            const out = { dashboard: await titleOf(host.webContents), twitchWindow: await titleOf(twitchWindow.webContents) };
            const end = Date.now() + 10000;
            while (guests.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
            for (const g of guests) {
                const key = /presence/.test(g.getURL()) ? 'presence' : 'call';
                out[key] = await titleOf(g);
                if (key === 'call') {
                    // (The frame of another origin inside the call: its answer is in its own document.)
                    const end2 = Date.now() + 10000;
                    let frame = '';
                    while (!/^(granted|refused)/.test(frame) && Date.now() < end2) {
                        const f = g.mainFrame.frames.find((x) => x.url.startsWith('https://evil.example'));
                        frame = f ? await f.executeJavaScript('document.title').catch(() => '') : '';
                        if (!/^(granted|refused)/.test(frame)) await new Promise((r) => setTimeout(r, 50));
                    }
                    out.frameInCall = frame || 'none';
                }
            }
            host.destroy();
            twitchWindow.destroy();
            return out;
        });
        check('the dashboard page (lbcbot.com) is refused the camera', /^refused/.test(got.dashboard), got.dashboard);
        check('the Twitch window is refused the camera', /^refused/.test(got.twitchWindow), got.twitchWindow);
        check('the presence-only call client is refused the camera', /^refused/.test(got.presence), got.presence);
        check('a frame of another origin inside the call is refused', /^refused/.test(got.frameInCall), got.frameInCall);
        check('the visible Stream Together call still gets the camera', got.call === 'granted', got.call);
    } finally {
        await app.close().catch(() => {});
        fs.rmSync(userData, { recursive: true, force: true });
    }
    console.log(failed ? `${failed} FAILED` : 'all passed');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
