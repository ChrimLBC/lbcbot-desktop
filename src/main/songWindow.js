'use strict';

const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The song player's window: the streamer's own browser, as a window with no tabs and a profile of its own.
 *
 * Why not one of this app's windows: OBS takes sound by program. Its Application Audio Capture finds a window by its title and then
 * records everything the window's PROCESS TREE plays, so a window in here would bring all the app's other sound with it, and a tab in
 * the browser already open brings every other tab's. A profile folder of its own makes the browser start a process of its own. And a
 * real browser is where YouTube Premium can be signed in to; the folder keeps that sign-in. (One folder per browser: another one
 * can't read it, so a new default browser starts afresh.)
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

/**
 * The size and place the window was last given, or null for the usual ones. Read from the browser's own settings, which keep them but
 * find them again only for an address without a dot: they're filed under the address, split at its dots.
 * @param {{x: number, y: number, width: number, height: number}[]} areas each screen there is now, without its taskbar
 */
function placeOf(dir, url, areas) {
    try {
        const { hostname, pathname } = new URL(url), kept = JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8')).browser.app_window_placement;
        const at = `${hostname}_${pathname}`.split('.').reduce((o, key) => o[key], kept);
        const [x, y, right, bottom] = [at.left, at.top, at.right, at.bottom].map(Math.round), width = right - x, height = bottom - y;
        // (Its title bar has to be where it can be taken hold of. Windows counts a few unseen pixels round a window as its own.)
        const there = areas.find((a) => Math.min(x + width, a.x + a.width) - Math.max(x, a.x) >= 100 && y >= a.y - 8 && y <= a.y + a.height - 40);
        if (!there || at.maximized || width < 300 || height < 300) return null;
        // (Wider or higher than the screen is now: as big as that, from its corner, or its close button is out of reach.)
        const wide = width > there.width, high = height > there.height;
        return { x: wide ? there.x : x, y: high ? there.y : y, width: wide ? there.width : width, height: high ? there.height : height };
    } catch { return null; }
}

const argsFor = (url, dir, place) => [
    `--app=${url}`,
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // A song starts by itself, and goes on while the window is covered or minimised.
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--window-size=${place ? `${place.width},${place.height}` : '440,680'}`,
    ...(place ? [`--window-position=${place.x},${place.y}`] : []),
];

/**
 * Brings the player's window forward, whatever page it's on (it may be signing in): found by its process, the one with our profile
 * folder that isn't one of the browser's helpers. The folder's name goes in the environment, never in the script. Both fail when that
 * browser has no window: a Mac's goes on running after its last one closes, and on Windows it may still be on its way out.
 */
const FORWARD_WIN = `
$ErrorActionPreference = 'Stop'
Add-Type -Name W -Namespace L -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'
$p = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe' OR Name='brave.exe' OR Name='vivaldi.exe' OR Name='chromium.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:LBC_DIR) -and -not $_.CommandLine.Contains('--type=') } | Select-Object -First 1
if (-not $p) { exit 3 }
$h = (Get-Process -Id $p.ProcessId).MainWindowHandle
if ($h -eq 0) { exit 3 }
if ([L.W]::IsIconic($h)) { [void][L.W]::ShowWindow($h, 9) }
[void][L.W]::SetForegroundWindow($h)
`;
const FORWARD_MAC = `
ObjC.import('AppKit'); ObjC.import('CoreGraphics');
function run(a) {
    const pid = Number(a[0]), all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0)));
    if (!all.some((w) => w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0 && w.kCGWindowBounds.Width > 120 && w.kCGWindowBounds.Height > 120)) throw new Error('no window');
    if (a[1] === 'look') return;
    $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid).activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
}`;

/** The command a process was started with, or '' when there's none by that number. (Without a language, ps spells é as M-CM-).) */
const commandOf = (pid) => { try { return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }); } catch { return ''; } };

/** Whether a browser is running on this profile folder, and its process where the system says. */
function runningOn(dir, platform = process.platform, command = commandOf) {
    if (platform === 'win32') {
        // (The browser holds this file open for itself alone, and Windows removes it with the browser. The next one's is another file.)
        const file = path.join(dir, 'lockfile');
        try { fs.closeSync(fs.openSync(file, 'r+')); return null; } catch (e) { if (e.code === 'ENOENT') return null; }
        try { return { pid: null, file: fs.statSync(file, { bigint: true }).ino }; } catch { return null; }
    }
    // Elsewhere: a link named "<machine>-<process>". One left behind by a crash may name a process that is another program by now.
    try {
        const pid = Number(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop());
        return pid > 0 && command(pid).includes(dir) ? { pid } : null;
    } catch { return null; }
}

const runQuiet = (file, args, env) => new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 8000, env: { ...process.env, ...env } }, (error) => resolve(!error));
});

function bringForward({ dir, pid, platform = process.platform, run = runQuiet }) {
    if (platform === 'win32') {
        const shell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
        return run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', FORWARD_WIN], { LBC_DIR: dir });
    }
    if (platform === 'darwin') return run('osascript', ['-l', 'JavaScript', '-e', FORWARD_MAC, String(pid)]);
    return Promise.resolve(false); // (Linux: no one way over X11 and Wayland)
}

/** The folder a browser keeps its sign-in in, by its program's name. */
const folderOf = (program) => program.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-');

const LOOK_MS = 100;
/** How long a start is watched: until its window's browser has its folder, so that a second press meanwhile starts no second one. */
const START_MS = 10000;
/** How long one that was just closed is waited for (on Windows it holds its folder up to 1.4 s more). */
const CLOSING_MS = 2500;
/** A browser that ends this long with nobody on its folder didn't start. (Edge can start another in its place and end.) */
const GONE_MS = 2000;

/**
 * Opens the song player in its own window, or brings the open one forward.
 * @returns {Promise<'opened'|'forward'|false>} false when no browser here can: open the page as any link
 */
class SongWindow {
    constructor({ userData, askDefault, areas = () => [], log = () => {}, platform = process.platform, pick = pickBrowser, running = runningOn, forward = bringForward, start = spawn, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
        Object.assign(this, { root: path.join(userData, PROFILE_DIR), askDefault, areas, log, platform, pick, running, forward, start, wait, busy: null });
    }

    /** (A second press while the first is at work is the first's.) */
    open(url) {
        if (!this.busy) this.busy = this.openNow(url).finally(() => { this.busy = null; });
        return this.busy;
    }

    async openNow(url) {
        const program = await this.pick({ platform: this.platform, askDefault: this.askDefault });
        if (!program) return false;
        const dir = path.join(this.root, folderOf(program));
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); // (it holds a sign-in)
        // Every browser's folder, not only today's default one's: the player may be open in the one before.
        for (const name of fs.readdirSync(this.root)) {
            const at = path.join(this.root, name), on = this.running(at, this.platform);
            if (on && await this.forward({ dir: at, pid: on.pid, platform: this.platform })) return 'forward';
        }
        // One that runs with no window to bring forward is asked for one the same way: a second start on its folder is handed to it, and ends.
        // (On Windows it's most likely one just closed, on its way out: waited for, or the window's last size isn't written yet.)
        for (let at = 0; this.platform === 'win32' && at < CLOSING_MS && this.running(dir, this.platform); at += LOOK_MS) await this.wait(LOOK_MS);
        let old = this.running(dir, this.platform);
        // (Still there: it was starting, not closing, and its window is up by now.)
        if (old && this.platform === 'win32' && await this.forward({ dir, pid: old.pid, platform: this.platform })) return 'forward';
        const child = this.start(program, argsFor(url, dir, placeOf(dir, url, this.areas())), { detached: true, stdio: 'ignore' });
        let ended = false;
        child.once('exit', () => { ended = true; });
        const started = await new Promise((resolve) => {
            child.once('error', (error) => { this.log(`Song player: ${path.basename(program)} didn't start: ${error.message}`); resolve(false); });
            child.once('spawn', () => resolve(true));
        });
        if (!started) return false;
        child.unref(); // (it goes on playing when the app closes)
        for (let at = 0, gone = 0; at < START_MS; at += LOOK_MS) {
            const on = this.running(dir, this.platform);
            if (!on || on.pid !== old?.pid || on.file !== old?.file) old = null; // (it was on its way out: ours is a start like any other)
            if (old ? ended : on) break;
            if (ended && (gone += LOOK_MS) >= GONE_MS) { this.log(`Song player: ${path.basename(program)} closed at once`); return false; }
            await this.wait(LOOK_MS);
        }
        return 'opened';
    }
}

module.exports = { SongWindow, pickBrowser, argsFor, placeOf, runningOn, programOf, folderOf, FORWARD_MAC, PROFILE_DIR };
