'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { callMayCapture, DEVICE_PERMISSIONS } = require('../src/main/capturePolicy');

const CALL = 'https://www.twitch.tv/popout/somebody/guest-star';

test('only the visible Stream Together call may reach a device', () => {
    assert.equal(callMayCapture({ type: 'webview', pageUrl: CALL, requestingUrl: CALL }), true);
    assert.equal(callMayCapture({ type: 'webview', pageUrl: CALL, requestingUrl: 'https://www.twitch.tv' }), true, 'an origin, as checks name it');
    assert.equal(callMayCapture({ type: 'webview', pageUrl: CALL }), true, 'a request naming no frame: the page decides');
});

test('every other page in the dashboard partition is refused', () => {
    const no = (who, why) => assert.equal(callMayCapture(who), false, why);
    no({ type: 'window', pageUrl: 'https://lbcbot.com/dashboards/1', requestingUrl: 'https://lbcbot.com/dashboards/1' }, 'the dashboard itself');
    no({ type: 'window', pageUrl: 'https://www.twitch.tv/somebody', requestingUrl: 'https://www.twitch.tv/somebody' }, 'the Twitch window');
    no({ type: 'webview', pageUrl: 'https://dashboard.twitch.tv/u/somebody/stream-manager' }, 'Backstage');
    no({ type: 'webview', pageUrl: CALL, requestingUrl: 'https://evil.example/cam' }, 'a frame of another origin inside the call');
    no({ type: 'webview', pageUrl: CALL, requestingUrl: CALL, presence: true }, 'the presence-only client');
    no({ type: 'webview', pageUrl: 'https://www.twitch.tv.evil.example/popout' }, 'a look-alike host');
    no({ type: 'webview', pageUrl: 'http://www.twitch.tv/popout/x/guest-star' }, 'plain http');
    no({ type: 'backgroundPage', pageUrl: CALL }, 'not a webview');
    no({ type: '', pageUrl: '' }, 'a destroyed or missing page');
    no({}, 'nothing known');
});

test('DRM playback is not a device', () => {
    assert.equal(DEVICE_PERMISSIONS.has('mediaKeySystem'), false);
    for (const p of ['media', 'audioCapture', 'videoCapture', 'display-capture']) assert.equal(DEVICE_PERMISSIONS.has(p), true, p);
});
