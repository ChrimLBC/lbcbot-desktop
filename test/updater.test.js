'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// updater.js reads `app` from electron at load; give it a stand-in so the pure helpers load under plain Node.
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
    if (request === 'electron') return { app: { getVersion: () => '0.0.0', isPackaged: false } };
    return realLoad.call(this, request, ...rest);
};
const { friendlyUpdateError, updateMode, FEED_URL, FEED_URLS, MAC_FEED_URL, LINUX_FEED_URL, DEB_DOWNLOAD_URL } = require('../src/main/updater');
Module._load = realLoad;

const UNREACHABLE = "Couldn't reach download.lbcbot.com to check for updates. Try again in a few minutes.";
const OTHER = "Couldn't check for updates. Try again later.";

test('the download server being slow or down reads as one short line, not the raw error', () => {
    // The real 2026-11-27 message, cut down: a 504 from the releases page with headers and a whole Atom feed after it.
    const raw = 'Cannot parse releases feed: Error: Unable to find latest version on GitHub (https://github.com/ChrimLBC/'
        + 'lbcbot-desktop/releases/latest), please ensure a production release exists: HttpError: 504 "method: GET url: '
        + '..." Headers: { "content-type": "text/html" } XML: <?xml version="1.0"?><feed>…</feed>';
    assert.equal(friendlyUpdateError(new Error(raw)), UNREACHABLE);
    assert.equal(friendlyUpdateError(Object.assign(new Error('connect'), { code: 'ETIMEDOUT' })), UNREACHABLE);
    assert.equal(friendlyUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED')), UNREACHABLE);
    assert.equal(friendlyUpdateError(new Error('getaddrinfo ENOTFOUND github.com')), UNREACHABLE);
});

test('anything else still gets a short line', () => {
    assert.equal(friendlyUpdateError(new Error('sha512 checksum mismatch')), OTHER);
    assert.equal(friendlyUpdateError('weird'), OTHER);
    assert.equal(friendlyUpdateError(undefined), OTHER);
    // A number that merely contains 5xx digits is not an HTTP status.
    assert.equal(friendlyUpdateError(new Error('expected size 15042')), OTHER);
});

test('the feed is the R2 bucket\'s win/ folder on download.lbcbot.com', () => {
    assert.equal(FEED_URL, 'https://download.lbcbot.com/win');
});

test('each system its feed: win/, linux/, and the Mac reads mac/latest-mac.yml', () => {
    assert.deepEqual(FEED_URLS, { win32: 'https://download.lbcbot.com/win', linux: 'https://download.lbcbot.com/linux' });
    assert.equal(MAC_FEED_URL, 'https://download.lbcbot.com/mac/latest-mac.yml');
});

test('each system does what can work there: Windows and an AppImage install, the Mac only notifies, the rest is off', () => {
    const appImage = __filename; // (any file in a folder this user can write)
    assert.deepEqual(updateMode({ platform: 'win32', packaged: true, testMacFeed: '' }), { mode: 'install' });
    const mount = { APPIMAGE: appImage, APPDIR: '/tmp/.mount_LBCBotab12' };
    assert.deepEqual(updateMode({ platform: 'linux', packaged: true, env: mount, testMacFeed: '', execPath: '/tmp/.mount_LBCBotab12/lbcbot-desktop' }),
        { mode: 'install', target: appImage });
    // An APPIMAGE inherited by something not running from that mount (or with no mount at all) installs nothing.
    assert.equal(updateMode({ platform: 'linux', packaged: true, env: { APPIMAGE: appImage }, testMacFeed: '', execPath: '/home/u/x/lbcbot-desktop' }).mode, 'off');
    assert.equal(updateMode({ platform: 'linux', packaged: true, env: mount, testMacFeed: '', execPath: '/tmp/.mount_LBCBotab12x/lbcbot-desktop' }).mode, 'off');
    assert.equal(updateMode({ platform: 'linux', packaged: true, env: {}, testMacFeed: '', execPath: '/home/u/lbcbot/lbcbot-desktop' }).mode, 'off');
    // The .deb (DP-2b): notify-only, its own feed and file; an AppImage's mount is never taken for it.
    assert.deepEqual(updateMode({ platform: 'linux', packaged: true, env: {}, testMacFeed: '', execPath: '/opt/LBCBot/lbcbot-desktop' }),
        { mode: 'notify', feed: LINUX_FEED_URL, kind: 'deb', download: DEB_DOWNLOAD_URL });
    assert.equal(LINUX_FEED_URL, 'https://download.lbcbot.com/linux/latest-linux.yml');
    assert.equal(DEB_DOWNLOAD_URL, 'https://download.lbcbot.com/linux/LBCBot.deb');
    // The .deb with an inherited APPIMAGE (and even APPDIR) still only notifies: it never swaps a file.
    for (const env of [{ APPIMAGE: appImage }, { APPIMAGE: appImage, APPDIR: '/opt/LBCBot' }]) {
        assert.equal(updateMode({ platform: 'linux', packaged: true, env, testMacFeed: '', execPath: '/opt/LBCBot/lbcbot-desktop' }).kind, 'deb');
    }
    assert.deepEqual(updateMode({ platform: 'darwin', packaged: true, testMacFeed: '' }), { mode: 'notify', feed: MAC_FEED_URL });
    assert.equal(updateMode({ platform: 'freebsd', packaged: true, testMacFeed: '' }).mode, 'off');
    assert.deepEqual(updateMode({ platform: 'win32', packaged: false, testMacFeed: '' }), { mode: 'off', why: 'source' });
    // The pane check's local feed works only from source.
    assert.deepEqual(updateMode({ platform: 'win32', packaged: false, testMacFeed: 'http://127.0.0.1:1/mac/latest-mac.yml' }), { mode: 'notify', feed: 'http://127.0.0.1:1/mac/latest-mac.yml' });
    assert.deepEqual(updateMode({ platform: 'win32', packaged: true, testMacFeed: 'http://127.0.0.1:1/x' }), { mode: 'install' });
});
