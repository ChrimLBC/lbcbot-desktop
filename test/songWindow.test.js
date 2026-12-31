'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SongWindow, pickBrowser, argsFor, runningOn, folderOf, PROFILE_DIR } = require('../src/main/songWindow');

const URL_ = 'https://lbcbot.com/song-player';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const WIN = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
const picks = (platform, env, own, there) => pickBrowser({ platform, env, exists: (at) => there.includes(at), askDefault: async () => { if (own instanceof Error) throw own; return own; } });

test('the default browser is used where it can open a window of its own', async () => {
    const brave = 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
    assert.equal(await picks('win32', WIN, brave, [brave, EDGE]), brave);
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    assert.equal(await picks('darwin', {}, '/Applications/Google Chrome.app', [chrome]), chrome);
});

test('Firefox, a browser that is gone, or no answer: Edge on Windows, what is there elsewhere, else none', async () => {
    const firefox = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
    assert.equal(await picks('win32', WIN, firefox, [firefox, EDGE]), EDGE);
    assert.equal(await picks('win32', WIN, 'C:\\gone\\chrome.exe', [EDGE]), EDGE);
    assert.equal(await picks('win32', WIN, new Error('no'), [EDGE]), EDGE);
    assert.equal(await picks('linux', { PATH: '/a:/usr/bin' }, '', ['/usr/bin/chromium']), '/usr/bin/chromium');
    assert.equal(await picks('darwin', {}, '/Applications/Safari.app', ['/Applications/Safari.app/Contents/MacOS/Safari']), null);
});

/** A window with everything outside it faked. `lock` is who holds which folder; a start takes its folder's, unless told how it goes. */
const setup = ({ program = '/usr/bin/chromium', platform = 'linux', lock = {}, forward = async () => true, starts = 'open', userData = fs.mkdtempSync(path.join(os.tmpdir(), 'songwin-')) } = {}) => {
    const started = [], forwards = [], waits = { n: 0 }, root = path.join(userData, PROFILE_DIR), nameOf = (dir) => path.basename(dir);
    const start = (file, args, options) => {
        const child = new EventEmitter(), dir = args.find((a) => a.startsWith('--user-data-dir=')).split('=')[1];
        child.unref = () => {};
        started.push({ file, args, options });
        setImmediate(() => {
            child.emit(starts === 'fail' ? 'error' : 'spawn', new Error('no'));
            if (starts === 'waits') setTimeout(() => { lock[nameOf(dir)] = 9; }, 15); // (the one before is on its way out, and it takes over the folder)
            else if (starts === 'open' && !lock[nameOf(dir)]) setTimeout(() => { lock[nameOf(dir)] = 9; }, 5);
            else child.emit('exit', 0); // (handed to the one that runs, or gone at once)
        });
        return child;
    };
    const w = new SongWindow({ userData, platform, askDefault: async () => '', areas: () => [{ x: 0, y: 0, width: 1920, height: 1040 }], pick: async () => program, start, wait: () => { waits.n++; return new Promise((r) => setTimeout(r, 1)); },
        running: (dir) => (lock[nameOf(dir)] ? { pid: lock[nameOf(dir)] } : null), forward: (x) => { forwards.push(x); return forward(x); } });
    return { w, started, forwards, waits, lock, userData, dir: path.join(root, folderOf(program || 'none')) };
};

/** What a browser writes when its window closes: under the address, split at its dots. */
const keep = (dir, at) => {
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), typeof at === 'string' ? at : JSON.stringify({ browser: { app_window_placement: { lbcbot: { 'com_/song-player': at } } } }));
};
const windowOf = (x) => x.args.filter((a) => a.startsWith('--window-'));

test('it opens with a profile of its own, at the size and place it was last given', async () => {
    const s = setup(), last = { left: 100, top: 50, right: 700, bottom: 850, maximized: false }, usual = ['--window-size=440,680'];
    const kept = [null, last, { ...last, maximized: true }, { ...last, right: 300 }, { ...last, left: 2000, right: 2600 }, '{"browser":{}}', '{"brow', { left: 99.6, top: 50, right: 3000, bottom: 2000 }];
    for (const at of kept) {
        if (at) keep(s.dir, at);
        assert.equal(await s.w.open(URL_), 'opened');
        delete s.lock.chromium;
    }
    assert.ok(s.started.every((x) => x.args.includes(`--app=${URL_}`) && x.args.includes(`--user-data-dir=${s.dir}`) && x.options.detached));
    assert.deepEqual(s.started.map(windowOf), [usual, ['--window-size=600,800', '--window-position=100,50'], usual, usual, usual, usual, usual, ['--window-size=1920,1040', '--window-position=0,0']]);
    assert.ok(!argsFor(URL_, s.dir, null).some((a) => /remote-debugging|enable-automation/.test(a)), 'nothing that lets another program drive a signed-in browser');
});

