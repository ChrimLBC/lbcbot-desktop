'use strict';

const { isNewer } = require('./updateLaunch');

/**
 * The Mac's updates, notify-only (DP-1, 12-13). The Mac build is ad-hoc signed, and Squirrel.Mac refuses to apply an update to an app
 * that isn't signed with a Developer ID, so nothing is downloaded or installed here. The app reads `mac/latest-mac.yml` (on launch and
 * every 6 h, as the other systems check), and when it names a newer version the pane says so in place, with a Download button that opens
 * this Mac's fixed dmg (macDownloadUrl) in the browser. A feed that names the same or an older version reads as up to date.
 */
const MAC_DOWNLOAD_URLS = {
    arm64: 'https://download.lbcbot.com/mac/LBCBot-arm64.dmg',
    x64: 'https://download.lbcbot.com/mac/LBCBot-x64.dmg',
};
/** This Mac's own dmg: two are built (arm64 and x64; a universal one needs lipo from Xcode's tools), so the app links its own. */
const macDownloadUrl = (arch = process.arch) => MAC_DOWNLOAD_URLS[arch] || MAC_DOWNLOAD_URLS.arm64;

/** The version a latest-mac.yml names (its top-level `version:` line), or null. */
function macFeedVersion(text) {
    const m = /^version:[ \t]*['"]?(\d+\.\d+\.\d+)['"]?[ \t]*$/m.exec(String(text == null ? '' : text));
    return m ? m[1] : null;
}

/** What the pane shows for a feed's text. Pure. */
function macFeedStatus(text, current) {
    const version = macFeedVersion(text);
    if (!version) return { state: 'error', why: 'the feed names no version' };
    return isNewer(version, current) ? { state: 'available', version } : { state: 'current' };
}

/** One read of the feed: { state: available | current | error, version?, why? }. Never throws. */
async function readMacFeed({ url, current, fetchImpl = fetch, timeoutMs = 15000 }) {
    try {
        const res = await fetchImpl(`${url}?noCache=${Date.now()}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error', cache: 'no-store' });
        if (!res.ok) return { state: 'error', why: `the feed answered ${res.status}` };
        return macFeedStatus(await res.text(), current);
    } catch (e) {
        return { state: 'error', why: (e && (e.cause && e.cause.code ? `${e.cause.code} ${e.message}` : e.message)) || String(e) };
    }
}

module.exports = { MAC_DOWNLOAD_URLS, macDownloadUrl, macFeedVersion, macFeedStatus, readMacFeed };
