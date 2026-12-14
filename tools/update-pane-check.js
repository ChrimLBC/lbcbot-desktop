#!/usr/bin/env node
'use strict';

/**
 * The updates pane (Settings → Version) on each system (DP-1): the app from source with no window on screen, as a person sees it.
 *
 *   node tools/update-pane-check.js <out dir> [--before]
 *     PLAYWRIGHT_CORE  where playwright-core is (it drives Electron; not a dependency of the app)
 *     UPDATE_APP       another checkout of the app (the Before shots: code from before DP-1)
 *
 * The Mac's notice, for real: the app reads a local latest-mac.yml (test mode's LBCBOT_TEST_MAC_FEED, honoured only from source) that
 * names a newer version, the same one, an older one, or no server at all, and the pane must say "Version x is out" with a Download
 * button only for the newer one. Download answers with this Mac's dmg and opens nothing (test mode). Then the other systems' states, as
 * main sends them (Windows: up to date, ready at the next launch; Linux: the same pane; the Mac and Linux before DP-1: the old
 * "needs a code-signed build" line). Each state's Version card is saved to <out>/<name>.png at 946x920 and 110%, the half-screen size.
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = process.env.UPDATE_APP || ROOT;
const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'update-pane-check'));
const BEFORE = process.argv.includes('--before');
const ZOOM = 1.1;
const CURRENT = require(path.join(APP, 'package.json')).version;

const loadPlaywright = () => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
};

let failed = 0;
const check = (name, ok, extra) => {
    if (!ok) failed += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`);
};

const bump = (v, d) => v.split('.').map(Number).map((n, i) => (i === 2 ? Math.max(0, n + d) : n)).join('.');
const feedFor = (v) => `version: ${v}\nfiles:\n  - url: LBCBot-x64.dmg\n    sha512: x\n    size: 1\n  - url: LBCBot-arm64.dmg\n    sha512: a\n    size: 1\npath: LBCBot-x64.dmg\nsha512: x\n`;

async function launch({ feed }) {
    const { _electron } = loadPlaywright();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lbcbot-pane-'));
    const env = { ...process.env, LBCBOT_DEV_APP_NAME: 'LBCBot pane check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_HIDDEN: '1' };
    if (feed) env.LBCBOT_TEST_MAC_FEED = feed;
    else delete env.LBCBOT_TEST_MAC_FEED;
    const app = await _electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [APP], env, cwd: ROOT, timeout: 30000 });
    const page = await app.firstWindow({ timeout: 20000 });
    await page.waitForLoadState('domcontentloaded');
    await app.evaluate(({ BrowserWindow }, zoom) => {
        const w = BrowserWindow.getAllWindows().find((x) => /index\.html/.test(x.webContents.getURL()));
        w.setContentSize(946, 920);
        w.webContents.setZoomFactor(zoom);
    }, ZOOM);
    await page.evaluate(() => document.querySelector('[data-pane="settings"]').click());
    await page.locator('#update-status').waitFor({ state: 'visible', timeout: 10000 });
    return { app, page, close: async () => { await app.close().catch(() => {}); fs.rmSync(userData, { recursive: true, force: true }); } };
}

const paneOf = async (page) => page.evaluate(() => ({
    line: document.getElementById('update-status').textContent,
    download: !!document.getElementById('download-update') && !document.getElementById('download-update').hidden,
    restart: !document.getElementById('restart-update').hidden,
}));

async function waitLine(page, re, ms = 20000) {
    const end = Date.now() + ms;
    for (;;) {
        const p = await paneOf(page);
        if (re.test(p.line) || Date.now() > end) return p;
        await page.waitForTimeout(100);
    }
}

// The Version card, scrolled to the middle of the window first (it sits in a scrolling pane, which an element shot clips), with a margin.
async function shot(page, name) {
    const box = await page.evaluate(() => {
        const card = document.getElementById('update-status').closest('section.card');
        card.scrollIntoView({ block: 'center' });
        const r = card.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    await page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); }));
    // The page's own pixels are zoomed (110%); the clip is in the window's.
    const z = ZOOM;
    const m = 12;
    await page.screenshot({ path: path.join(OUT, `${name}.png`), clip: { x: Math.max(0, (box.x - m) * z), y: Math.max(0, (box.y - m) * z), width: (box.width + 2 * m) * z, height: (box.height + 2 * m) * z } });
}

async function main() {
    fs.mkdirSync(OUT, { recursive: true });
    if (!BEFORE) {
        // The Mac's notice against a local feed: newer, the same, older, down.
        let body = '';
        const server = http.createServer((req, res) => {
            if (!req.url.startsWith('/mac/latest-mac.yml')) { res.writeHead(404).end(); return; }
            res.writeHead(200, { 'content-type': 'text/yaml' }).end(body);
        });
        await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
        const feed = `http://127.0.0.1:${server.address().port}/mac/latest-mac.yml`;
        const newer = bump(CURRENT, 1);
        for (const [name, version, want] of [['mac-newer', newer, 'available'], ['mac-same', CURRENT, 'current'], ['mac-older', bump(CURRENT, -1), 'current']]) {
            body = feedFor(version);
            const s = await launch({ feed });
            try {
                const p = await waitLine(s.page, want === 'available' ? /is out/ : /latest version/);
                if (want === 'available') {
                    check(`${name}: "Version ${version} is out" with Download, no Restart`, p.line.startsWith(`Version ${version} is out.`) && p.download && !p.restart, p.line);
                    const r = await s.page.evaluate(() => window.lbcbot.openUpdateDownload());
                    check(`${name}: Download names this Mac's dmg and opens nothing (test run)`, r && r.ok && /^https:\/\/download\.lbcbot\.com\/mac\/LBCBot-(arm64|x64)\.dmg$/.test(r.url), r && r.url);
                    await s.page.click('#download-update');
                    const after = await paneOf(s.page);
                    check(`${name}: clicking Download leaves the notice in place`, after.line === p.line && after.download, after.line);
                } else {
                    check(`${name} (${version}): up to date, no Download`, /latest version/.test(p.line) && !p.download && !p.restart, p.line);
                }
                await shot(s.page, name);
            } finally { await s.close(); }
        }
        await new Promise((r) => { server.close(r); });
        const s = await launch({ feed });
        try {
            const p = await waitLine(s.page, /Couldn't/);
            check('mac-down: the server not there reads as one short line, no Download', /Couldn't reach download\.lbcbot\.com/.test(p.line) && !p.download, p.line);
            const r = await s.page.evaluate(() => window.lbcbot.openUpdateDownload());
            check('mac-down: Download refuses with nothing newer out', r && r.ok === false, r && r.error);
            await shot(s.page, 'mac-down');
        } finally { await s.close(); }
    }

    // The other states, as main sends them.
    const OLD = 'Automatic updates need a code-signed build on this platform. Download the latest version from the website instead.';
    const states = [
        ['win-current', { state: 'current', currentVersion: CURRENT }],
        ['win-ready', { state: 'ready', version: bump(CURRENT, 1), atLaunch: true, currentVersion: CURRENT }],
        ...(BEFORE
            ? [['linux', { state: 'unsupported', reason: OLD, currentVersion: CURRENT }], ['mac', { state: 'unsupported', reason: OLD, currentVersion: CURRENT }]]
            : [['linux-ready', { state: 'ready', version: bump(CURRENT, 1), atLaunch: true, currentVersion: CURRENT }],
                ['linux-installing', { state: 'installing', version: bump(CURRENT, 1), currentVersion: CURRENT }],
                ['linux-unsupported', { state: 'unsupported', reason: "This copy can't update itself. Download the newest from lbcbot.com.", currentVersion: CURRENT }]]),
    ];
    const s = await launch({ feed: null });
    try {
        await waitLine(s.page, /source|Automatic/);
        for (const [name, st] of states) {
            await s.app.evaluate(({ BrowserWindow }, status) => {
                BrowserWindow.getAllWindows().find((x) => /index\.html/.test(x.webContents.getURL())).webContents.send('update-status', status);
            }, st);
            const p = await waitLine(s.page, /./, 2000);
            check(`${name}: ${st.state}`, p.line.length > 0 && !p.download, p.line);
            await shot(s.page, name);
        }
    } finally { await s.close(); }
    console.log(failed ? `FAILED: ${failed}` : 'all passed');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
