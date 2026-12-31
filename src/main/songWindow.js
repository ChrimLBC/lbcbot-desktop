'use strict';

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The song player's window: the streamer's own browser, as a window with no tabs and a profile of its own.
 *
 * Why not one of this app's windows: OBS takes sound by program. Its Application Audio Capture finds a window by its title and then
 * records everything the window's PROCESS TREE plays, so a window in here would bring all the app's other sound with it, and a tab in
 * the browser already open brings every other tab's. A profile folder of its own makes the browser start a process of its own. And a
 * real browser is where YouTube Premium can be signed in to; the folder keeps that sign-in.
 *
 * Its title is the page's, always the same: "LBCBot Song Player" (the web app's hooks/usePageTitle).
 */

const PROFILE_DIR = 'song-player';

/** Browsers that open a page as a window of its own (`--app`), by their program's name. (Firefox can't, and Opera isn't known to.) */
const CAN = {
    win32: /^(chrome|msedge|brave|vivaldi|chromium)\.exe$/i,
    darwin: /^(Google Chrome|Microsoft Edge|Brave Browser|Vivaldi|Chromium)$/,
    linux: /^(google-chrome(-stable)?|chromium(-browser)?|microsoft-edge(-stable)?|brave-browser(-stable)?|vivaldi(-stable)?)$/,
};

/** Where to look when the default one can't: Edge first on Windows, which always has it. */
function usual(platform, env) {
    if (platform === 'win32') {
        const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
        return ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe']
            .flatMap((tail) => roots.map((root) => path.win32.join(root, tail)));
    }
    if (platform === 'darwin') return ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Vivaldi', 'Chromium'].map((name) => `/Applications/${name}.app/Contents/MacOS/${name}`);
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser', 'vivaldi'];
    return names.flatMap((name) => (env.PATH || '/usr/bin').split(':').map((dir) => path.posix.join(dir, name)));
}

/** The program a system's answer for "what opens https" stands for: on a Mac the answer is the .app. */
const programOf = (platform, at) => (platform === 'darwin' && /\.app\/?$/.test(at)
    ? path.posix.join(at, 'Contents/MacOS', path.posix.basename(at).replace(/\.app$/, '')) : at);

/**
 * The browser to open it in: the default one if it can, else one that's there, else null (the caller opens the page as any link).
 * @param {() => Promise<string>} askDefault the default browser's program, or '' when the system won't say
 */
async function pickBrowser({ platform = process.platform, env = process.env, exists = fs.existsSync, askDefault }) {
    const can = CAN[platform] || CAN.linux;
    const base = platform === 'win32' ? path.win32.basename : path.posix.basename;
    const own = programOf(platform, (await askDefault().catch(() => '')) || '');
    if (own && can.test(base(own)) && exists(own)) return own;
    return usual(platform, env).find((at) => exists(at)) || null;
}

const argsFor = (url, dir, first) => [
    `--app=${url}`,
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // A song starts by itself, and goes on while the window is covered or minimised.
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    // (Only the first time: after that the browser keeps the window's own size and place, and this would overrule it.)
    ...(first ? ['--window-size=440,680'] : []),
];

/**
 * Brings the player's window forward, whatever page it's on (it may be signing in): found by its process, the one with our profile
 * folder that isn't one of the browser's helpers. The folder's name goes in the environment, never in the script.
 */
const FORWARD_WIN = `
$ErrorActionPreference = 'Stop'
Add-Type -Name W -Namespace L -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'
$p = Get-CimInstance Win32_Process -Filter "Name='$($env:LBC_EXE)'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:LBC_DIR) -and -not $_.CommandLine.Contains('--type=') } | Select-Object -First 1
if (-not $p) { exit 3 }
$h = (Get-Process -Id $p.ProcessId).MainWindowHandle
if ($h -eq 0) { exit 3 }
if ([L.W]::IsIconic($h)) { [void][L.W]::ShowWindow($h, 9) }
[void][L.W]::SetForegroundWindow($h)
`;
const FORWARD_MAC = `ObjC.import('AppKit'); function run(a) { const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(a[0])); if (app.isNil()) throw new Error('gone'); app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps); }`;

/** Whether a browser is running on this profile folder, and its process where the system says. */
function runningOn(dir, platform = process.platform) {
    if (platform === 'win32') {
        // (The browser holds this file open for itself alone, and Windows removes it with the browser.)
        try { fs.closeSync(fs.openSync(path.join(dir, 'lockfile'), 'r+')); return null; } catch (e) { return e.code === 'ENOENT' ? null : { pid: null }; }
    }
    // Elsewhere: a link named "<machine>-<process>", left behind by a crash.
    try {
        const pid = Number(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop());
        process.kill(pid, 0);
        return { pid };
    } catch { return null; }
}

const runQuiet = (file, args, env) => new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 8000, env: { ...process.env, ...env } }, (error) => resolve(!error));
});

function bringForward({ dir, pid, program, platform = process.platform, run = runQuiet }) {
    if (platform === 'win32') {
        return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', FORWARD_WIN], { LBC_DIR: dir, LBC_EXE: path.win32.basename(program) });
    }
    if (platform === 'darwin') return run('osascript', ['-l', 'JavaScript', '-e', FORWARD_MAC, String(pid)]);
    return Promise.resolve(false); // (Linux: no one way over X11 and Wayland)
}

/**
 * Opens the song player in its own window, or brings the open one forward: never a second one.
 * @returns {Promise<'opened'|'forward'|'open'|false>} false when no browser here can: open the page as any link
 */
class SongWindow {
    constructor({ userData, askDefault, log = () => {}, platform = process.platform, pick = pickBrowser, running = runningOn, forward = bringForward, start = spawn }) {
        Object.assign(this, { dir: path.join(userData, PROFILE_DIR), askDefault, log, platform, pick, running, forward, start, busy: null });
    }

    /** (A second press while the first is at work is the first's.) */
    open(url) {
        if (!this.busy) this.busy = this.openNow(url).finally(() => { this.busy = null; });
        return this.busy;
    }

    async openNow(url) {
        const program = await this.pick({ platform: this.platform, askDefault: this.askDefault });
        if (!program) return false;
        const on = this.running(this.dir, this.platform);
        if (on) return (await this.forward({ dir: this.dir, pid: on.pid, program, platform: this.platform })) ? 'forward' : 'open';
        const first = !fs.existsSync(this.dir);
        fs.mkdirSync(this.dir, { recursive: true });
        const child = this.start(program, argsFor(url, this.dir, first), { detached: true, stdio: 'ignore' });
        const started = await new Promise((resolve) => {
            child.once('error', (error) => { this.log(`Song player: ${path.basename(program)} didn't start: ${error.message}`); resolve(false); });
            child.once('spawn', () => resolve(true));
        });
        if (!started) return false;
        child.unref(); // (it goes on playing when the app closes)
        return 'opened';
    }
}

module.exports = { SongWindow, pickBrowser, argsFor, runningOn, programOf, PROFILE_DIR };