test('open already: brought forward, never a second', async () => {
    const on = setup({ lock: { chromium: 7 } });
    assert.equal(await on.w.open(URL_), 'forward');
    assert.equal(on.started.length, 0);
    assert.equal(on.forwards[0].pid, 7);
});

test('running with no window to bring forward: started again, which that one takes over', async () => {
    const s = setup({ lock: { chromium: 7 }, forward: async () => false });
    assert.equal(await s.w.open(URL_), 'opened');
    assert.equal(s.started.length, 1);
});

test('pressed right after closing: one start, answered as soon as it has the folder', async () => {
    // Windows: the one closed goes first, and has written the window's place by then.
    const win = setup({ program: EDGE, platform: 'win32', lock: { msedge: 7 }, forward: async () => false });
    setTimeout(() => { keep(win.dir, { left: 100, top: 50, right: 700, bottom: 850 }); delete win.lock.msedge; }, 10);
    assert.equal(await win.w.open(URL_), 'opened');
    assert.deepEqual(win.started.map(windowOf), [['--window-size=600,800', '--window-position=100,50']]);
    // Windows, one that is slow to show its window: that one comes forward, no second start.
    let looks = 0;
    const slow = setup({ program: EDGE, platform: 'win32', lock: { msedge: 7 }, forward: async () => ++looks > 1 });
    assert.equal(await slow.w.open(URL_), 'forward');
    assert.equal(slow.started.length, 0);
    // Elsewhere, or a slow one: ours is started beside it and takes the folder over, so it never ends.
    const mac = setup({ platform: 'darwin', lock: { chromium: 7 }, forward: async () => false, starts: 'waits' });
    assert.equal(await mac.w.open(URL_), 'opened');
    assert.equal(mac.started.length, 1);
    assert.ok(mac.waits.n < 90, `answered after ${mac.waits.n} looks of 100`);
});

test('pressed again while it starts: one window', async () => {
    const s = setup(), first = s.w.open(URL_);
    await new Promise((r) => setTimeout(r, 3)); // (started, but its folder is not taken yet)
    await Promise.all([first, s.w.open(URL_)]);
    assert.equal(await s.w.open(URL_), 'forward');
    assert.equal(s.started.length, 1);
});

test('another default browser: the open player comes forward, and closed, the new one keeps a folder of its own', async () => {
    const was = setup({ program: EDGE, lock: { msedge: 7 } });
    fs.mkdirSync(was.dir, { recursive: true });
    const s = setup({ program: 'C:\\x\\chrome.exe', lock: was.lock, userData: was.userData });
    assert.equal(await s.w.open(URL_), 'forward');
    assert.equal(s.forwards[0].dir, was.dir);
    delete s.lock.msedge;
    assert.equal(await s.w.open(URL_), 'opened');
    assert.deepEqual([path.basename(was.dir), path.basename(s.dir), folderOf('/A/Google Chrome')], ['msedge', 'chrome', 'google-chrome']);
});

test('no browser that can, one that will not start, or one that closes at once: the caller opens the page as any link', async () => {
    assert.equal(await setup({ program: null }).w.open(URL_), false);
    assert.equal(await setup({ starts: 'fail' }).w.open(URL_), false);
    assert.equal(await setup({ starts: 'gone' }).w.open(URL_), false);
});

test('a lock left behind by a crash is not an open window, even when another program has its number now', { skip: process.platform === 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'songwin-'));
    assert.equal(runningOn(dir, 'linux'), null);
    fs.symlinkSync(`host-${process.pid}`, path.join(dir, 'SingletonLock'));
    assert.equal(runningOn(dir, 'linux'), null); // (this test: running, on no such folder)
    assert.deepEqual(runningOn(dir, 'linux', () => `/usr/bin/chromium --user-data-dir=${dir}`), { pid: process.pid });
    fs.unlinkSync(path.join(dir, 'SingletonLock'));
    fs.symlinkSync('host-999999999', path.join(dir, 'SingletonLock'));
    assert.equal(runningOn(dir, 'linux'), null);
});
