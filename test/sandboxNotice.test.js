'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sandboxOff, userNamespacesRestricted, DEB_URL, RESTRICT_FILE } = require('../src/main/sandboxNotice');

const linux = { platform: 'linux', packaged: true };

test('only a packaged Linux copy started without the sandbox stops at the notice', () => {
    assert.equal(sandboxOff({ ...linux, noSandbox: false, appImage: true, restricted: true }), null);
    assert.equal(sandboxOff({ ...linux, noSandbox: false, appImage: false, restricted: false }), null);
    for (const platform of ['win32', 'darwin']) assert.equal(sandboxOff({ platform, packaged: true, noSandbox: true, appImage: false, restricted: false }), null);
    assert.equal(sandboxOff({ platform: 'linux', packaged: false, noSandbox: true, appImage: false, restricted: true }), null, 'a run from source');
});

test('an AppImage that Ubuntu kept from its sandbox is pointed at the .deb; any other start without it is told why', () => {
    const ubuntu = sandboxOff({ ...linux, noSandbox: true, appImage: true, restricted: true });
    assert.match(ubuntu.message, /AppImage/);
    assert.match(ubuntu.detail, /\.deb/);
    assert.match(ubuntu.detail, /sudo apt install \.\/LBCBot\.deb/);
    for (const other of [{ appImage: true, restricted: false }, { appImage: false, restricted: true }, { appImage: false, restricted: false }]) {
        const why = sandboxOff({ ...linux, noSandbox: true, ...other });
        assert.match(why.message, /without its sandbox/);
        assert.match(why.detail, /--no-sandbox/);
    }
    assert.equal(DEB_URL, 'https://download.lbcbot.com/linux/LBCBot.deb');
});

test('the restriction reads as on only when the kernel says 1', () => {
    assert.equal(userNamespacesRestricted((f) => { assert.equal(f, RESTRICT_FILE); return '1\n'; }), true);
    assert.equal(userNamespacesRestricted(() => '0\n'), false);
    assert.equal(userNamespacesRestricted(() => { throw new Error('ENOENT'); }), false);
});

test('every switch that turns the sandbox off or weakens it counts, and so does ELECTRON_DISABLE_SANDBOX', () => {
    const { startedWithoutSandbox, SANDBOX_OFF_SWITCHES } = require('../src/main/sandboxNotice');
    const none = { hasSwitch: () => false, argv: ['/opt/LBCBot/lbcbot-desktop'], env: {} };
    assert.equal(startedWithoutSandbox(none), false);
    for (const s of SANDBOX_OFF_SWITCHES) {
        assert.equal(startedWithoutSandbox({ ...none, hasSwitch: (x) => x === s }), true, s);
        assert.equal(startedWithoutSandbox({ ...none, argv: [...none.argv, `--${s}`] }), true, s);
    }
    assert.equal(startedWithoutSandbox({ ...none, env: { ELECTRON_DISABLE_SANDBOX: '1' } }), true);
});
