'use strict';

// UPD-1: updates install at the next launch, never while the app closes. The launch decision, its one-attempt rule, and
// the updater's settings, under plain Node with a stand-in electron-updater.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const electronApp = { getVersion: () => '1.3.25', isPackaged: true };
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
    if (request === 'electron') return { app: electronApp };
    return realLoad.call(this, request, ...rest);
};
const L = require('../src/main/updateLaunch');
const { Updater, configureUpdater, FEED_URL } = require('../src/main/updater');
Module._load = realLoad;

const SHA = 'mcOXBNie-test-sha512==';

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'upd1-'));
}

/** A stand-in autoUpdater: `answer` is what checkForUpdates makes it say. */
function fakeUpdater(answer) {
    const u = new EventEmitter();
    u.calls = { check: 0, download: 0 };
    u.checkForUpdates = async () => {
        u.calls.check += 1;
        if (answer) setImmediate(() => answer(u));
        return null;
    };
    u.downloadUpdate = async () => {
        u.calls.download += 1;
        // electron-updater serving the cache: update-downloaded with no download-progress.
        setImmediate(() => u.emit('update-downloaded', { version: u.offered }));
        return [];
    };
    u.setFeedURL = (opts) => { u.feed = opts; };
    return u;
}

const offers = (version, sha = SHA, size = 100) => (u) => {
    u.offered = version;
    u.emit('update-available', { version, files: [{ url: 'LBCBot-Setup.exe', sha512: sha, size }], sha512: sha });
};

function run({
    mark, current = '1.3.24', updater, cache = async () => ({ sha512: SHA, size: 100 }), install, timeoutMs = 2000,
    installerRunning = async () => false,
}) {
    const dir = tmpDir();
    const marks = L.markStore(dir);
    if (mark) marks.write(mark);
    const lines = [];
    const events = { updating: [], installs: 0 };
    const p = L.launchUpdate({
        marks, current, updater, cache, timeoutMs, installerRunning,
        log: (l) => lines.push(l),
        onUpdating: (v) => events.updating.push(v),
        install: install || (() => { events.installs += 1; return true; }),
    });
    return p.then((out) => ({ out, mark: marks.read(), exists: marks.exists(), lines, events, dir }));
}

test('versions compare as numbers, and anything unparsable is never newer', () => {
    assert.equal(L.isNewer('1.3.25', '1.3.24'), true);
    assert.equal(L.isNewer('1.3.10', '1.3.9'), true);
    assert.equal(L.isNewer('1.3.24', '1.3.24'), false);
    assert.equal(L.isNewer('1.3.23', '1.3.24'), false);
    assert.equal(L.isNewer('2.0.0-beta', '1.0.0'), false);
    assert.equal(L.isNewer(undefined, '1.0.0'), false);
});

test('a newer mark installs: the window shows, the cached copy is served, the install runs once', async () => {
    const u = fakeUpdater(offers('1.3.25'));
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u });
    assert.deepEqual(r.out, { install: true });
    assert.deepEqual(r.events.updating, ['1.3.25']);
    assert.equal(r.events.installs, 1);
    assert.equal(u.calls.download, 1);
    // The attempt is spent before it starts: what's left on disk says "tried", so the next launch never tries again.
    assert.deepEqual(r.mark, { version: '1.3.25', state: 'trying' });
    // Its listeners are gone: the running app's updater takes over cleanly.
    for (const ev of ['error', 'update-available', 'update-not-available', 'update-downloaded', 'download-progress']) {
        assert.equal(u.listenerCount(ev), 0, ev);
    }
});

test('a mark the same as this version, or older, is forgotten and nothing is checked', async () => {
    for (const version of ['1.3.24', '1.3.20']) {
        const u = fakeUpdater(offers('1.3.25'));
        const r = await run({ mark: { version, state: 'ready' }, updater: u });
        assert.deepEqual(r.out, { install: false });
        assert.equal(r.exists, false, `${version} forgotten`);
        assert.equal(u.calls.check, 0);
        assert.equal(r.events.updating.length, 0);
        assert.match(r.lines.join('\n'), /not newer than this version/);
    }
});

