'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
    appImageTarget, pendingSha512, swapAppImage, relaunchAfterExit, installAppImage, tempPrefix,
} = require('../src/main/appImageInstall');

const sha = (b) => crypto.createHash('sha512').update(b).digest('base64');

/** A folder with the running AppImage (A) and electron-updater's pending folder holding B and its update-info.json. */
function setup({ recordSha = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appimage-'));
    const apps = path.join(dir, 'Applications');
    const pending = path.join(dir, 'cache', 'pending');
    fs.mkdirSync(apps);
    fs.mkdirSync(pending, { recursive: true });
    const target = path.join(apps, 'LBCBot.AppImage');
    const A = Buffer.from('#!/bin/sh\necho A\n'.repeat(1000));
    const B = Buffer.from('#!/bin/sh\necho B\n'.repeat(1200));
    fs.writeFileSync(target, A, { mode: 0o750 });
    const installer = path.join(pending, 'LBCBot.AppImage');
    fs.writeFileSync(installer, B);
    if (recordSha) fs.writeFileSync(path.join(pending, 'update-info.json'), JSON.stringify({ fileName: 'LBCBot.AppImage', sha512: sha(B) }));
    return { dir, apps, target, installer, A, B };
}

const leftovers = (apps) => fs.readdirSync(apps).filter((n) => n.startsWith('.'));

test('Linux install: B replaces A in one rename, keeps its permissions, leaves no temporary file, then relaunches and quits', () => {
    const s = setup();
    const calls = [];
    const ok = installAppImage({
        installer: s.installer, target: s.target, log: (m) => calls.push(['log', m]),
        quit: () => calls.push(['quit']), relaunch: (t) => calls.push(['relaunch', t]),
    });
    assert.equal(ok, true);
    assert.deepEqual(fs.readFileSync(s.target), s.B);
    assert.equal(fs.statSync(s.target).mode & 0o777, 0o750);
    assert.deepEqual(leftovers(s.apps), []);
    assert.deepEqual(calls, [['relaunch', s.target], ['quit']]);
});

test('Linux install: a download that does not match its sha512 changes nothing, and the app neither relaunches nor quits', () => {
    const s = setup();
    fs.writeFileSync(path.join(path.dirname(s.installer), 'update-info.json'), JSON.stringify({ fileName: 'LBCBot.AppImage', sha512: sha(Buffer.from('other')) }));
    const calls = [];
    const ok = installAppImage({ installer: s.installer, target: s.target, log: (m) => calls.push(m), quit: () => calls.push('quit'), relaunch: () => calls.push('relaunch') });
    assert.equal(ok, false);
    assert.deepEqual(fs.readFileSync(s.target), s.A);
    assert.deepEqual(leftovers(s.apps), []);
    assert.match(calls[0], /does not match its sha512/);
    assert.equal(calls.length, 1);
});

test('Linux install: with no recorded sha512 (no update-info.json) nothing is installed', () => {
    const s = setup({ recordSha: false });
    assert.equal(pendingSha512(s.installer), null);
    const ok = installAppImage({ installer: s.installer, target: s.target, log: () => {}, quit: () => assert.fail('quit'), relaunch: () => assert.fail('relaunch') });
    assert.equal(ok, false);
    assert.deepEqual(fs.readFileSync(s.target), s.A);
});

test('Linux install: a half-copied file a kill left behind never replaces A, and the next swap removes it', () => {
    const s = setup();
    const stale = path.join(s.apps, `${tempPrefix(s.target)}4242`);
    fs.writeFileSync(stale, s.B.subarray(0, 100));
    // What a kill mid-copy leaves: A still runs from the path.
    assert.deepEqual(fs.readFileSync(s.target), s.A);
    swapAppImage({ installer: s.installer, target: s.target, sha512: pendingSha512(s.installer), pid: 7 });
    assert.deepEqual(fs.readFileSync(s.target), s.B);
    assert.deepEqual(leftovers(s.apps), []);
});

test('Linux: only an AppImage in a folder this user can write updates itself', () => {
    const s = setup();
    assert.equal(appImageTarget(s.target).target, s.target);
    assert.equal(appImageTarget(undefined).target, null);
    assert.equal(appImageTarget('LBCBot.AppImage').target, null);
    assert.equal(appImageTarget(path.join(s.apps, 'missing.AppImage')).target, null);
    if (process.getuid && process.getuid() !== 0) {
        fs.chmodSync(s.apps, 0o555);
        try {
            const r = appImageTarget(s.target);
            assert.equal(r.target, null);
            assert.match(r.why, /can't be written/);
        } finally {
            fs.chmodSync(s.apps, 0o755);
        }
    }
});

test('Linux relaunch: the new AppImage starts only after this process has gone, without the old AppImage variables', async (t) => {
    if (process.platform === 'win32') { t.skip('POSIX shell'); return; }
    const s = setup();
    const marker = path.join(s.dir, 'started');
    const app = path.join(s.dir, 'new-app.sh');
    fs.writeFileSync(app, `#!/bin/sh\necho "$APPIMAGE|$APPDIR|$KEEP" > "${marker}"\n`, { mode: 0o755 });
    const old = spawn('sleep', ['0.6']);
    const started = Date.now();
    const seen = [];
    relaunchAfterExit(app, { pid: old.pid, env: { ...process.env, APPIMAGE: '/old', APPDIR: '/tmp/.mount_old', KEEP: 'yes' }, spawnImpl: (...a) => { seen.push(a); return spawn(...a); } });
    assert.equal(fs.existsSync(marker), false);
    await new Promise((r) => { old.on('exit', r); });
    for (let i = 0; i < 50 && !fs.existsSync(marker); i += 1) await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), '||yes');
    assert.ok(Date.now() - started >= 500, 'started before the old process exited');
    assert.equal(seen[0][2].detached, true);
});
