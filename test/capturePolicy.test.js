'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { callLogin, callMayCapture, guardWebview, webviewMayLoad, DEVICE_PERMISSIONS } = require('../src/main/capturePolicy');

const CALL = 'https://www.twitch.tv/popout/somebody/guest-star';

test('only the Stream Together call may go on to ask for a device', () => {
    assert.equal(callMayCapture({ type: 'webview', pageUrl: CALL, requesting: [CALL] }), true);
    assert.equal(callMayCapture({ type: 'webview', pageUrl: `${CALL}/`, requesting: ['https://www.twitch.tv'] }), true, 'an origin, as checks name it');
    assert.equal(callMayCapture({ type: 'webview', pageUrl: CALL }), true, 'a request naming no frame: the page decides');
    assert.equal(callMayCapture({ type: 'webview', pageUrl: CALL, requesting: [CALL, 'https://www.twitch.tv', '', undefined] }), true, 'empty names are skipped');
});

test('every other page in the dashboard partition is refused', () => {
    const no = (who, why) => assert.equal(callMayCapture(who), false, why);
    no({ type: 'window', pageUrl: 'https://lbcbot.com/dashboards/1', requesting: ['https://lbcbot.com/dashboards/1'] }, 'the dashboard itself');
    no({ type: 'window', pageUrl: CALL, requesting: [CALL] }, 'the call opened as a window, not the card');
    no({ type: 'window', pageUrl: 'https://www.twitch.tv/somebody', requesting: ['https://www.twitch.tv/somebody'] }, 'the Twitch window');
    no({ type: 'webview', pageUrl: 'https://www.twitch.tv/somebody' }, 'a Twitch page that is not the call, in a webview');
    no({ type: 'webview', pageUrl: 'https://www.twitch.tv/popout/somebody/chat' }, 'another popout');
    no({ type: 'webview', pageUrl: 'https://www.twitch.tv/popout/a/b/guest-star' }, 'a deeper path');
    no({ type: 'webview', pageUrl: 'https://dashboard.twitch.tv/popout/somebody/guest-star' }, 'the call path on another host');
    no({ type: 'webview', pageUrl: 'https://dashboard.twitch.tv/u/somebody/stream-manager' }, 'Backstage');
    no({ type: 'webview', pageUrl: CALL, requesting: ['https://evil.example/cam'] }, 'a frame of another origin inside the call');
    no({ type: 'webview', pageUrl: CALL, requesting: [CALL, 'https://evil.example'] }, 'a subframe whose security origin differs from its URL');
    no({ type: 'webview', pageUrl: CALL, requesting: [CALL], presence: true }, 'the presence-only client');
    no({ type: 'webview', pageUrl: `${CALL}?lbcbot=presence` }, 'a presence-marked address');
    no({ type: 'webview', pageUrl: 'https://www.twitch.tv.evil.example/popout/x/guest-star' }, 'a look-alike host');
    no({ type: 'webview', pageUrl: 'http://www.twitch.tv/popout/x/guest-star' }, 'plain http');
    no({ type: 'backgroundPage', pageUrl: CALL }, 'not a webview');
    no({ type: '', pageUrl: '' }, 'a destroyed or missing page');
    no({}, 'nothing known');
});

test('a dashboard webview is pinned to the partition and stripped before it exists', () => {
    const prefs = {
        partition: 'persist:anything', preload: '/tmp/evil.js', preloadURL: 'file:///tmp/evil.js', nodeIntegration: true,
        contextIsolation: false, sandbox: false, webSecurity: false, webviewTag: true, enableBlinkFeatures: 'X', backgroundThrottling: false,
    };
    const params = { src: CALL, partition: 'persist:anything', preload: 'file:///tmp/evil.js', allowpopups: 'true' };
    assert.equal(guardWebview(prefs, params, 'persist:lbcbot-dashboard'), true);
    assert.equal(prefs.partition, 'persist:lbcbot-dashboard');
    assert.equal(params.partition, 'persist:lbcbot-dashboard');
    for (const k of ['preload', 'preloadURL', 'enableBlinkFeatures']) assert.equal(k in prefs, false, k);
    assert.equal('preload' in params, false);
    assert.deepEqual([prefs.nodeIntegration, prefs.contextIsolation, prefs.sandbox, prefs.webSecurity, prefs.webviewTag], [false, true, true, true, false]);
    assert.equal(prefs.backgroundThrottling, false, "the raid relay's own setting is kept");
});