test('a failed check opens the app normally, says why, and spends the attempt', async () => {
    const u = fakeUpdater((x) => x.emit('error', new Error('net::ERR_CONNECTION_REFUSED')));
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u });
    assert.equal(r.out.install, false);
    assert.match(r.out.why, /check failed \(net::ERR_CONNECTION_REFUSED\)/);
    assert.equal(r.events.installs, 0);
    assert.deepEqual(r.mark, { version: '1.3.25', state: 'spent' });
    assert.match(r.lines.join('\n'), /opened without installing 1\.3\.25: the check failed/);
});

test('a check that rejects without an error event still opens the app', async () => {
    const u = fakeUpdater(null);
    u.checkForUpdates = async () => { throw new Error('boom'); };
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u });
    assert.equal(r.out.install, false);
    assert.match(r.out.why, /boom/);
});

test('nothing newer on the feed opens the app normally', async () => {
    const u = fakeUpdater((x) => x.emit('update-not-available', { version: '1.3.24' }));
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u });
    assert.equal(r.out.install, false);
    assert.match(r.out.why, /nothing newer/);
    assert.equal(r.events.installs, 0);
});

test('a cache miss never downloads at launch: the app opens and the download happens in the background later', async () => {
    for (const cache of [async () => null, async () => ({ sha512: 'other', size: 100 }), async () => ({ sha512: SHA, size: 99 }),
        async () => { throw new Error('no helper'); }]) {
        const u = fakeUpdater(offers('1.3.25'));
        const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u, cache });
        assert.equal(r.out.install, false);
        assert.match(r.out.why, /downloaded copy of 1\.3\.25 is gone/);
        assert.equal(u.calls.download, 0, 'downloadUpdate not called');
        assert.equal(r.events.installs, 0);
        assert.equal(r.out.downloading, false);
    }
});

test('a newer version than the mark on the feed is not installed at launch', async () => {
    const u = fakeUpdater(offers('1.3.26'));
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u });
    assert.equal(r.out.install, false);
    assert.match(r.out.why, /offers 1\.3\.26 now/);
    assert.equal(u.calls.download, 0);
});

test('a cached copy that fails its hash starts downloading: the app opens and the download carries on', async () => {
    const u = fakeUpdater(offers('1.3.25'));
    u.downloadUpdate = async () => { u.calls.download += 1; setImmediate(() => u.emit('download-progress', { percent: 1 })); };
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u });
    assert.equal(r.out.install, false);
    assert.equal(r.out.downloading, true);
    assert.equal(r.events.installs, 0);
});

test('offline: no answer within the bound opens the app, within the bound', async () => {
    const u = fakeUpdater(null);
    const t0 = Date.now();
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u, timeoutMs: 60 });
    const took = Date.now() - t0;
    assert.equal(r.out.install, false);
    assert.match(r.out.why, /no answer from the update server/);
    assert.ok(took < 1000, `opened after ${took} ms`);
    assert.deepEqual(r.mark, { version: '1.3.25', state: 'spent' });
    // A late answer after the bound does nothing here: the listeners are gone.
    assert.equal(u.listenerCount('update-available'), 0);
    assert.equal(L.LAUNCH_WAIT_MS, 20000);
});

test('an installer that cannot start (quitting already, or no file in hand) opens the app instead', async () => {
    const u = fakeUpdater(offers('1.3.25'));
    const r = await run({ mark: { version: '1.3.25', state: 'ready' }, updater: u, install: () => false });
    assert.equal(r.out.install, false);
    assert.match(r.out.why, /could not be started/);
    assert.deepEqual(r.mark, { version: '1.3.25', state: 'spent' });
});

test('one attempt per version: opened again still on the old version, the mark is spent and nothing installs', async () => {
    const u = fakeUpdater(offers('1.3.25'));
    const r = await run({ mark: { version: '1.3.25', state: 'trying' }, updater: u });
    assert.deepEqual(r.out.install, false);
    assert.equal(u.calls.check, 0);
    assert.equal(r.events.updating.length, 0);
    assert.deepEqual(r.mark, { version: '1.3.25', state: 'spent' });
    assert.match(r.lines.join('\n'), /didn't finish, so it isn't tried again at launch/);
    // The launch after that: still nothing.
    const r2 = await run({ mark: { version: '1.3.25', state: 'spent' }, updater: u });
    assert.deepEqual(r2.out, { install: false });
    assert.equal(u.calls.check, 0);
    // Its download reported again (the running app's check serves the cache) never re-arms it ...
    assert.deepEqual(L.markOnDownloaded({ version: '1.3.25', state: 'spent' }, '1.3.25', '1.3.24'),
        { mark: { version: '1.3.25', state: 'spent' }, write: false, atLaunch: false });
    assert.equal(L.markOnDownloaded({ version: '1.3.25', state: 'trying' }, '1.3.25', '1.3.24').write, false);
    // ... but a newer version gets its own attempt.
    assert.deepEqual(L.markOnDownloaded({ version: '1.3.25', state: 'spent' }, '1.3.26', '1.3.24'),
        { mark: { version: '1.3.26', state: 'ready' }, write: true, atLaunch: true });
    // The new version opening forgets its mark.
    assert.equal(L.decideLaunch({ version: '1.3.25', state: 'trying' }, '1.3.25').action, 'forget');
});

