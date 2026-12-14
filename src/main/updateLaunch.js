'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Updates install the next time the app opens, before its window — never while it closes (UPD-1, 2026-12-13).
 *
 * <h2>Why not on close</h2>
 *
 * electron-updater's `autoInstallOnAppQuit` starts the silent installer as the app quits. Closing the app is exactly
 * when people shut down or restart the PC, and on 12-13 that deleted the app from Chris's PC: 1.3.22 began installing
 * 1.3.23 as he closed it, he clicked Restart nine seconds later, and the reboot killed the installer after the old
 * copy's uninstaller had removed the app folder and before the new files went in. The shortcuts were left pointing at
 * nothing. The installer is fine when nothing interrupts it; the timing was the fault. So nothing installs on close.
 *
 * <h2>What happens instead</h2>
 *
 * When an update finishes downloading, its version is remembered in `userData` (the mark, written atomically). At the
 * next launch, before anything else starts, a remembered version newer than this one gets a small "Updating" window,
 * one check of the feed, and — when the feed still offers that version and its installer is already in the download
 * cache — the same silent install the Restart button runs (it reopens the app by itself). Anything else starts the app
 * normally and says why in the log: the check failed, nothing newer is on the feed, the cached installer is gone (it
 * downloads again in the background, as before), or the feed did not answer within LAUNCH_WAIT_MS (offline).
 *
 * <h2>One attempt per version</h2>
 *
 * The mark goes from `ready` to `trying` before the attempt, and from `trying` to `spent` when it falls back or when
 * the app opens again still on the old version (the install failed, or was killed). A spent version is never marked
 * again, however often its download is reported, so a failing install can't turn into a launch loop: it waits for the
 * Restart button. A newer version gets a fresh mark. A mark that isn't newer than the running app (the install
 * worked, or the user installed by hand) is forgotten.
 */

const MARK_FILE = 'update-pending.json';

/** How long a launch waits on the feed before opening the app anyway. A cached update answers in a second or two. */
const LAUNCH_WAIT_MS = 20000;

const STATES = new Set(['ready', 'trying', 'spent']);

/** [major, minor, patch] for a plain x.y.z, or null. The feed only ever names plain versions. */
function parseVersion(v) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v == null ? '' : v).trim());
    return m ? m.slice(1).map(Number) : null;
}

/** True when `a` is a strictly newer x.y.z than `b`. Anything unparsable is not newer. */
function isNewer(a, b) {
    const x = parseVersion(a);
    const y = parseVersion(b);
    if (!x || !y) return false;
    for (let i = 0; i < 3; i += 1) {
        if (x[i] !== y[i]) return x[i] > y[i];
    }
    return false;
}

/**
 * What this launch does with the mark. Pure.
 *   start   — nothing to do (no mark, or a spent one);
 *   forget  — the mark is not newer than this app (installed, or stale): delete it;
 *   spend   — the last launch tried and the app is still old: no second try, the button stays;
 *   install — try once.
 */
function decideLaunch(mark, current) {
    if (!mark) return { action: 'start' };
    if (!isNewer(mark.version, current)) {
        return { action: 'forget', why: `the remembered update ${mark.version} is not newer than this version (${current})` };
    }
    if (mark.state === 'ready') return { action: 'install', version: mark.version };
    if (mark.state === 'trying') {
        return {
            action: 'spend',
            version: mark.version,
            why: `installing ${mark.version} at the last launch didn't finish, so it isn't tried again at launch`,
        };
    }
    return { action: 'start', version: mark.version };
}

/**
 * The mark after an update finished downloading. Pure. A version already tried (trying or spent) keeps its mark, so
 * its next download report never arms another launch attempt; a newer version than the running app gets `ready`.
 * Returns { mark, write, atLaunch }: atLaunch says whether the next launch will install it (the pane's wording).
 */
function markOnDownloaded(mark, version, current) {
    if (!isNewer(version, current)) return { mark, write: false, atLaunch: false };
    if (mark && mark.version === version && mark.state !== 'ready') return { mark, write: false, atLaunch: false };
    return { mark: { version, state: 'ready' }, write: true, atLaunch: true };
}

/**
 * The mark in `dir` (the app's userData). Read: the mark, or null when there is none or it is unreadable (an unreadable
 * one is treated as none: the worst case is one update waiting for the button). Written to a temporary file and
 * renamed over, so a power cut leaves the old mark or the new one, never half of one.
 */
function markStore(dir) {
    const file = path.join(dir, MARK_FILE);
    return {
        file,
        exists: () => fs.existsSync(file),
        read() {
            try {
                const m = JSON.parse(fs.readFileSync(file, 'utf8'));
                return m && typeof m.version === 'string' && STATES.has(m.state) ? { version: m.version, state: m.state } : null;
            } catch (_) {
                return null;
            }
        },
        write(mark) {
            const tmp = `${file}.${process.pid}.tmp`;
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify({ version: mark.version, state: mark.state }), 'utf8');
            fs.renameSync(tmp, file);
        },
        clear() {
            try { fs.unlinkSync(file); } catch (_) { /* already gone */ }
        },
    };
}

/**
 * What electron-updater's download cache holds: { sha512, size } of the installer in its `pending` folder, or null.
 * Read the way electron-updater reads it (update-info.json names the file and its sha512); electron-updater then
 * re-hashes the file itself before serving it as downloaded.
 */
async function readPendingCache(pendingDir) {
    try {
        const info = JSON.parse(await fs.promises.readFile(path.join(pendingDir, 'update-info.json'), 'utf8'));
        if (!info || typeof info.fileName !== 'string' || !info.fileName || path.basename(info.fileName) !== info.fileName) return null;
        const st = await fs.promises.stat(path.join(pendingDir, info.fileName));
        return { sha512: info.sha512, size: st.size };
    } catch (_) {
        return null;
    }
}

