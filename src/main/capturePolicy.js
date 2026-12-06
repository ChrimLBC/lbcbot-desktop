'use strict';

/**
 * Who in the dashboard partition may use a camera, a microphone or the screen: only the Stream Together call, and only once the person at
 * this computer has said yes to it.
 *
 * <p>The dashboards, the Twitch window, sign-in popups and every frame inside them share one partition. Since the VTuber page (VT-9) a
 * Mac grants this app its camera, and that grant is the app's, not one page's: with the partition answering yes to every capture request,
 * a script on any page there (lbcbot.com, a Twitch page, an iframe allowed `camera`) could turn the camera on with nothing asked.
 *
 * <p>So three locks, each one main's:
 * <ul>
 *   <li><b>What asks.</b> A `<webview>` (the Stream Together card's embed) whose page is the call itself
 *       (`https://www.twitch.tv/popout/<login>/guest-star`) and whose requesting frame is on www.twitch.tv too; never the presence-only
 *       client (index.js's rule: a call nobody sees has no devices), never a dashboard, the Twitch window or another Twitch page.</li>
 *   <li><b>Where webviews go.</b> The page hosting a webview chooses its partition, preload and preferences, so a script on lbcbot.com
 *       could otherwise make one in a partition with no rules at all. {@link guardWebview} pins every one to the dashboard partition, takes
 *       away anything that would give it more than a page has, and lets it start only on Twitch.</li>
 *   <li><b>The person says yes.</b> The page hosting the call can script it (an embedder always can), so the first two can't tell the
 *       card's call from one a script on lbcbot.com made. index.js asks in a box of its own, naming the channel, the first time each
 *       call wants its camera or microphone, and keeps the answer until that webview loads another page or channel. A screen is shared
 *       only from the picker, every time.</li>
 * </ul>
 *
 * <p>Pure: index.js hands in what it read off the WebContents and the request.
 */
const CALL_ORIGIN = 'https://www.twitch.tv';

/** The call's own page (the web app's guestStarBridge `popoutUrl`), for a channel whose login is a real Twitch login. */
const CALL_PATH = /^\/popout\/([A-Za-z0-9_]{1,25})\/guest-star\/?$/;

/** Marks a presence-only call client (the web app's guestStarBridge `PRESENCE_MARKER`). */
const PRESENCE_MARKER = /[?&]lbcbot=presence(?:[&#]|$)/;

/** Where the web app's webviews start: the call and presence clients (www) and Backstage and the raid chat (dashboard). */
const WEBVIEW_HOSTS = new Set(['www.twitch.tv', 'dashboard.twitch.tv']);

/** Permissions that switch on a device. ('mediaKeySystem', DRM playback, isn't one: it keeps index.js's presence rule only.) */
const DEVICE_PERMISSIONS = new Set(['media', 'audioCapture', 'videoCapture', 'display-capture']);

const parse = (url) => {
    try { return new URL(String(url || '')); } catch { return null; }
};
const originOf = (url) => { const u = parse(url); return u ? u.origin : ''; };

/** The channel whose call this address is (www.twitch.tv's guest-star popout, unmarked), or '' when it isn't the call's page. */
function callLogin(url) {
    const u = parse(url);
    const m = u && u.origin === CALL_ORIGIN && !PRESENCE_MARKER.test(u.search) ? CALL_PATH.exec(u.pathname) : null;
    return m ? m[1].toLowerCase() : '';
}
const isCallPage = (url) => callLogin(url) !== '';

/**
 * Whether this request may go on to ask the person (it reaches a device only once they say yes).
 * @param {{type?: string, pageUrl?: string, requesting?: string[], presence?: boolean}} who  the asking WebContents' `getType()` and
 *   `getURL()`, every frame URL or origin the request names (each must be on www.twitch.tv: a subframe's `requestingUrl` and its
 *   `securityOrigin` are both checked), and whether index.js marked it presence-only
 */
function callMayCapture({ type, pageUrl, requesting = [], presence } = {}) {
    if (presence || type !== 'webview' || !isCallPage(pageUrl)) return false;
    return requesting.filter(Boolean).every((url) => originOf(url) === CALL_ORIGIN);
}

/** Whether a webview may start here: https on a Twitch host the web app embeds. */
function webviewMayLoad(src) {
    const u = parse(src);
    return !!u && u.protocol === 'https:' && WEBVIEW_HOSTS.has(u.host);
}

/**
 * Where a webview may be sent once it exists (index.js wraps each guest's `loadURL`, which a page's `src =` goes through too): any https
 * page, as Twitch's own links go, or blank; never file://, chrome:// or view-source:, whose pages a host could read back.
 */
function guestMayLoad(url) {
    const u = parse(url);
    return !!u && (u.protocol === 'https:' || u.href === 'about:blank');
}

/** Permissions no dashboard needs that any frame would get with nothing asked: the clipboard's contents, this computer's location, raw MIDI. */
const REFUSED_PERMISSIONS = new Set(['clipboard-read', 'geolocation', 'midiSysex']);

/**
 * Whether a permission that isn't a device's may be granted. `openExternal` (an address in a scheme the system hands to whichever app
 * claims it) only for an email link in our own page's top frame: otherwise a frame inside a Twitch page, an ad say, could start any
 * handler on this computer with no click and no prompt, where Chrome itself asks.
 * @param {{mainFrame?: boolean, ours?: boolean, externalURL?: string}} asked  whether the request came from a top frame, whether that frame
 *   is our site (index.js's onOurSite), and the address to hand over
 */
function otherMayUse(permission, { mainFrame, ours, externalURL } = {}) {
    if (permission === 'openExternal') return !!mainFrame && !!ours && /^mailto:/i.test(String(externalURL || ''));
    return !REFUSED_PERMISSIONS.has(permission);
}

/**
 * Makes a webview about to attach safe, in place, before it exists (index.js calls it from `will-attach-webview`): the dashboard partition
 * whatever the page asked for, no preload, no Node, isolated, sandboxed, web security on, no webviews of its own and no extra Blink
 * features. Everything else the page set (`allowpopups`, `backgroundThrottling`) is kept.
 * @returns {boolean} false when it must not attach at all (its first address isn't one the web app embeds)
 */
function guardWebview(webPreferences, params, partition) {
    delete webPreferences.preload;
    delete webPreferences.preloadURL;
    if (params) delete params.preload;
    Object.assign(webPreferences, {
        partition,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        experimentalFeatures: false,
    });
    delete webPreferences.enableBlinkFeatures;
    if (params) params.partition = partition;
    return webviewMayLoad(params && params.src);
}

module.exports = {
    CALL_ORIGIN, DEVICE_PERMISSIONS, PRESENCE_MARKER, REFUSED_PERMISSIONS,
    callLogin, callMayCapture, guardWebview, guestMayLoad, isCallPage, originOf, otherMayUse, webviewMayLoad,
};
