'use strict';

const { app } = require('electron');
const { markOnDownloaded } = require('./updateLaunch');

/**
 * In-app updates, so an installed copy is not frozen at whatever version it was downloaded as.
 *
 * <h2>How it resolves a new version</h2>
 *
 * electron-builder writes a `latest.yml` next to the installer at build time — version, file name, size and
 * sha512 — and the release workflow puts it on download.lbcbot.com (Cloudflare R2, see FEED_URL). electron-updater
 * fetches that file, compares its version to this app's, and downloads the installer only if it is higher. The checksum in
 * `latest.yml` is verified before anything is run, which is the only integrity check an unsigned build gets.
 *
 * <p><b>`latest.yml` is not optional and is easy to leave behind.</b> Publishing only the `.exe` — which the
 * release workflow did at first — produces releases that look complete and are undiscoverable to every installed
 * copy: the updater 404s on the metadata and reports "no update available" forever. The workflow uploads both.
 *
 * <h2>Why the version has to come from the tag</h2>
 *
 * The comparison is against the version compiled into the app from `package.json`. Tagging `v1.0.1` without
 * bumping `package.json` ships an app that still calls itself 1.0.0, so it compares 1.0.0 to 1.0.0 and stays
 * put — a release that exists on GitHub and reaches nobody. That is exactly what happened to v1.0.1, so the
 * workflow now writes the tag's version into `package.json` before building and the two cannot drift.
 *
 * <h2>Windows only, for now</h2>
 *
 * NSIS updates work unsigned: SmartScreen warns on the downloaded installer the same way it warns on the first
 * one, and the user can proceed. macOS is different in kind — Squirrel.Mac refuses to apply an update to an app
 * that is not code-signed, so a mac build cannot self-update until there is a Developer ID certificate. Rather
 * than fail obscurely there, this stays off anywhere but Windows and says so.
 *
 * <h2>Nothing installs itself mid-stream, or while the app closes</h2>
 *
 * The download is automatic, the restart is not. This app is run while live — a self-restarting dashboard
 * closing the window a streamer is reading is worse than being a version behind for an hour. The renderer gets
 * "ready" and shows a Restart button; otherwise the update installs the next time the app OPENS, before its window
 * (updateLaunch.js). Never as it closes: that is when people shut the PC down, and a shutdown that kills the installer
 * half way deletes the app (Chris's PC, 2026-12-13).
 */

/**
 * Where the updater reads `latest.yml`: the bucket `lbcbot-downloads` on Cloudflare R2, served at download.lbcbot.com
 * (since v1.3.24, close-source CS-2; the source is private, so GitHub's release files are not reachable). The workflow
 * (`tools/r2-feed.js`) puts each version's installer and blockmap under `win/<version>/`, which never change, and
 * `win/latest.yml` (no-cache) last, naming `<version>/LBCBot-Setup.exe`, so the feed never points at a file that is
 * not there yet. The newest five version folders are kept, which also keeps the old blockmap a differential download
 * reads (electron-updater swaps the version in the file's URL to find it).
 *
 * <p>A generic feed, not the `github` provider: that one loads the HTML page `releases/latest` first, and that page
 * 504'd for a whole afternoon (2026-11-27) while the release files downloaded fine.
 */
const FEED_URL = 'https://download.lbcbot.com/win';

/**
 * The one short line the pane shows for a failed check. The full error goes to the log; the pane only needs to say
 * it is not the user's fault and that trying later works. Anything that looks like the network or the download
 * server being down names the server, since that is the only thing the user could check.
 */
function friendlyUpdateError(error) {
    const text = String((error && (error.code || '') + ' ' + (error.message || '')) || error || '');
    const network = /\b(5\d\d|429)\b|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|net::ERR_|timed? ?out|Gateway/i;
    return network.test(text)
        ? "Couldn't reach download.lbcbot.com to check for updates. Try again in a few minutes."
        : "Couldn't check for updates. Try again later.";
}

/**
 * The settings every use of electron-updater here shares (the launch install and the running app's checks).
 * `autoInstallOnAppQuit` is OFF: nothing installs while the app closes, for any reason — the user, a shutdown, a log
 * off (see the header and updateLaunch.js). electron-updater reads it both when a download finishes (to add its quit
 * hook at all) and again at quit, so false here means its hook never runs an installer. The feed is FEED_URL and
 * nothing else: no environment variable or setting can point a release build at another server.
 */
function configureUpdater(autoUpdater, { autoDownload, log }) {
    autoUpdater.setFeedURL({ provider: 'generic', url: FEED_URL });
    autoUpdater.autoDownload = autoDownload;
    autoUpdater.autoInstallOnAppQuit = false;
    const say = log || (() => {});
    autoUpdater.logger = { info: (m) => say(`Update: ${m}`), warn: (m) => say(`Update: ${m}`), error: (m) => say(`Update error: ${m}`), debug: () => {} };
    return autoUpdater;
}