/**
 * The installer's sha512 and size as the feed names them. Linux's feed names the AppImage and the .deb (DP-2b), so the file is
 * picked by its kind, never by its place in the list.
 */
const INSTALLER_EXT = { linux: '.AppImage', win32: '.exe' };
function feedFile(info, platform = process.platform) {
    const files = (info && Array.isArray(info.files)) ? info.files : [];
    const ext = INSTALLER_EXT[platform];
    const f = (ext && files.find((x) => x && String(x.url || '').endsWith(ext))) || files[0] || {};
    return { sha512: f.sha512 || (info && info.sha512) || null, size: typeof f.size === 'number' ? f.size : null };
}

/**
 * One check of the feed, waiting for `version` to be reported downloaded straight from the cache.
 * Resolves { ok: true } to install, or { ok: false, why, downloading } to start normally (`downloading`: a download
 * began anyway and carries on in the background). `updater` is electron-updater's autoUpdater (autoDownload off).
 */
function waitForCached({ updater, version, cache, timeoutMs }) {
    return new Promise((resolve) => {
        let done = false;
        const on = {};
        const finish = (out) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            for (const [ev, fn] of Object.entries(on)) updater.removeListener(ev, fn);
            resolve(out);
        };
        const fail = (why, downloading = false) => finish({ ok: false, why, downloading });
        on.error = (e) => fail(`the check failed (${(e && e.message) || e})`);
        on['update-not-available'] = (info) => fail(`the feed offers nothing newer (${(info && info.version) || 'no version'})`);
        on['update-available'] = async (info) => {
            if (!info || info.version !== version) {
                fail(`the feed offers ${(info && info.version) || 'another version'} now, not ${version}; it downloads in the background`);
                return;
            }
            const want = feedFile(info);
            let have = null;
            try { have = await cache(); } catch (_) { have = null; }
            if (done) return;
            if (!have || !want.sha512 || have.sha512 !== want.sha512 || (want.size != null && have.size !== want.size)) {
                fail(`the downloaded copy of ${version} is gone; it downloads again in the background`);
                return;
            }
            Promise.resolve(updater.downloadUpdate()).catch((e) => fail(`the cached copy failed its check (${(e && e.message) || e})`));
        };
        on['download-progress'] = () => fail(`the cached copy of ${version} didn't pass its check; it downloads again in the background`, true);
        on['update-downloaded'] = (info) => {
            if (info && info.version === version) finish({ ok: true });
            else fail(`a different version was downloaded (${(info && info.version) || 'unknown'})`, false);
        };
        for (const [ev, fn] of Object.entries(on)) updater.on(ev, fn);
        const timer = setTimeout(() => fail(`no answer from the update server in ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
        Promise.resolve()
            .then(() => updater.checkForUpdates())
            .catch((e) => fail(`the check failed (${(e && e.message) || e})`));
    });
}

/**
 * The launch decision, carried out. Returns { install: true } once the install has been started (the app is quitting),
 * { install: false, quit: true } when the installer is running already (this copy must leave), or
 * { install: false, why?, downloading? } to open the app normally.
 *
 * deps: marks (markStore), current (app version), updater, cache() → readPendingCache result, timeoutMs, log,
 *       onUpdating(version) (shows the window), installerRunning() (async), install() (quitAndInstall(true, true): silent, reopens).
 */
async function launchUpdate(deps) {
    const { marks, current, log } = deps;
    const mark = marks.read();
    if (!mark) {
        if (marks.exists()) marks.clear();
        return { install: false };
    }
    const d = decideLaunch(mark, current);
    if (d.action === 'forget') {
        marks.clear();
        log(`Update: forgot ${d.why}.`);
        return { install: false };
    }
    if (d.action === 'spend') {
        // Opened while the silent install runs (the old copy is gone, nothing on screen): this copy leaves at once and
        // the mark stays, since the installer reopens LBCBot itself. Opening now would run on files being replaced.
        if (deps.installerRunning && await deps.installerRunning()) {
            log(`Update: ${d.version} is installing now; LBCBot reopens by itself after it.`);
            return { install: false, quit: true };
        }
        marks.write({ version: d.version, state: 'spent' });
        log(`Update: ${d.why}. Settings → Restart to update installs it.`);
        return { install: false, why: d.why };
    }
    if (d.action !== 'install') return { install: false };

    // The one attempt is spent before it starts: a crash, a kill or a failed install all leave `trying`, which the next
    // launch turns into `spent`.
    marks.write({ version: d.version, state: 'trying' });
    if (deps.onUpdating) deps.onUpdating(d.version);
    log(`Update: installing ${d.version} before opening.`);
    const waited = await waitForCached({
        updater: deps.updater, version: d.version, cache: deps.cache, timeoutMs: deps.timeoutMs || LAUNCH_WAIT_MS,
    });
    // install() answers false when it can't start one (the app is already quitting, or no installer is in hand): then
    // the app opens, since nothing else will.
    const out = waited.ok && deps.install() === false ? { ok: false, why: 'the installer could not be started' } : waited;
    if (out.ok) return { install: true };
    // (Not fatal: left at `trying`, the next launch spends it the same way.)
    try { marks.write({ version: d.version, state: 'spent' }); } catch (e) { log(`Update: could not note ${d.version} as tried: ${e.message}`); }
    log(`Update: opened without installing ${d.version}: ${out.why}. Settings → Restart to update installs it.`);
    return { install: false, why: out.why, downloading: out.downloading };
}

module.exports = {
    MARK_FILE, LAUNCH_WAIT_MS,
    parseVersion, isNewer, decideLaunch, markOnDownloaded, markStore, readPendingCache, feedFile, waitForCached, launchUpdate,
};
