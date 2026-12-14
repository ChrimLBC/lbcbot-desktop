'use strict';

const fs = require('node:fs');

/**
 * Linux: LBCBot never loads a page without Chromium's sandbox (DP-2b, 12-14).
 *
 * The app's windows load other people's pages (Twitch's sign-in and backstage, a Stream Together call, the dashboards with their
 * emotes), and the sandbox is what keeps a bug that one of them sets off in the page engine away from the user's own files. From 23.10,
 * Ubuntu (`kernel.apparmor_restrict_unprivileged_userns=1`) stops a program from making the user namespaces the sandbox needs unless an
 * AppArmor profile lets that program. The .deb installs one for its own binary (`/opt/LBCBot/lbcbot-desktop`, electron-builder's
 * `apparmor-profile`, the way Chrome and VS Code ship); an AppImage can't (no root, and its mount is `nosuid`), so electron-builder's
 * AppRun starts it with `--no-sandbox` instead, without a word. That start, or any other without the sandbox, gets this notice and
 * nothing else: no window, no page, no network, no updater. It says why and links the .deb, then quits.
 */
const DEB_URL = 'https://download.lbcbot.com/linux/LBCBot.deb';
const RESTRICT_FILE = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

/** True when this kernel keeps user namespaces from programs that no AppArmor profile lets (Ubuntu 23.10 and later). */
function userNamespacesRestricted(read = (f) => fs.readFileSync(f, 'utf8')) {
    try {
        return read(RESTRICT_FILE).trim() === '1';
    } catch {
        return false;
    }
}

/**
 * Whether this start must stop at the notice, and what it says. Pure. Only a packaged Linux copy started without the sandbox; the
 * Windows and Mac builds and a run from source go on as before.
 * @returns null to go on, or { message, detail }
 */
function sandboxOff({ platform, packaged, noSandbox, appImage, restricted }) {
    if (platform !== 'linux' || !packaged || !noSandbox) return null;
    if (appImage && restricted) {
        return {
            message: "LBCBot can't start safely from the AppImage on this system.",
            detail: 'This version of Ubuntu stops apps run from an AppImage from using the sandbox that keeps web pages away from your files, '
                + "and LBCBot doesn't run without it.\n\nInstall LBCBot's .deb instead: it brings the permission the sandbox needs. Download it, "
                + 'open it and choose Install (or run: sudo apt install ./LBCBot.deb).',
        };
    }
    return {
        message: "LBCBot can't start without its sandbox.",
        detail: "It was started with the sandbox turned off (--no-sandbox), or this system doesn't allow it, and LBCBot doesn't load pages "
            + "without it.\n\nStart it without --no-sandbox. On Ubuntu or Debian, LBCBot's .deb brings the permission the sandbox needs.",
    };
}

/** The notice: on the terminal, then a plain dialog from the main process (no window, so no page runs), then quit. */
function showSandboxNotice(why, { app, dialog, shell }) {
    app.disableHardwareAcceleration();
    process.stderr.write(`LBCBot: ${why.message}\n${why.detail}\n`);
    app.whenReady().then(async () => {
        const { response } = await dialog.showMessageBox({
            type: 'warning', title: 'LBCBot', message: why.message, detail: why.detail,
            buttons: ['Download the .deb', 'Close'], defaultId: 0, cancelId: 1, noLink: true,
        });
        if (response === 0) await shell.openExternal(DEB_URL).catch(() => {});
        app.exit(0);
    }, () => app.exit(1)).catch(() => app.exit(1));
}

/** Switches (and Electron's variable) that turn the sandbox off or weaken it; any one counts as starting without it. */
const SANDBOX_OFF_SWITCHES = ['no-sandbox', 'disable-seccomp-filter-sandbox', 'disable-namespace-sandbox', 'no-zygote-sandbox'];
function startedWithoutSandbox({ hasSwitch, argv, env }) {
    return SANDBOX_OFF_SWITCHES.some((s) => hasSwitch(s) || argv.includes(`--${s}`)) || !!env.ELECTRON_DISABLE_SANDBOX;
}

module.exports = { sandboxOff, showSandboxNotice, userNamespacesRestricted, startedWithoutSandbox, SANDBOX_OFF_SWITCHES, DEB_URL, RESTRICT_FILE };
