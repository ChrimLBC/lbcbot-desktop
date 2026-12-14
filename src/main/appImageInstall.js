'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Linux (DP-1, 12-13): an update replaces the AppImage file the app runs from, and a close, a kill or a power cut part-way must leave the
 * old file working (UPD-1's promise).
 *
 * electron-updater's own AppImage install deletes the running file first and then `mv`s the download over it. When its cache
 * (~/.cache) and the AppImage (~/Applications, ~/Downloads) sit on different filesystems, `mv` is a copy and a delete: a kill in between
 * leaves no app at all, or half of one. So that install is never used. Here the download is copied beside the AppImage under a hidden
 * name, checked against the sha512 electron-updater verified the download by, synced to disk, and renamed over the AppImage in one step:
 * rename(2) within one folder is atomic, so the path names the old file or the new one, never neither and never part of one. The running
 * app keeps the old file's inode mounted until it exits. A temporary file a kill left behind is removed by the next swap.
 */

const tempPrefix = (target) => `.${path.basename(target)}.update-`;

function sha512Of(file) {
    const h = crypto.createHash('sha512');
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
        for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
    } finally {
        fs.closeSync(fd);
    }
    return h.digest('base64');
}

/**
 * Where an update can go: the running AppImage, when it's an absolute path to a file in a folder this user can write (the rename needs
 * the folder, not the file). Otherwise { target: null, why } and this copy doesn't update itself.
 */
function appImageTarget(appImage) {
    if (!appImage || !path.isAbsolute(appImage)) return { target: null, why: 'it is not running from an AppImage file' };
    try {
        if (!fs.statSync(appImage).isFile()) return { target: null, why: 'its AppImage is not a file' };
        fs.accessSync(path.dirname(appImage), fs.constants.W_OK);
    } catch (e) {
        return { target: null, why: `its AppImage's folder can't be written (${e.code || e.message})` };
    }
    return { target: appImage };
}

/** The sha512 electron-updater recorded for the download it verified (update-info.json beside it in its pending folder), or null. */
function pendingSha512(installer) {
    try {
        const info = JSON.parse(fs.readFileSync(path.join(path.dirname(installer), 'update-info.json'), 'utf8'));
        return info && info.fileName === path.basename(installer) && typeof info.sha512 === 'string' ? info.sha512 : null;
    } catch (_) {
        return null;
    }
}

/** Copy, check, sync, rename over. Throws with the old AppImage untouched and no temporary file left. */
function swapAppImage({ installer, target, sha512, pid = process.pid }) {
    if (!sha512) throw new Error('no sha512 to check the update against');
    const dir = path.dirname(target);
    const prefix = tempPrefix(target);
    for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(prefix)) {
            try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* gone, or not ours to remove */ }
        }
    }
    const tmp = path.join(dir, `${prefix}${pid}`);
    try {
        fs.copyFileSync(installer, tmp);
        if (sha512Of(tmp) !== sha512) throw new Error('the copied update does not match its sha512');
        // The old file's permissions, and always runnable by its owner.
        fs.chmodSync(tmp, (fs.statSync(target).mode & 0o777) | 0o700);
        const fd = fs.openSync(tmp, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, target);
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch (_) { /* never made */ }
        throw e;
    }
    // The folder's entry too, so the rename itself survives a power cut.
    try {
        const d = fs.openSync(dir, 'r');
        try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
    } catch (_) { /* some filesystems refuse a folder's fsync; the rename is still atomic */ }
}

/**
 * Starts the new AppImage once this process has gone (at most 30 s: a copy still running then is left alone rather than doubled). Its own
 * AppRun sets APPDIR and APPIMAGE again, so this copy's are dropped.
 */
const RELAUNCH = 'i=0; while kill -0 "$2" 2>/dev/null; do i=$((i+1)); [ "$i" -gt 300 ] && exit 1; sleep 0.1; done; exec "$1"';

function relaunchAfterExit(target, { pid = process.pid, env = process.env, spawnImpl = spawn } = {}) {
    const clean = { ...env };
    for (const k of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD']) delete clean[k];
    const child = spawnImpl('/bin/sh', ['-c', RELAUNCH, 'lbcbot-relaunch', target, String(pid)], { detached: true, stdio: 'ignore', env: clean });
    child.unref();
    return child;
}

/**
 * The Linux install: swap the verified download into place, start it once this copy has quit, quit. False (and nothing changed) when it
 * can't: the app then opens or stays as it is, and says why in the log.
 */
function installAppImage({ installer, target, log, quit, relaunch = relaunchAfterExit }) {
    if (!installer || !target) return false;
    try {
        swapAppImage({ installer, target, sha512: pendingSha512(installer) });
    } catch (e) {
        log(`Update: could not replace ${target}: ${e.message}`);
        return false;
    }
    relaunch(target);
    quit();
    return true;
}

module.exports = { appImageTarget, pendingSha512, swapAppImage, relaunchAfterExit, installAppImage, sha512Of, tempPrefix, RELAUNCH };