test('opened while the silent installer runs: this copy leaves at once, the mark untouched, nothing checked', async () => {
    const u = fakeUpdater(offers('1.3.25'));
    const r = await run({ mark: { version: '1.3.25', state: 'trying' }, updater: u, installerRunning: async () => true });
    assert.deepEqual(r.out, { install: false, quit: true });
    assert.deepEqual(r.mark, { version: '1.3.25', state: 'trying' });
    assert.equal(u.calls.check, 0);
    assert.equal(r.events.updating.length, 0);
    assert.match(r.lines.join('\n'), /1\.3\.25 is installing now; LBCBot reopens by itself/);
    // A ready mark never asks (no install of ours can be running before its `trying` is written).
    let asked = 0;
    const installerRunning = async () => { asked += 1; return true; };
    await run({ mark: { version: '1.3.25', state: 'ready' }, updater: fakeUpdater(offers('1.3.25')), installerRunning });
    assert.equal(asked, 0);
});

test('no mark, or an unreadable one, starts normally', async () => {
    const u = fakeUpdater(offers('1.3.25'));
    assert.deepEqual((await run({ updater: u })).out, { install: false });
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, L.MARK_FILE), '{"version": 1.3');
    const marks = L.markStore(dir);
    const out = await L.launchUpdate({ marks, current: '1.3.24', updater: u, log: () => {}, install: () => true });
    assert.deepEqual(out, { install: false });
    assert.equal(marks.exists(), false, 'the unreadable mark is cleared');
    assert.equal(u.calls.check, 0);
});

test('the mark is written whole (temp file renamed over) and read back', () => {
    const dir = tmpDir();
    const marks = L.markStore(dir);
    assert.equal(marks.read(), null);
    marks.write({ version: '1.3.25', state: 'ready', extra: 'dropped' });
    assert.deepEqual(marks.read(), { version: '1.3.25', state: 'ready' });
    marks.write({ version: '1.3.25', state: 'trying' });
    assert.deepEqual(marks.read(), { version: '1.3.25', state: 'trying' });
    assert.deepEqual(fs.readdirSync(dir), [L.MARK_FILE], 'no temp file left');
    fs.writeFileSync(marks.file, JSON.stringify({ version: '1.3.25', state: 'weird' }));
    assert.equal(marks.read(), null);
    marks.clear();
    assert.equal(marks.exists(), false);
});

test("the download cache is read the way electron-updater reads it", async () => {
    const dir = tmpDir();
    assert.equal(await L.readPendingCache(dir), null);
    fs.writeFileSync(path.join(dir, 'update-info.json'), JSON.stringify({ fileName: 'LBCBot-Setup.exe', sha512: SHA }));
    assert.equal(await L.readPendingCache(dir), null, 'named file missing');
    fs.writeFileSync(path.join(dir, 'LBCBot-Setup.exe'), Buffer.alloc(100));
    assert.deepEqual(await L.readPendingCache(dir), { sha512: SHA, size: 100 });
    fs.writeFileSync(path.join(dir, 'update-info.json'), JSON.stringify({ fileName: '../LBCBot-Setup.exe', sha512: SHA }));
    assert.equal(await L.readPendingCache(dir), null, 'a path outside the folder is refused');
});

