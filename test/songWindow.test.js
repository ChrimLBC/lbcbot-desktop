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
const setup = ({ program = '/usr/bin/chromium', lock = {}, forward = async () => true, starts = 'open', userData = fs.mkdtempSync(path.join(os.tmpdir(), 'songwin-')) } = {}) => {
    const started = [], forwards = [], root = path.join(userData, PROFILE_DIR), nameOf = (dir) => path.basename(dir);
    const start = (file, args, options) => {
        const child = new EventEmitter(), dir = args.find((a) => a.startsWith('--user-data-dir=')).split('=')[1];
        child.unref = () => {};
        started.push({ file, args, options });
        setImmediate(() => {
            child.emit(starts === 'fail' ? 'error' : 'spawn', new Error('no'));
            if (starts === 'open' && !lock[nameOf(dir)]) setTimeout(() => { lock[nameOf(dir)] = 9; }, 5);
            else child.emit('exit', 0); // (handed to the one that runs, or gone at once)
        });
        return child;
    };
    const w = new SongWindow({ userData, askDefault: async () => '', pick: async () => program, start, wait: () => new Promise((r) => setTimeout(r, 1)),
        running: (dir) => (lock[nameOf(dir)] ? { pid: lock[nameOf(dir)] } : null), forward: (x) => { forwards.push(x); return forward(x); } });
    return { w, started, forwards, lock, userData, dir: path.join(root, folderOf(program || 'none')) };
};

test('it opens with a profile of its own, and sized only the first time', async () => {
    const s = setup();
    assert.equal(await s.w.open(URL_), 'opened');
    delete s.lock.chromium;
    assert.equal(await s.w.open(URL_), 'opened');
    assert.ok(s.started.every((x) => x.args.includes(`--app=${URL_}`) && x.args.includes(`--user-data-dir=${s.dir}`) && x.options.detached));
    assert.deepEqual(s.started.map((x) => x.args.some((a) => a.startsWith('--window-size'))), [true, false]);
    assert.ok(!argsFor(URL_, s.dir, true).some((a) => /remote-debugging|enable-automation/.test(a)), 'nothing that lets another program drive a signed-in browser');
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