/** Six hours. Long enough to be invisible, short enough that a fix lands the same stream day. */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

class Updater {
    /**
     * @param onLog    line logger, shared with the rest of the app
     * @param onStatus called with { state, version?, percent?, error? } — the renderer's whole view of this
     */
    constructor({ onLog, onStatus, marks }) {
        this.log = onLog || (() => {});
        // The next launch's install mark (updateLaunch.markStore over userData).
        this.marks = marks || null;
        this.emit = onStatus || (() => {});
        this.timer = null;
        this.updater = null;
        // Last status, so a renderer that mounts after the check finished still learns about a ready update.
        this.status = { state: 'idle', currentVersion: app.getVersion() };
    }

    /** True when updates can actually be applied here — see the Windows-only note above. */
    static get supported() {
        return process.platform === 'win32' && app.isPackaged;
    }

    setStatus(status) {
        this.status = { ...status, currentVersion: app.getVersion() };
        this.emit(this.status);
    }

    /**
     * @param autoUpdater electron-updater's, when the launch install already loaded it
     * @param downloading the version the launch's own check left downloading: it reports here when done, so no check now
     */
    start({ autoUpdater: given = null, downloading = null } = {}) {
        if (!Updater.supported) {
            // Two genuinely different reasons, and the difference matters to anyone reading the log: a dev run is
            // expected to say this, a mac build is a limitation worth knowing about.
            this.setStatus({
                state: 'unsupported',
                reason: app.isPackaged
                    ? 'Automatic updates need a code-signed build on this platform. Download the latest version '
                        + 'from the website instead.'
                    : 'Running from source — updates only apply to an installed copy.',
            });
            return;
        }

        // Required lazily so a dev run with no electron-updater installed still starts, and so the module is not
        // loaded at all on platforms that cannot use it.
        // eslint-disable-next-line global-require
        const autoUpdater = given || require('electron-updater').autoUpdater;
        this.updater = autoUpdater;
        configureUpdater(autoUpdater, { autoDownload: true, log: this.log });

        autoUpdater.on('checking-for-update', () => this.setStatus({ state: 'checking' }));
        autoUpdater.on('update-not-available', () => this.setStatus({ state: 'current' }));
        autoUpdater.on('update-available', (info) => {
            this.log(`Update ${info.version} available — downloading.`);
            this.setStatus({ state: 'downloading', version: info.version, percent: 0 });
        });
        autoUpdater.on('download-progress', (p) => this.setStatus({
            state: 'downloading',
            version: this.status.version,
            percent: Math.round(p.percent || 0),
        }));
        autoUpdater.on('update-downloaded', (info) => {
            // Remembered for the next launch, which installs it before the window (updateLaunch.js) — unless that
            // launch already tried this version once: then it waits for the button.
            let atLaunch = false;
            try {
                const r = markOnDownloaded(this.marks && this.marks.read(), info.version, app.getVersion());
                if (r.write && this.marks) this.marks.write(r.mark);
                atLaunch = r.atLaunch && !!this.marks;
            } catch (error) {
                this.log(`Update: could not remember ${info.version} for the next launch: ${error.message}`);
            }
            this.log(`Update ${info.version} is ready — it installs ${atLaunch ? 'the next time LBCBot opens, or ' : ''}when you click Restart to update.`);
            this.setStatus({ state: 'ready', version: info.version, atLaunch });
        });
        autoUpdater.on('error', (error) => {
            // Never fatal and never a dialog: a failed check is not the user's problem and the app works fine
            // without it. It goes in the log and the pane, and the next check tries again.
            this.log(`Could not check for updates: ${(error && error.message) || error}`);
            this.setStatus({ state: 'error', error: friendlyUpdateError(error) });
        });

        if (downloading) this.setStatus({ state: 'downloading', version: downloading, percent: 0 });
        else this.check();
        this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
    }

    check() {
        if (!this.updater) return;
        // An already-downloaded update has nothing left to check for, and re-checking would reset the pane from
        // "ready to restart" back to "checking" for no reason.
        if (this.status.state === 'ready' || this.status.state === 'downloading') return;
        this.updater.checkForUpdates().catch(() => { /* reported through the error event above */ });
    }

    /** Apply a downloaded update now. No-op unless one is actually ready — quitAndInstall would just quit. */
    restartAndInstall() {
        if (!this.updater || this.status.state !== 'ready') {
            return { ok: false, error: 'No update is ready yet.' };
        }
        // Silent, and the app reopens by itself after it (--updated /S --force-run): the assisted installer's pages
        // would stall every update on "Next >" (UPD-1, 12-13). The pane says so in place before the app goes.
        this.setStatus({ state: 'installing', version: this.status.version });
        setImmediate(() => this.updater.quitAndInstall(true, true));
        return { ok: true };
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = { Updater, friendlyUpdateError, configureUpdater, FEED_URL };