test('autoInstallOnAppQuit is off and the feed is the fixed R2 one, at launch and in the running app', async () => {
    const u = configureUpdater(fakeUpdater(null), { autoDownload: false });
    assert.equal(u.autoInstallOnAppQuit, false);
    assert.equal(u.autoDownload, false);
    assert.deepEqual(u.feed, { provider: 'generic', url: FEED_URL });
    assert.equal(FEED_URL, 'https://download.lbcbot.com/win');

    // The running app's updater, as an installed Windows copy starts it.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const dir = tmpDir();
    const marks = L.markStore(dir);
    const statuses = [];
    const up = new Updater({ onLog: () => {}, onStatus: (s) => statuses.push(s), marks });
    const au = fakeUpdater(null);
    au.autoInstallOnAppQuit = true; // electron-updater's own default
    try {
        up.start({ autoUpdater: au });
        assert.equal(au.autoInstallOnAppQuit, false);
        assert.equal(au.autoDownload, true);
        assert.equal(au.calls.check, 1);
        // A finished download is remembered for the next launch, and the pane says so.
        au.emit('update-downloaded', { version: '1.3.26' });
        assert.deepEqual(marks.read(), { version: '1.3.26', state: 'ready' });
        assert.equal(statuses.at(-1).state, 'ready');
        assert.equal(statuses.at(-1).atLaunch, true);
        // A version already tried once waits for the button, and the pane says that instead.
        marks.write({ version: '1.3.26', state: 'spent' });
        au.emit('update-downloaded', { version: '1.3.26' });
        assert.deepEqual(marks.read(), { version: '1.3.26', state: 'spent' });
        assert.equal(statuses.at(-1).atLaunch, false);
        // Handed a download the launch left running: no second check now.
        const up2 = new Updater({ onLog: () => {}, onStatus: () => {}, marks });
        const au2 = fakeUpdater(null);
        up2.start({ autoUpdater: au2, downloading: '1.3.26' });
        assert.equal(au2.calls.check, 0);
        assert.equal(up2.status.state, 'downloading');
        up2.stop();
        // The Restart button: silent, reopens by itself (--updated /S --force-run), and the pane says so first.
        const calls = [];
        au.quitAndInstall = (...args) => calls.push(args);
        up.setStatus({ state: 'ready', version: '1.3.26', atLaunch: false });
        assert.deepEqual(up.restartAndInstall(), { ok: true });
        assert.equal(statuses.at(-1).state, 'installing');
        assert.equal(statuses.at(-1).version, '1.3.26');
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(calls, [[true, true]]);
        assert.equal(up.restartAndInstall().ok, false, 'nothing ready any more: no second install');
    } finally {
        up.stop();
        Object.defineProperty(process, 'platform', platform);
    }
});

test("the installer is picked from the feed by its kind, not its place: Linux's feed names the .deb too (DP-2b)", () => {
    const { feedFile } = require('../src/main/updateLaunch');
    const deb = { url: 'LBCBot.deb', sha512: 'D', size: 1 };
    const appImage = { url: 'LBCBot.AppImage', sha512: 'A', size: 2 };
    assert.deepEqual(feedFile({ files: [deb, appImage], sha512: 'D' }, 'linux'), { sha512: 'A', size: 2 });
    assert.deepEqual(feedFile({ files: [appImage, deb], sha512: 'A' }, 'linux'), { sha512: 'A', size: 2 });
    const exe = { url: 'LBCBot-Setup.exe', sha512: 'E', size: 3 };
    assert.deepEqual(feedFile({ files: [exe], sha512: 'E' }, 'win32'), { sha512: 'E', size: 3 });
    assert.deepEqual(feedFile({ files: [], sha512: 'S' }, 'linux'), { sha512: 'S', size: null });
});

test("the built Linux feed is reordered so the AppImage is first and path names it (older AppImages read files[0])", () => {
    const { appImageFirst } = require('../tools/linux-feed-order');
    const deb = { url: 'LBCBot.deb', sha512: 'D', size: 1 };
    const appImage = { url: 'LBCBot.AppImage', sha512: 'A', size: 2 };
    const out = appImageFirst({ version: '1.3.28', files: [deb, appImage], path: 'LBCBot.deb', sha512: 'D', releaseDate: 'x' });
    assert.deepEqual(out, { version: '1.3.28', files: [appImage, deb], path: 'LBCBot.AppImage', sha512: 'A', releaseDate: 'x' });
    assert.throws(() => appImageFirst({ files: [deb] }), /no LBCBot.AppImage/);
});
