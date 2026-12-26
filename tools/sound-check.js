#!/usr/bin/env node
'use strict';

/**
 * The Sound page's check (Windows): the app from source with no window on screen, driven as a person would, over a stand-in for Windows'
 * sound (index.js's testSound), so nothing on this computer is heard to change.
 *
 *   node tools/sound-check.js [out dir]
 *     PLAYWRIGHT_CORE  where playwright-core is (it drives Electron; not a dependency of the app)
 *
 * Each state is saved to <out>/*.png at 946x920 and 110%, the half-screen size.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'sound-check-')));
const loadPlaywright = () => {
    for (const p of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright'].filter(Boolean)) { try { return require(p); } catch { /* next */ } }
    throw new Error('playwright-core not found: set PLAYWRIGHT_CORE');
};

let failed = 0;
const check = (name, got, want = true) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failed += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`}`);
};

/** In the app: a Windows with a monitor, a speaker and headphones that are off. */
function standIn() {
    const id = (n) => `{0.0.0.00000000}.{00000000-0000-0000-0000-00000000000${n}}`;
    const w = {
        devices: [{ id: id(1), name: 'MAG274QRF-QD (NVIDIA High Definition Audio)', connected: true }, { id: id(2), name: 'Studio Speaker (Realtek USB2.0 Audio)', connected: true },
            { id: id(3), name: 'Headphones (WH-1000XM4)', connected: false }],
        defaults: { console: id(1), multimedia: id(1), communications: id(2) },
        apps: [['amarectv.exe', 'AmaRecTV', null, 0.25], ['chrome.exe', 'Google Chrome', id(2), 1], ['discord.exe', 'Discord', null, 0.5], ['obs64.exe', 'OBS Studio', id(2), 1],
            ['spotify.exe', 'Spotify', id(2), 1]].map(([exe, name, device, volume]) => ({ exe, name, device, volume })),
        ask(op, a) {
            if (op === 'state') return structuredClone({ devices: w.devices, defaults: w.defaults, apps: w.apps.map((x) => ({ ...x, on: [x.device || w.defaults.multimedia] })), running: w.apps.map((x) => x.exe) });
            if (op === 'defaults') { Object.assign(w.defaults, a); return {}; }
            const app = w.apps.find((x) => x.exe === a.exe);
            if (!app) return { count: 0 };
            const was = app.device;
            if (op === 'route') app.device = a.device; else app.volume = a.volume;
            return { count: 1, was };
        },
    };
    global.__soundHelper = w;
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lbcbot-sound-'));
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ autoConnectObs: false }));
    const env = { ...process.env, LBCBOT_DEV_APP_NAME: 'LBCBot sound check', LBCBOT_DEV_USER_DATA: userData, LBCBOT_TEST_HIDDEN: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await loadPlaywright()._electron.launch({ executablePath: require(path.join(ROOT, 'node_modules/electron')), args: [ROOT], env, cwd: ROOT, timeout: 30000 });
    try {
        const page = await app.firstWindow({ timeout: 20000 });
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
        await page.waitForLoadState('load');
        await app.evaluate(({ BrowserWindow }) => {
            const w = BrowserWindow.getAllWindows()[0];
            w.setContentSize(946, 920);
            w.webContents.setZoomFactor(1.1);
        });
        await app.evaluate(standIn);
        // (Of a window never on screen: Electron's own capture, which draws it for the picture.)
        const shot = async (name) => {
            // (The first gets the page drawn; the second is the picture.)
            await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true }).then(() => {}));
            await new Promise((done) => { setTimeout(done, 200); });
            const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'));
            fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(png, 'base64'));
        };
        const win = () => app.evaluate(() => {
            const { devices, defaults, apps } = global.__soundHelper;
            const short = (d) => { const f = devices.find((x) => x.id === d); return f ? f.name.split(' ')[0] : 'default'; };
            return { out: short(defaults.multimedia), calls: short(defaults.communications), ...Object.fromEntries(apps.map((a) => [a.exe.split('.')[0], short(a.device)])) };
        });
        const rows = page.locator('.snd-row');
        const names = () => page.locator('.snd-row__name').allTextContents();
        const note = page.locator('#snd-note-text');
        const said = (text) => page.waitForFunction((t) => document.getElementById('snd-note-text').textContent === t, text);
        const field = (label) => page.locator('.snd-edit').getByLabel(label, { exact: true });
        const start = { out: 'MAG274QRF-QD', calls: 'Studio', amarectv: 'default', chrome: 'Studio', discord: 'default', obs64: 'Studio', spotify: 'Studio' };

        await page.locator('#snd-nav').click();
        await page.locator('#snd-first').waitFor();
        await shot('1-empty');

        await page.locator('#snd-first').click();
        await page.keyboard.type('Spyro / AmaRec');
        check('the setup now: its default, calls and apps', [await field('Default output').inputValue(), await field('Calls').inputValue(), await page.locator('.snd-app__name').allTextContents()].map((v) => (Array.isArray(v) ? v : v.slice(-2, -1))), ['1', '2', ['Google Chrome', 'OBS Studio', 'Spotify']]);
        // An app opened, and headphones connected, while the editor is open: there to pick; one gone again isn't.
        const reread = async () => { await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await page.waitForTimeout(150); };
        await page.locator('#snd-name').focus();
        await app.evaluate(() => { global.__soundHelper.apps.push({ exe: 'new.exe', name: 'New Game', device: null, volume: 1 }); global.__soundHelper.devices[2].connected = true; });
        await reread();
        check('opened since: in the lists', [await page.locator('.snd-add option[value="new.exe"]').count(), await page.locator('.snd-edit optgroup').count(), await page.evaluate(() => document.activeElement.id)], [1, 0, 'snd-name']);
        await app.evaluate(() => { global.__soundHelper.apps.pop(); global.__soundHelper.devices[2].connected = false; });
        await reread();
        await page.locator('.snd-add').selectOption('discord.exe');
        await shot('2-editor');
        await page.getByLabel('Set app volumes too').check();
        await page.getByLabel('Volume for Discord').fill('40');
        await page.locator('.snd-keys').click();
        await page.keyboard.press('Control+Alt+1');
        await shot('3-editor-volumes');
        await page.locator('.snd-row .icon-btn[aria-expanded=true]').click();
        await page.waitForFunction(() => document.querySelector('.snd-row__name').textContent === 'Spyro / AmaRec' && document.querySelector('.snd-row__keys').textContent === 'Ctrl+Alt+1');

        await page.locator('#snd-save').click();
        await page.keyboard.type('Everything on speaker');
        await field('Default output').selectOption({ label: 'Studio Speaker' });
        while (await page.locator('.snd-app').count()) await page.locator('.snd-app .icon-btn').first().click();
        await page.locator('#snd-save').click();
        await page.keyboard.type('Headphones');
        await field('Default output').selectOption({ label: 'WH-1000XM4' });
        await page.locator('.snd-row .icon-btn[aria-expanded=true]').click();
        await page.waitForFunction(() => /WH-1000XM4 not connected/.test(document.querySelectorAll('.snd-row')[2].textContent));
        check('three presets, each as named', await names(), ['Spyro / AmaRec', 'Everything on speaker', 'Headphones']);
        check('making them moved nothing', await win(), start);

        await rows.nth(1).locator('.snd-row__main').click();
        await said('Switched to Everything on speaker.');
        check('everything on the speaker', await win(), { out: 'Studio', calls: 'Studio', amarectv: 'default', chrome: 'default', discord: 'default', obs64: 'default', spotify: 'default' });
        check('its row is the one in use', await rows.nth(1).getAttribute('class'), 'snd-row is-used');
        await rows.nth(2).locator('.snd-row__main').click();
        await page.locator('.snd-row__why.is-bad').waitFor();
        await shot('4-not-connected');
        check('headphones that are off: said, and nothing moved', [await page.locator('.snd-row__why.is-bad').textContent(), (await win()).out], ['WH-1000XM4 isn’t connected. Nothing was changed.', 'Studio']);

        await app.evaluate(() => { global.__vtuberTestKeys.press('Control+Alt+1'); });
        await page.waitForFunction(() => document.querySelector('.snd-row').classList.contains('is-used'));
        check('its shortcut switches, volume and all', [await win(), await app.evaluate(() => global.__soundHelper.apps[2].volume)], [{ ...start, discord: 'Studio' }, 0.4]);
        await app.evaluate(() => { global.__soundTray[1].click(); });
        await page.waitForFunction(() => document.querySelectorAll('.snd-row')[1].classList.contains('is-used'));
        check('the tray switches, and ticks it', [(await win()).out, await app.evaluate(() => global.__soundTray.map((m) => m.checked))], ['Studio', [false, true, false, null, null, null]]);

        await rows.nth(0).locator('.snd-row__main').click();
        await said('Switched to Spyro / AmaRec.');
        await page.locator('#snd-undo').click();
        await page.waitForFunction(() => document.querySelectorAll('.snd-row')[1].classList.contains('is-used'));
        check('Undo puts the last one back', (await win()).out, 'Studio');
        await page.getByLabel('Delete Everything on speaker').click();
        await said('Deleted Everything on speaker.');
        check('deleted', (await names()).length, 2);
        await page.locator('#snd-undo').click();
        await page.waitForFunction(() => document.querySelectorAll('.snd-row').length === 3);
        check('and back in its place, still in use', [await names(), await rows.nth(1).getAttribute('class')], [['Spyro / AmaRec', 'Everything on speaker', 'Headphones'], 'snd-row is-used']);
        await shot('5-list');
        check('no errors on the page', errors, []);
        check('no line left over', await note.isVisible(), false);
    } finally {
        await app.close().catch(() => {});
        fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5 });
    }
    console.log(failed ? `${failed} failed` : 'All passed.', OUT);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
