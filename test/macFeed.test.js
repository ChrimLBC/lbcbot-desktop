'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { macFeedVersion, macFeedStatus, readMacFeed, macDownloadUrl } = require('../src/main/macFeed');

const FEED = (v) => `version: ${v}\nfiles:\n  - url: ${v}/LBCBot.dmg\n    sha512: abc\n    size: 1\npath: ${v}/LBCBot.dmg\nsha512: abc\nreleaseDate: '2026-12-13T00:00:00.000Z'\n`;
const answer = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('the Mac feed: a newer version is out, with the fixed dmg to download', async () => {
    assert.deepEqual(await readMacFeed({ url: 'u', current: '1.3.27', fetchImpl: answer(200, FEED('1.3.28')) }), { state: 'available', version: '1.3.28' });
    assert.equal(macDownloadUrl('arm64'), 'https://download.lbcbot.com/mac/LBCBot-arm64.dmg');
    assert.equal(macDownloadUrl('x64'), 'https://download.lbcbot.com/mac/LBCBot-x64.dmg');
});

test('the Mac feed: the same version, or an older one, reads as up to date (never a downgrade)', async () => {
    assert.deepEqual(await readMacFeed({ url: 'u', current: '1.3.27', fetchImpl: answer(200, FEED('1.3.27')) }), { state: 'current' });
    assert.deepEqual(await readMacFeed({ url: 'u', current: '1.3.27', fetchImpl: answer(200, FEED('1.3.9')) }), { state: 'current' });
    assert.deepEqual(macFeedStatus(FEED('1.10.0'), '1.9.9'), { state: 'available', version: '1.10.0' });
});

test('the Mac feed: down, an error status or a file with no version is an error, never a notice', async () => {
    const down = await readMacFeed({ url: 'u', current: '1.3.27', fetchImpl: async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; } });
    assert.equal(down.state, 'error');
    assert.match(down.why, /ECONNREFUSED/);
    assert.deepEqual(await readMacFeed({ url: 'u', current: '1.3.27', fetchImpl: answer(503, '') }), { state: 'error', why: 'the feed answered 503' });
    assert.equal((await readMacFeed({ url: 'u', current: '1.3.27', fetchImpl: answer(200, '<html>') })).state, 'error');
});

test('the Mac feed reads only the top-level version line', () => {
    assert.equal(macFeedVersion(FEED('2.0.1')), '2.0.1');
    assert.equal(macFeedVersion("version: '2.0.1'\n"), '2.0.1');
    assert.equal(macFeedVersion('  version: 2.0.1\n'), null);
    assert.equal(macFeedVersion('version: 2.0.1-beta\n'), null);
});

test('the Mac feed asks past any cache, with a time limit, and never follows a redirect', async () => {
    let seen;
    await readMacFeed({ url: 'https://x/mac/latest-mac.yml', current: '1.0.0', fetchImpl: async (u, o) => { seen = { u, o }; return { ok: true, status: 200, text: async () => FEED('1.0.0') }; } });
    assert.match(seen.u, /^https:\/\/x\/mac\/latest-mac\.yml\?noCache=\d+$/);
    assert.equal(seen.o.redirect, 'error');
    assert.ok(seen.o.signal);
});
