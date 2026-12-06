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
 * Each page calls getUserMedia({video}) twice and says what it got. Only the Stream Together call (a <webview> on
 * www.twitch.tv/popout/<login>/guest-star) goes on to ask the person, once, and is granted when they say yes (the check answers through
 * test mode's `__lbcbotTestCallAnswer`: yes for the card's call, no for one a script on the dashboard made). The dashboard, the Twitch
 * window, the presence-only client (also once it drops its marker), another Twitch page in a webview, a frame of another origin inside the
 * call and a webview asking for a partition of its own are refused without asking; a webview starting off Twitch never attaches. The host
 * page gets the app's own webview wiring (test mode's `__lbcbotGuardWebviews`).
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
            const asks = [];
            global.__lbcbotTestCallAnswer = (url) => { asks.push(new URL(url).pathname); return /^\/popout\/real\//.test(new URL(url).pathname); };
            // (Every page asks for the camera twice once loaded and keeps the answer in its title, after the tag in its address's hash. A
            // presence-marked call drops its marker first, as a page can.)
            const ask = `<script>(async () => {
                const tag = location.hash.slice(1) || location.host;
                if (/lbcbot=presence/.test(location.search) && /guest-star/.test(location.pathname)) history.replaceState(null, '', location.pathname + location.hash);
                const once = () => navigator.mediaDevices.getUserMedia({ video: true })
                    .then((m) => { m.getTracks().forEach((t) => t.stop()); return 'granted'; }, (e) => 'refused:' + e.name);
                const a = await once();
                const b = await once();
                document.title = tag + '|' + (a === b ? a : a + '/' + b);
            })();</script>`;
            const view = (src, partition = 'persist:lbcbot-dashboard') => `<webview src="${src}" partition="${partition}"></webview>`;
            const page = (url) => {
                const u = new URL(url);
                if (u.host === 'lbcbot.com') {
                    return `<title>-</title>${ask}${[
                        view('https://www.twitch.tv/popout/real/guest-star#call'),
                        view('https://www.twitch.tv/settings/notifications?lbcbot=presence#presence'),
                        view('https://www.twitch.tv/popout/real/guest-star?lbcbot=presence#replaced'),
                        view('https://www.twitch.tv/popout/xss/guest-star#xss'),
                        view('https://www.twitch.tv/somebody#twitchPage'),
                        view('https://www.twitch.tv/elsewhere#otherPartition', 'persist:capture-check-other'),
                        view('https://evil.example/page#offsite'),
                    ].join('')}`;
                }
                const frame = u.host === 'www.twitch.tv' && u.pathname === '/popout/real/guest-star' && !u.search
                    ? '<iframe allow="camera" src="https://evil.example/frame#frameInCall"></iframe>' : '';
                return `<title>-</title>${ask}${frame}`;
            };
            for (const p of [s, session.fromPartition('persist:capture-check-other')]) {
                p.protocol.handle('https', (req) => new Response(page(req.url), { headers: { 'content-type': 'text/html' } }));
            }
            const answered = (t) => /\|(granted|refused)/.test(t);
            const titleOf = (wc) => new Promise((resolve) => {
                const end = Date.now() + 15000;
                const look = () => {
                    const t = wc.isDestroyed() ? 'gone' : wc.getTitle();
                    if (answered(t) || Date.now() > end) resolve(t); else setTimeout(look, 50);
                };
                look();
            });
            const host = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:lbcbot-dashboard', webviewTag: true } });
            const guests = [];
            if (typeof global.__lbcbotGuardWebviews === 'function') global.__lbcbotGuardWebviews(host.webContents);
            host.webContents.on('did-attach-webview', (_e, g) => guests.push(g));
            await host.loadURL('https://lbcbot.com/dashboards/1#dashboard');
            const twitchWindow = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:lbcbot-dashboard' } });
            await twitchWindow.loadURL('https://www.twitch.tv/somebody#twitchWindow');
            const out = { dashboard: await titleOf(host.webContents), twitchWindow: await titleOf(twitchWindow.webContents), sessions: {} };
            const end = Date.now() + 10000;
            while (guests.length < 7 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
            out.attached = guests.length;
            for (const g of guests) {
                const t = await titleOf(g);
                const tag = t.split('|')[0];
                out[tag] = t;
                out.sessions[tag] = g.session === s ? 'dashboard' : 'other';
                if (tag === 'call') {
                    // (The frame of another origin inside the call: its answer is in its own document.)
                    const end2 = Date.now() + 10000;
                    let frame = '';
                    while (!answered(frame) && Date.now() < end2) {
                        const f = g.mainFrame.frames.find((x) => x.url.startsWith('https://evil.example'));
                        frame = f ? await f.executeJavaScript('document.title').catch(() => '') : '';
                        if (!answered(frame)) await new Promise((r) => setTimeout(r, 50));
                    }
                    out.frameInCall = frame || 'none';
                }
            }
            out.asks = asks.sort();
            host.destroy();
            twitchWindow.destroy();
            return out;
        });
        const refused = (k) => /\|refused/.test(String(got[k] || ''));
        console.log(JSON.stringify(got));
        check('the dashboard page (lbcbot.com) is refused the camera', refused('dashboard'), got.dashboard);
        check('the Twitch window is refused the camera', refused('twitchWindow'), got.twitchWindow);
        check('the presence-only call client is refused the camera', refused('presence'), got.presence);
        check('a presence call that drops its marker is still refused', refused('replaced'), got.replaced);
        check('a frame of another origin inside the call is refused', refused('frameInCall'), got.frameInCall);
        check('another Twitch page in a webview is refused', refused('twitchPage'), got.twitchPage);
        check('a webview asking for a partition of its own is put in the dashboard\'s and refused',
            refused('otherPartition') && got.sessions.otherPartition === 'dashboard', [got.otherPartition, got.sessions.otherPartition]);
        check('a webview starting off Twitch never attaches', got.offsite === undefined && got.attached === 6, [got.offsite, got.attached]);
        check('a call a script made is asked about, and refused when the person says no', refused('xss'), got.xss);
        check('the Stream Together call is asked about and gets the camera when the person says yes', /\|granted$/.test(got.call || ''), got.call);
        check('the person is asked once per call, and about nothing else', JSON.stringify(got.asks) === JSON.stringify(['/popout/real/guest-star', '/popout/xss/guest-star']), got.asks);
    } finally {
        await app.close().catch(() => {});
        fs.rmSync(userData, { recursive: true, force: true });
    }
    console.log(failed ? `${failed} FAILED` : 'all passed');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
