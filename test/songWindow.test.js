'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SongWindow, pickBrowser, argsFor, runningOn, PROFILE_DIR } = require('../src/main/songWindow');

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

const setup = ({ program = '/usr/bin/chromium', running = () => null, forward = async () => true, fail = false } = {}) => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'songwin-')), started = [], forwards = [];
    const start = (file, args, options) => {
        const child = new EventEmitter();
        child.unref = () => {};
        started.push({ file, args, options });
        setImmediate(() => child.emit(fail ? 'error' : 'spawn', new Error('no')));
        return child;
    };
    const w = new SongWindow({ userData, askDefault: async () => '', pick: async () => program, running, forward: (x) => { forwards.push(x); return forward(x); }, start });
    return { w, started, forwards, dir: path.join(userData, PROFILE_DIR) };
};

test('it opens with a profile of its own, and sized only the first time', async () => {
    const s = setup();
    assert.equal(await s.w.open(URL_), 'opened');
    assert.equal(await s.w.open(URL_), 'opened');
    assert.ok(s.started.every((x) => x.args.includes(`--app=${URL_}`) && x.args.includes(`--user-data-dir=${s.dir}`) && x.options.detached));
    assert.deepEqual(s.started.map((x) => x.args.some((a) => a.startsWith('--window-size'))), [true, false]);
    assert.ok(!argsFor(URL_, s.dir, true).some((a) => /remote-debugging|enable-automation/.test(a)), 'nothing that lets another program drive a signed-in browser');
});

test('open already: brought forward, never a second; pressed twice at once: one', async () => {
    const on = setup({ running: () => ({ pid: 7 }) });
    assert.equal(await on.w.open(URL_), 'forward');
    assert.equal(on.started.length, 0);
    assert.equal(on.forwards[0].pid, 7);
    const stuck = setup({ running: () => ({ pid: 7 }), forward: async () => false });
    assert.equal(await stuck.w.open(URL_), 'open'); // (not false: it would open in the browser as well)
    const twice = setup();
    await Promise.all([twice.w.open(URL_), twice.w.open(URL_)]);
    assert.equal(twice.started.length, 1);
});

test('no browser that can, or one that will not start: the caller opens the page as any link', async () => {
    assert.equal(await setup({ program: null }).w.open(URL_), false);
    assert.equal(await setup({ fail: true }).w.open(URL_), false);
});

test('a lock left behind by a crash is not an open window', { skip: process.platform === 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'songwin-'));
    assert.equal(runningOn(dir, 'linux'), null);
    fs.symlinkSync(`host-${process.pid}`, path.join(dir, 'SingletonLock'));
    assert.deepEqual(runningOn(dir, 'linux'), { pid: process.pid });
    fs.unlinkSync(path.join(dir, 'SingletonLock'));
    fs.symlinkSync('host-999999999', path.join(dir, 'SingletonLock'));
    assert.equal(runningOn(dir, 'linux'), null);
});
