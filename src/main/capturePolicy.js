'use strict';

/**
 * Who in the dashboard partition may use a camera, a microphone or the screen: only the Stream Together call the streamer can see.
 *
 * <p>The dashboards, the Twitch window, sign-in popups and every frame inside them share one partition. Since the VTuber page (VT-9) a
 * Mac grants this app its camera, and that grant is the app's, not one page's: with the partition answering yes to every capture request,
 * a script on any page there (lbcbot.com, a Twitch page, an iframe allowed `camera`) could turn the camera on with nothing asked. So the
 * partition answers yes to capture only for the call: a `<webview>` (the Stream Together card's embed) whose page and requesting frame are
 * both on www.twitch.tv, and never the presence-only client (index.js's rule: a call nobody sees has no devices). Nothing else in the web
 * app asks for a device.
 *
 * <p>Pure: index.js hands in what it read off the WebContents and the request.
 */
const CALL_ORIGIN = 'https://www.twitch.tv';

/** Permissions that switch on a device. ('mediaKeySystem', DRM playback, isn't one: it keeps index.js's presence rule only.) */
const DEVICE_PERMISSIONS = new Set(['media', 'audioCapture', 'videoCapture', 'display-capture']);

const originOf = (url) => {
    try { return new URL(String(url || '')).origin; } catch { return ''; }
};

/**
 * Whether this request may reach a device.
 * @param {{type?: string, pageUrl?: string, requestingUrl?: string, presence?: boolean}} who  the asking WebContents' `getType()` and
 *   `getURL()`, the requesting frame's URL or origin (when the request names one), and whether index.js marked it presence-only
 */
function callMayCapture({ type, pageUrl, requestingUrl, presence } = {}) {
    if (presence || type !== 'webview') return false;
    if (originOf(pageUrl) !== CALL_ORIGIN) return false;
    return !requestingUrl || originOf(requestingUrl) === CALL_ORIGIN;
}

module.exports = { CALL_ORIGIN, DEVICE_PERMISSIONS, callMayCapture, originOf };