test('a dashboard webview starts only on a Twitch page the web app embeds', () => {
    for (const ok of [CALL, 'https://dashboard.twitch.tv/popout/stream-manager/chat', 'https://www.twitch.tv/settings/notifications?lbcbot=presence']) {
        assert.equal(webviewMayLoad(ok), true, ok);
        assert.equal(guardWebview({}, { src: ok }, 'p'), true, ok);
    }
    for (const no of ['', 'about:blank', 'http://www.twitch.tv/', 'https://evil.example/', 'https://www.twitch.tv.evil.example/', 'https://id.twitch.tv/',
        'file:///etc/passwd', 'javascript:alert(1)']) {
        assert.equal(webviewMayLoad(no), false, no);
        assert.equal(guardWebview({}, { src: no }, 'p'), false, no);
    }
    assert.equal(guardWebview({}, undefined, 'p'), false, 'no params');
});

test('DRM playback is not a device', () => {
    assert.equal(DEVICE_PERMISSIONS.has('mediaKeySystem'), false);
    for (const p of ['media', 'audioCapture', 'videoCapture', 'display-capture']) assert.equal(DEVICE_PERMISSIONS.has(p), true, p);
});

test('the presence marker is read with a fragment after it, and not from a longer name', () => {
    const { PRESENCE_MARKER } = require('../src/main/capturePolicy');
    for (const yes of ['https://www.twitch.tv/x?lbcbot=presence', 'https://www.twitch.tv/x?a=1&lbcbot=presence&b=2', 'https://www.twitch.tv/x?lbcbot=presence#y']) {
        assert.equal(PRESENCE_MARKER.test(yes), true, yes);
    }
    for (const no of ['https://www.twitch.tv/x?lbcbot=presencex', 'https://www.twitch.tv/x?xlbcbot=presence', 'https://www.twitch.tv/x']) {
        assert.equal(PRESENCE_MARKER.test(no), false, no);
    }
});

test("the call's channel is named only from a real login on the call's page", () => {
    assert.equal(callLogin(CALL), 'somebody');
    assert.equal(callLogin('https://www.twitch.tv/popout/Some_Body/guest-star/'), 'some_body', 'case folded, trailing slash');
    for (const no of ['https://www.twitch.tv/popout/a%2Fb/guest-star', 'https://www.twitch.tv/popout/%3Cb%3E/guest-star',
        'https://www.twitch.tv/popout/abcdefghijklmnopqrstuvwxyz/guest-star', `${CALL}?lbcbot=presence`, 'https://dashboard.twitch.tv/popout/x/guest-star',
        'https://www.twitch.tv/popout/x/chat', '', 'nonsense']) {
        assert.equal(callLogin(no), '', no);
        assert.equal(callMayCapture({ type: 'webview', pageUrl: no }), false, no);
    }
});

test('a frame launches no other app: only an email link on our own top frame', () => {
    const { otherMayUse } = require('../src/main/capturePolicy');
    const mail = { mainFrame: true, ours: true, externalURL: 'mailto:someone@example.com' };
    assert.equal(otherMayUse('openExternal', mail), true);
    assert.equal(otherMayUse('openExternal', { ...mail, mainFrame: false }), false, 'a frame inside the page (an ad)');
    assert.equal(otherMayUse('openExternal', { ...mail, ours: false }), false, 'a Twitch page');
    for (const url of ['ms-msdt:/id', 'search-ms:query=x', 'steam://run/1', 'file:///etc/passwd', 'https://example.com', '', undefined]) {
        assert.equal(otherMayUse('openExternal', { ...mail, externalURL: url }), false, String(url));
    }
    assert.equal(otherMayUse('openExternal'), false, 'asked with nothing known');
});

test('no frame reads the clipboard, the location or raw MIDI; what pages use day to day stays yes', () => {
    const { otherMayUse } = require('../src/main/capturePolicy');
    for (const p of ['clipboard-read', 'geolocation', 'midiSysex']) assert.equal(otherMayUse(p), false, p);
    for (const p of ['fullscreen', 'notifications', 'clipboard-sanitized-write', 'pointerLock', 'mediaKeySystem', 'speaker-selection']) {
        assert.equal(otherMayUse(p), true, p);
    }
});

test('a webview goes on only to https or blank', () => {
    const { guestMayLoad } = require('../src/main/capturePolicy');
    for (const yes of ['https://www.twitch.tv/somebody', 'https://help.twitch.tv/', 'about:blank']) assert.equal(guestMayLoad(yes), true, yes);
    for (const no of ['chrome://media-internals', 'chrome://indexeddb-internals/', 'file:///etc/passwd', 'view-source:https://www.twitch.tv/',
        'http://www.twitch.tv/', 'about:srcdoc', 'data:text/html,x', 'javascript:alert(1)', 'devtools://devtools/bundled/inspector.html', '', 'nonsense']) {
        assert.equal(guestMayLoad(no), false, no);
    }
});
