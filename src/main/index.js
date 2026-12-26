'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell, screen, session, desktopCapturer, systemPreferences, globalShortcut, webContents, MessageChannelMain, powerSaveBlocker, Tray, Menu, nativeImage } = require('electron');
const path = require('node:path');
const { execFile } = require('node:child_process');
const store = require('./store');
const sites = require('./sites');
const { LbcBot } = require('./lbcbot');
const { ObsBridge } = require('./obs');
const { ObsConnections } = require('./obsconnections');
const obsDiscovery = require('./obsdiscovery');
const { GreenSplitBridge, parseConnectionUrl } = require('./greensplit');
const { MAX_ACCOUNTS } = require('./accounts');
const { routeDeviceCommand } = require('./devicecontrol');
const { Updater, configureUpdater, updateMode } = require('./updater');
const { installAppImage } = require('./appImageInstall');
const { macDownloadUrl } = require('./macFeed');
const { launchUpdate, markStore, readPendingCache } = require('./updateLaunch');
const { applyTwitchPasskeyPolicy } = require('./twitchPasskeys');
const { keepChatOnRaid } = require('./raidChat');
const { Vtuber, followingOf } = require('./vtuber');
const { SoundPresets, SoundHelper } = require('./sound');
const { RECORD_DIR } = require('./vtuberRecord');
const { VtuberCapture, CAPTURE_DIR, cleanCardStart, fromPage, cleanPrefs, prefsOut } = require('./vtuberCapture');
const { CaptureReport } = require('./vtuberCaptureReport');
const { readNvencSessions, nvencBudget, NVENC_LIMIT, localObsStats } = require('./vtuberCaptureGiveWay');
const { MOVES, MOVES_ID } = require('./vtuberCaptureMoves');
const { addPhoneVideo, removePhoneVideo, lastSession, sweepParts } = require('./vtuberCapturePhone');
const {
    DEVICE_PERMISSIONS, PRESENCE_MARKER, callLogin, callMayCapture, guardWebview, guestMayLoad, otherMayUse,
} = require('./capturePolicy');

/*
 * Dev only: run from source beside an installed copy without touching it. A different Electron binary reading the
 * installed app's keychain item ("LBCBot Safe Storage") raises a macOS keychain prompt, so a source run can take its
 * own name — which names its own keychain item — and its own data folder. Must run before 'ready' (the keychain name is
 * read then). A packaged build ignores both, like LBCBOT_API_URL.
 */
if (!app.isPackaged && process.env.LBCBOT_DEV_APP_NAME) {
    app.setName(process.env.LBCBOT_DEV_APP_NAME);
    if (process.env.LBCBOT_DEV_USER_DATA) {
        app.setPath('userData', process.env.LBCBOT_DEV_USER_DATA);
    }
}

/*
 * Test only, from source (a packaged build ignores all three): the VTuber page's checks (tools/vtuber-check.js) run the app with no window on
 * screen and a video FILE as the camera, Chromium's fake device, so no check ever turns on a real camera. LBCBOT_TEST_FOLLOWING names the
 * overlays that follow (no account needed). With no window, the mood shortcuts are held in the app, never taken from the system
 * (testShortcuts below). Read before 'ready': Chromium's switches take effect only then.
 */
const TEST = !app.isPackaged ? {
    camera: process.env.LBCBOT_TEST_CAMERA || '',
    hidden: process.env.LBCBOT_TEST_HIDDEN === '1',
    following: process.env.LBCBOT_TEST_FOLLOWING || '',
    // (The Capture card's checks: this many of Chromium's pattern cameras, 0 to 8, and no file camera.)
    fakeCameras: /^[0-8]$/.test(process.env.LBCBOT_TEST_FAKE_CAMERAS || '') ? Number(process.env.LBCBOT_TEST_FAKE_CAMERAS) : null,
} : { camera: '', hidden: false, following: '', fakeCameras: null };
if (TEST.camera) {
    app.commandLine.appendSwitch('use-fake-device-for-media-stream');
    app.commandLine.appendSwitch('use-file-for-fake-video-capture', TEST.camera);
} else if (TEST.fakeCameras !== null) {
    app.commandLine.appendSwitch('use-fake-device-for-media-stream', `device-count=${TEST.fakeCameras}`);
}

/**
 * A VTuber test run (VT-25c: his clips through his own app, on his PC): `--lbcbot-vtuber-test-run=<seconds>`, honoured only beside Chromium's
 * fake camera playing a video file (`--use-fake-device-for-media-stream --use-file-for-fake-video-capture=<file>`), so a test run never
 * opens a real camera; `<seconds>` 5 to 120 (what a record holds). The VTuber page starts as its Start button does, with the saved settings; `<seconds>` after its first frame it saves
 * the last 2 minutes, stops and quits, writing what happened to vtuber-records/test-run.json. Without all three it does nothing.
 */
const TEST_RUN = (() => {
    const value = app.commandLine.getSwitchValue('lbcbot-vtuber-test-run');
    const seconds = Number(value);
    if (!value || !Number.isInteger(seconds) || seconds < 5 || seconds > 120) return null;
    if (!app.commandLine.hasSwitch('use-fake-device-for-media-stream') || !app.commandLine.getSwitchValue('use-file-for-fake-video-capture')) return null;
    return { seconds };
})();

/**
 * A session nothing has given rules to refuses every device and what otherMayUse refuses (Electron's own default is yes). The default session and the dashboard
 * partition get theirs on 'ready' (applyMainWindowCameraPolicy, applyPermissionPolicy), which replace these. No other session should
 * exist (every webview is pinned to the partition, popups get it too), so this is the floor if one ever does.
 */
app.on('session-created', (s) => {
    s.setPermissionRequestHandler((_contents, permission, callback) => callback(!DEVICE_PERMISSIONS.has(permission) && otherMayUse(permission)));
    s.setPermissionCheckHandler((_contents, permission) => !DEVICE_PERMISSIONS.has(permission) && otherMayUse(permission));
    s.setDisplayMediaRequestHandler((_request, callback) => callback());
});

/**
 * Main process: owns every connection (LBCBot, OBS, GreenSplit) and relays between them.
 *
 * The renderer is a status/settings panel only — it holds no credential and makes no API calls. Everything privileged
 * stays here behind a narrow IPC surface (see src/preload/index.js), with `contextIsolation` on and `nodeIntegration`
 * off, so a compromised renderer cannot read the keychain or reach OBS or GreenSplit.
 */

let mainWindow = null;
/** Whether the Dock shows REC (a capture session running). */
let captureBadge = false, captureAwake = false;
let lbcbot = null;
/** The VTuber page's main half (vtuber.js): its frames to OBS, its hotkeys, its saved settings. */
let vtuber = null;
/** The Sound page's presets and their icon in the notification area: Windows only. */
let sound = null;
let soundTray = null;
/** VTuber capture's recording engine (vtuberCapture.js): one session at a time, in its own hidden window. CAP-2's card drives it from main. */
let capture = null, captureReport = null, quitAfterCapture = false;
/** Where the sessions are kept (the recorder's root; CAP-7p's phone videos go into the same folders). */
const captureRoot = () => path.join(app.getPath('userData'), CAPTURE_DIR);
/** The app window's own page, the one place the Capture card's calls are taken from. */
const MAIN_PAGE = path.join(__dirname, '..', 'renderer', 'index.html');
/** The record the VTuber page saved last (its "Show it" opens the folder there). */
let lastRecord = null;
let testRunDone = false;

/** A VTuber test run's end: what happened, to vtuber-records/test-run.json (the runbook reads it), then quit. */
function finishTestRun(result) {
    if (testRunDone) return;
    testRunDone = true;
    const r = result && typeof result === 'object' ? result : {};
    const text = (v) => (typeof v === 'string' ? v.slice(0, 200) : null);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const out = {
        ok: r.ok === true && !!lastRecord, file: lastRecord, version: app.getVersion(), at: new Date().toISOString(),
        camera: text(r.camera), delegate: text(r.delegate), frames: num(r.frames), seconds: num(r.seconds), why: text(r.why),
    };
    try {
        const dir = path.join(app.getPath('userData'), RECORD_DIR);
        require('node:fs').mkdirSync(dir, { recursive: true });
        require('node:fs').writeFileSync(path.join(dir, 'test-run.json'), `${JSON.stringify(out, null, 2)}\n`);
    } catch (e) {
        log(`VTuber test run: couldn't write test-run.json: ${(e && e.message) || e}`);
    }
    log(`VTuber test run: ${out.ok ? `saved ${out.file}` : `not saved (${out.why || 'no record'})`}`);
    if (vtuber) vtuber.stop();
    setTimeout(() => app.quit(), 500);
}
let obs = null;
let greensplit = null;
let updater = null;

/** Bounded in-memory log; the renderer renders it and it is the only place a user sees what the bridge is doing. */
// The LBCBot helmet, the same mark as the website's logo and tab icon. Every window passes it so the title bar and
// taskbar show it in a dev run too; a packaged build also stamps it into the .exe and shortcuts (build/icon.png).
const APP_ICON = path.join(__dirname, '..', 'assets', 'icon.png');

const LOG_LIMIT = 300;
const logLines = [];

function log(message) {
    const line = `${new Date().toLocaleTimeString()}  ${message}`;
    logLines.push(line);
    if (logLines.length > LOG_LIMIT) {
        logLines.shift();
    }
    console.log('[lbcbot]', message);
    send('log', line);
}

function send(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
    }
}

function createWindow() {
    mainWindow = new BrowserWindow({
        icon: APP_ICON,
        width: 960,
        height: 700,
        // The sidebar is a fixed 200px, so below this the content column gets uncomfortably narrow and the
        // two-column rows (label + input + button) start wrapping.
        minWidth: 720,
        minHeight: 520,
        title: 'LBCBot',
        backgroundColor: '#15161a',
        show: !TEST.hidden,
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload', 'index.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    // The window shows its own page and nothing else: a link or a file dropped on it never takes it (and the app's preload) elsewhere.
    mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // (A page that crashed has no camera: its hotkeys and OBS listeners let go, as on close. Loaded again, it starts stopped.)
    // (One gone while it recorded a shortcut can't ask for the Sound page's back.)
    const keysBack = () => { if (sound) sound.holdShortcuts(true); };
    mainWindow.webContents.on('render-process-gone', () => {
        keysBack();
        if (vtuber) vtuber.stop();
        // (A capture session is shown only by this page: with it gone, the session stops (CAP-2).)
        if (capture && capture.s) capture.stop('the app window crashed');
    });
    // (Loaded again (a reload): the page that showed the session is gone, so the session stops.)
    // (A new page in the window, once it has happened: 'did-navigate' is the main frame's, and comes after will-navigate's refusals, so a
    // navigation turned away never stops a recording; a hash change is did-navigate-in-page, not this.)
    mainWindow.webContents.on('did-navigate', () => {
        keysBack();
        if (capture && capture.s) capture.stop('the app window reloaded');
    });
    mainWindow.on('closed', () => {
        mainWindow = null;
        if (!isQuitting) keysBack();
        // (A capture session goes with the app's window: its hidden window would keep the app open.)
        if (capture) capture.stop('main window closed');
        // (The page's camera went with it: its hotkeys and OBS listeners go too.)
        if (vtuber) vtuber.stop();
    });
}

const UPDATING_HTML = path.join(__dirname, '..', 'renderer', 'updating.html');

/** The small "Updating LBCBot" window a launch shows while it installs a remembered update (updateLaunch.js). */
function openUpdatingWindow(version) {
    const win = new BrowserWindow({
        icon: APP_ICON,
        width: 400,
        height: 132,
        useContentSize: true,
        frame: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        center: true,
        title: 'Updating LBCBot',
        backgroundColor: '#121212',
        show: !TEST.hidden,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.loadFile(UPDATING_HTML, { query: { s: 'updating', v: version } });
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Windows ending the session (shutdown, restart, log off) never sends before-quit: noted here so no install starts then.
    win.on('query-session-end', () => { sessionEnding = true; });
    win.on('session-end', () => { sessionEnding = true; });
    updatingWindow = win;
    return win;
}

/**
 * Whether the update installer (the artifact's own name) is running: a launch then leaves it to reopen LBCBot. Windows only: Linux's
 * install is a rename inside the app itself (appImageInstall.js), with nothing left running after it.
 */
function installerRunning() {
    if (process.platform !== 'win32') return Promise.resolve(false);
    return new Promise((resolve) => {
        const args = ['/FI', 'IMAGENAME eq LBCBot-Setup.exe', '/NH', '/FO', 'CSV'];
        execFile('tasklist', args, { windowsHide: true, timeout: 5000 }, (error, out) => {
            resolve(!error && /"LBCBot-Setup\.exe"/i.test(String(out)));
        });
    });
}

/** Set when Windows ends the session during the launch install's check: the install must not start then. */
let sessionEnding = false;
/** The updating window while it is up; startup done (the main window made once), for a second launch to come back to. */
let updatingWindow = null;
let appStarted = false;

/**
 * The window in front: the app's own, or the updating one during the launch check. With the app's window closed and a
 * dashboard still open, it is opened again, as the dock's activate does.
 */
function showApp() {
    const live = (w) => (w && !w.isDestroyed() ? w : null);
    const win = live(mainWindow) || live(updatingWindow);
    if (!win) {
        if (appStarted && !isQuitting) createWindow();
        return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

/**
 * UPD-1: an update downloaded last time installs now, before anything else starts — never as the app closes (see
 * updateLaunch.js for why). Only on a copy that installs its own updates (Windows, a Linux AppImage), and only with a mark.
 *
 * An installed Windows copy runs once: a second launch shows the first one's window and closes. Otherwise a second
 * copy could act on the mark while the first runs — and the installer closes every LBCBot it finds, mid-stream included.
 * Returns { stop: true } when this copy is quitting (installing, or another copy runs), else what the normal start needs.
 */
async function updateBeforeOpening() {
    if (!Updater.supported) return { stop: false };
    if (!app.requestSingleInstanceLock()) {
        app.quit();
        return { stop: true };
    }
    app.on('second-instance', showApp);
    const marks = markStore(app.getPath('userData'));
    if (!marks.exists()) return { stop: false };
    // eslint-disable-next-line global-require
    const { autoUpdater } = require('electron-updater');
    configureUpdater(autoUpdater, { autoDownload: false, log });
    let win = null;
    let version = null;
    let out;
    try {
        out = await launchUpdate({
            marks,
            current: app.getVersion(),
            updater: autoUpdater,
            log,
            cache: async () => readPendingCache((await autoUpdater.getOrCreateDownloadHelper()).cacheDirForPendingUpdate),
            onUpdating: (v) => { version = v; win = openUpdatingWindow(v); },
            installerRunning,
            // The Restart button's install: silent, and the new version opens by itself after it, as the window says.
            install: () => {
                if (isQuitting || sessionEnding || !autoUpdater.installerPath) return false;
                // Linux: the AppImage swapped in one rename, then the new one starts once this copy has quit (appImageInstall.js).
                if (process.platform === 'linux') {
                    return installAppImage({ installer: autoUpdater.installerPath, target: updateMode().target, log, quit: () => app.quit() });
                }
                autoUpdater.quitAndInstall(true, true);
                // (False when it could not start: electron-updater clears this then, and the app opens instead.)
                return autoUpdater.quitAndInstallCalled === true;
            },
        });
    } catch (error) {
        // A mark that can't be written (a file held by antivirus, a full disk) never stops the app opening, and nothing
        // installs without its `trying` mark on disk: the mark goes, and the Restart button still works.
        marks.clear();
        log(`Update: opened without installing: ${error.message}`);
        out = { install: false };
    }
    if (out.install) return { stop: true };
    if (out.quit) {
        app.quit();
        return { stop: true };
    }
    if (win && !win.isDestroyed()) win.loadFile(UPDATING_HTML, { query: { s: 'fallback', v: app.getVersion() } });
    return { stop: false, window: win, autoUpdater, downloading: out.downloading ? version : null };
}

/**
 * The session every dashboard and Twitch window shares.
 *
 * Must stay in step with the `partition` the web app's Twitch Backstage widget puts on its `<webview>` — a
 * mismatch there is not an error, just a second, signed-out Twitch session inside the embed.
 */
const DASHBOARD_PARTITION = 'persist:lbcbot-dashboard';

/**
 * Our user agent: Electron's own default, with the Electron token removed and ours appended.
 *
 * <h3>Why this is DERIVED and never written out by hand</h3>
 *
 * It used to be a literal string claiming `Chrome/128.0.0.0`. Electron 43 ships Chromium **150**, so the app was
 * announcing a browser more than two years out of date, and Twitch's sign-in answered "Your browser is not
 * currently supported" — correctly, by its own rules. A hardcoded version is wrong the moment Electron is
 * upgraded and silently rots from there; taking Electron's default means the Chrome version is always the one
 * actually rendering the page, and the platform token is always the real platform rather than a Mac string
 * shipped to Windows users.
 *
 * <h3>The client-hint half, which a UA string cannot fix</h3>
 *
 * `setUserAgent` does not touch `navigator.userAgentData` or the `Sec-CH-UA` headers — those keep reporting the
 * real Chromium build. Hardcoding therefore also produced a contradiction (UA said 128, client hints said 150),
 * which is exactly the inconsistency browser-integrity checks look for. Deriving from the default makes the two
 * agree by construction, so there is nothing left to spoof. Electron's client-hint brands are "Chromium" and
 * "Not;A=Brand" — no Electron brand leaks — so with the versions in step this reads as ordinary Chrome.
 *
 * <h3>Why the trailing token stays</h3>
 *
 * `LBCBotDesktop/<x.y>` is how the WEB APP detects it is running inside the desktop app, which is what lets a
 * widget render a live `<webview>` embed here and a plain "open in a tab" button in a browser. Sniffing for
 * "Electron" would have worked until the moment that token was removed, so the two needs are solved together.
 */
/*
 * Bumped when the web app needs to tell a newer build apart (its util/desktopLinks reads it). 1.1 (2026-11-22): Twitch
 * links honour #open-in-browser. An older build would load such a link into its one Twitch window instead, replacing
 * whatever the streamer had open there, so the web app offers it only from 1.1. 1.2 (2026-12-06, VT-9): the VTuber page
 * sends a face to OBS, so the avatar's "Follow my face" is offered from 1.2.
 */
const DESKTOP_TOKEN_VERSION = '1.2';

function buildUserAgent() {
    const base = app.userAgentFallback || '';
    const chromeLike = base
        // "Electron/43.8.0" — the part sign-in flows challenge.
        .replace(/\sElectron\/[\d.]+/i, '')
        // A product token Electron inserts before Chrome when the app has a name ("LBCBot/1.0.3 Chrome/150…").
        // Scoped by the lookahead so it can only ever remove the token directly in front of Chrome.
        .replace(/\s[^\s/]+\/[\d.]+(?=\sChrome\/)/, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    return `${chromeLike} LBCBotDesktop/${DESKTOP_TOKEN_VERSION}`;
}

/** Resolved once at startup, after `app` is ready enough to know its own default. */
let DASHBOARD_USER_AGENT = '';

/**
 * Pin the user agent app-wide, not on each navigation.
 *
 * `loadURL(url, { userAgent })` applies to that one navigation and nothing after it. A sign-in is a chain of
 * navigations — the authorize page, the form POST, the redirect back — and every step after the first went out
 * with Electron's default UA, Electron token and all. Setting `userAgentFallback` covers every session and every
 * window, including ones added later that nobody remembers to wire up; the partition is set explicitly too, since
 * that is the session the dashboards and the Twitch window actually use.
 *
 * Call before creating any window: Electron's own note is that a session UA does not affect WebContents that
 * already exist.
 */
function applySessionUserAgent() {
    DASHBOARD_USER_AGENT = buildUserAgent();
    app.userAgentFallback = DASHBOARD_USER_AGENT;
    session.fromPartition(DASHBOARD_PARTITION).setUserAgent(DASHBOARD_USER_AGENT);
    log(`Browser identity: ${DASHBOARD_USER_AGENT}`);
}

/**
 * An INVISIBLE call client may never switch on the camera, microphone or screen share. A visible one may.
 *
 * <p>Electron grants permission requests by default when no handler is set, so without this a hidden
 * {@code <webview>} could start capturing with nothing on screen to show it. A blanket refusal is wrong
 * too: a streamer may legitimately want to talk, listen and share their screen through the call embedded in
 * the card, and denying media everywhere would quietly make that impossible.
 *
 * <p>So the split is by intent, read off the requesting URL. The Stream Together card marks a presence-only
 * client with {@code lbcbot=presence} (see the web app's `guestStarBridge`), and only that one is refused.
 * A call the streamer can see keeps its devices.
 *
 * <p>Presence itself needs no devices: a real session ran 9+ minutes with the host's audio and video both
 * reported unavailable, so refusing media costs a presence-only client nothing.
 *
 * <p>Everything other than capture keeps Electron's default answer, so a future card wanting clipboard or
 * notifications is not silently broken.
 */
const CAPTURE_PERMISSIONS = new Set(['media', 'audioCapture', 'videoCapture', 'display-capture', 'mediaKeySystem']);

/**
 * Every webview that has ever loaded a marked URL, for good: the call's page can drop the marker from its address (history.replaceState)
 * or ask from a frame of its own, and it's still the invisible client. Since macOS lets this app use a camera (the VTuber page), the rule
 * above holds by the webview itself, not only by the URL a request names.
 */
const presenceGuests = new WeakSet();

function watchPresence(guest) {
    const mark = (url) => { if (PRESENCE_MARKER.test(String(url || ''))) presenceGuests.add(guest); };
    mark(guest.getURL());
    guest.on('did-start-navigation', (details, legacyUrl) => mark((details && details.url) || legacyUrl));
    guest.on('did-navigate', (_event, url) => mark(url));
}

/** Opens System Settings directly on the Screen Recording list, rather than at its front door. */
const SCREEN_RECORDING_PANE =
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

/**
 * Tell the user, in a dialog they cannot miss, that macOS is blocking screen share — and take them there.
 *
 * <p><b>Why a dialog and not just a log line.</b> Pressing "Share your screen" previously did nothing
 * visible: the handler refused and wrote to a console nobody has open. The permission cannot be granted or
 * even requested in code (see the caller), so the only honest design is to say so at the moment of the
 * press and make the fix one click away.
 *
 * <p><b>Why macOS cannot simply be asked.</b> Verified on macOS 12.7.4 / Electron 43:
 * `getMediaAccessStatus('screen')` is `CGPreflightScreenCaptureAccess()`, a bool with no "not determined"
 * state; `askForMediaAccess` covers camera and microphone only; and `desktopCapturer.getSources` throws
 * "Failed to get sources." rather than prompting — **even with the TCC record cleared via
 * `tccutil reset ScreenCapture`**, which was tested explicitly. macOS raises its own prompt only when a
 * capture actually starts, and a capture cannot start without a source, which needs the permission. So a
 * one-time prompt that has already been answered never returns, and the grant is manual by construction.
 *
 * <p>The second button exists because the grant is applied at LAUNCH: enabling it while the app runs changes
 * nothing until a restart, which is the step people skip and then report the feature as broken.
 */
async function offerScreenRecordingAccess() {
    if (process.platform !== 'darwin') return;
    /*
     * Unpackaged, the row macOS lists is Electron's own bundle, not ours — naming the wrong one sends the
     * user scanning a list that really does contain the entry they need.
     */
    const tccName = app.isPackaged ? 'LBCBot' : 'Electron';
    const parent = BrowserWindow.getFocusedWindow() || undefined;
    const { response } = await dialog.showMessageBox(parent, {
        type: 'warning',
        buttons: ['Open Screen Recording Settings', 'I enabled it — relaunch', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        message: 'macOS is blocking screen sharing',
        detail: `To share your screen, macOS needs Screen Recording permission for "${tccName}".\n\n`
            + `1. Open the settings below and switch on "${tccName}" (use + to add it if it is missing).\n`
            + '2. Relaunch LBCBot — macOS only applies this permission when the app starts.\n\n'
            + 'macOS cannot be prompted for this from inside the app, and it only ever asks once, '
            + 'so this has to be switched on by hand.',
    });
    if (response === 0) {
        shell.openExternal(SCREEN_RECORDING_PANE).catch((error) => {
            log(`Could not open Screen Recording settings: ${(error && error.message) || error}`);
        });
        return;
    }
    if (response === 1) {
        log('Relaunching to pick up the Screen Recording permission.');
        app.relaunch();
        app.quit();
    }
}

/**
 * Screen sharing, which does not work in Electron unless the app provides the source itself.
 *
 * <p>A page calling `getDisplayMedia()` — Twitch's "Share your screen" in the embedded Stream Together call,
 * for instance — is refused outright when no handler is registered. There was none, so that button could
 * never have worked in this app, in the card or anywhere else.
 *
 * <p>The choice is the user's, so this shows a chooser rather than granting a screen automatically: handing
 * a call the whole desktop because someone clicked "share" is how the wrong window ends up on stream.
 * macOS's own picker (`useSystemPicker`) would be simpler but needs a newer macOS than this app targets.
 *
 * <p>Closing the chooser without picking calls back with nothing, which is how Electron spells "denied".
 */
let pickerWindow = null;
let pickerSources = [];
let pickerResolve = null;

function chooseShareSource(sources, login) {
    // One picker in the app at a time: a second call asking (two dashboards with a Stream Together card) answers the first with nothing
    // and closes its picker, so no request waits forever on a picker that's gone.
    if (pickerResolve) {
        const earlier = pickerResolve;
        pickerResolve = null;
        earlier(null);
    }
    if (pickerWindow && !pickerWindow.isDestroyed()) pickerWindow.close();
    return new Promise((resolve) => {
        const win = new BrowserWindow({
            icon: APP_ICON,
            width: 780,
            height: 540,
            title: login ? `Share your screen with ${login}'s Stream Together call` : 'Share your screen',
            backgroundColor: '#15161a',
            autoHideMenuBar: true,
            webPreferences: {
                preload: path.join(__dirname, '..', 'preload', 'picker.js'),
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        pickerSources = sources;
        pickerResolve = resolve;
        pickerWindow = win;
        // (The page's own <title> would replace the channel's name.)
        win.on('page-title-updated', (event) => event.preventDefault());
        win.loadFile(path.join(__dirname, '..', 'renderer', 'picker.html'));
        win.on('closed', () => {
            if (pickerWindow === win) pickerWindow = null;
            // Dismissed without choosing: resolve to nothing so the caller denies rather than hangs.
            if (pickerResolve === resolve) {
                pickerResolve = null;
                resolve(null);
            }
        });
    });
}

function registerPickerIpc() {
    // (Only the open picker answers: a click landing in one that's closing doesn't choose for the next.)
    const fromPicker = (event) => !!pickerWindow && !pickerWindow.isDestroyed() && event.sender === pickerWindow.webContents;
    ipcMain.handle('picker-sources', (event) => (fromPicker(event) ? pickerSources : []).map((source) => ({
        id: source.id,
        name: source.name,
        thumb: source.thumbnail.toDataURL(),
    })));
    ipcMain.handle('picker-choose', (event, id) => {
        if (!fromPicker(event)) return false;
        const chosen = pickerSources.find((source) => source.id === id) || null;
        if (pickerResolve) {
            pickerResolve(chosen);
            pickerResolve = null;
        }
        if (pickerWindow && !pickerWindow.isDestroyed()) {
            pickerWindow.close();
        }
        return true;
    });
}

/**
 * The app's own window may use a camera (the VTuber page: video only, never the microphone), and nothing else in the default session may
 * capture at all. The rule above, kept: a page nobody sees never turns on the camera. The VTuber page's preview shows the camera whenever it
 * runs, and it runs only from its Start. Everything other than capture keeps Electron's default answer.
 */
function applyMainWindowCameraPolicy() {
    const own = (contents) => !!mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents
        && contents.getURL().startsWith('file://');
    // (The one widening, CAP-1: the capture window, only while main holds a session it started. Video only, as for the page.)
    const capturing = (contents) => !!capture && capture.holds(contents);
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
        if (!CAPTURE_PERMISSIONS.has(permission)) return callback(true);
        const types = (details && details.mediaTypes) || [];
        const ok = (own(contents) || (capturing(contents) && (!details || details.isMainFrame !== false))) && permission === 'media' && types.length > 0 && types.every((t) => t === 'video');
        if (!ok) log(`Denied ${permission}: only the VTuber page (or a capture session) may use a camera, and only the camera`);
        callback(ok);
    });
    session.defaultSession.setPermissionCheckHandler((contents, permission) => !CAPTURE_PERMISSIONS.has(permission) || own(contents) || capturing(contents));
}

/**
 * Test mode's shortcuts: held in the app, never taken from the system (a check run must not grab keys from whoever is using this computer),
 * and pressed by the check through `global.__vtuberTestKeys.press(accel)`. Otherwise globalShortcut's own register and unregister.
 */
function testShortcuts() {
    const held = new Map();
    global.__vtuberTestKeys = { press: (accel) => (held.has(accel) ? (held.get(accel)(), true) : false), held: () => [...held.keys()] };
    return {
        register: (accel, fn) => (held.has(accel) ? false : (held.set(accel, fn), true)),
        unregister: (accel) => { held.delete(accel); },
    };
}

/** Test mode's Windows: the check's own (`global.__soundHelper`), so a check run never moves the sound of whoever is using this computer. */
const testSound = () => ({
    ask: async (op, more) => { if (!global.__soundHelper) throw new Error('No sound in a test run.'); return global.__soundHelper.ask(op, more); },
    stop: () => {},
});

/** The Sound page's presets in the notification area (Windows), once there is one: a click switches. */
function showSoundTray() {
    const { presets, inUse, waiting } = sound.status;
    if (!presets.length || isQuitting) {
        if (soundTray) soundTray.destroy();
        soundTray = null;
        return;
    }
    const menu = [
        ...presets.map((p) => ({
            // (An & would underline the letter after it.)
            label: p.name.replace(/&/g, '&&'), type: 'checkbox', checked: p.id === inUse,
            click: () => { sound.use(p.id, { loud: true }).then(showSoundTray); },
        })),
        { type: 'separator' },
        { label: 'Open LBCBot', click: showApp },
        { label: 'Quit', click: () => app.quit() },
    ];
    // (A check run has no icon on screen: it reads the menu.)
    if (TEST.hidden) { global.__soundTray = menu; return; }
    if (!soundTray) {
        soundTray = new Tray(nativeImage.createFromPath(APP_ICON).resize({ width: 32, height: 32, quality: 'best' }));
        soundTray.on('click', () => soundTray.popUpContextMenu());
    }
    const used = presets.find((p) => p.id === inUse);
    soundTray.setToolTip(`LBCBot${used ? `: ${used.name}` : ''}${waiting.length ? ' (waiting for an app to open)' : ''}`.slice(0, 120));
    soundTray.setContextMenu(Menu.buildFromTemplate(menu));
}

/**
 * Whether the system lets this app use the camera, asking once where it can: macOS asks (Info.plist's NSCameraUsageDescription says why);
 * Windows can't be asked, so a camera switched off in its privacy settings answers 'win' and the page says where to switch it on.
 * Test mode's camera is a file: no system camera, nothing asked.
 */
async function cameraAllowed() {
    // (A test run has only Chromium's fake camera: nothing to ask the system for.)
    if (TEST.camera || TEST_RUN || TEST.fakeCameras !== null) return { ok: true };
    if (process.platform !== 'darwin' && process.platform !== 'win32') return { ok: true };
    let status = 'granted';
    try { status = systemPreferences.getMediaAccessStatus('camera'); } catch { return { ok: true }; }
    if (process.platform === 'darwin' && status === 'not-determined') {
        const granted = await systemPreferences.askForMediaAccess('camera').catch(() => false);
        return granted ? { ok: true } : { ok: false, blocked: 'mac' };
    }
    // (Only a switch that's off says no here. Windows answers 'not-determined' or 'unknown' for a camera it would let through: the camera
    // itself then says, and the page reads a refusal the same way.)
    if (status === 'denied' || status === 'restricted') return { ok: false, blocked: process.platform === 'darwin' ? 'mac' : 'win' };
    return { ok: true };
}

/** Where the system's camera switch is: fixed addresses, never one from a page. */
const CAMERA_SETTINGS = {
    darwin: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
    win32: 'ms-settings:privacy-webcam',
};

/**
 * The person's answer about each call's camera and microphone (its WebContents → { login, answer: a promise of yes or no }): one question
 * per call, not per request (a call asks for the camera and the microphone separately, and again when it rejoins). Forgotten when the
 * webview loads another page (watchCall), and never carried to another channel's call in the same webview.
 */
const callAnswers = new WeakMap();
/** The same answers once given ({ login, ok }), for the synchronous check. */
const callAllowed = new WeakMap();

/** The call's answers end when its webview loads another page: a reload, or the card pointing it somewhere new, asks again. */
function watchCall(guest) {
    guest.on('did-navigate', () => {
        callAnswers.delete(guest);
        callAllowed.delete(guest);
    });
}

/**
 * Asks the person, in a box main owns, whether the Stream Together call may use their camera and microphone. capturePolicy.js says why the
 * rules alone can't decide: the page hosting the call can script it, so only the person can tell the card's call from one a script made,
 * and the box names the channel so a call they didn't start reads as one. Test mode shows nothing: the check answers through
 * `global.__lbcbotTestCallAnswer(url)`, and without it the answer is no.
 */
function askAboutTheCall(guest) {
    const login = callLogin(guest.getURL());
    const kept = callAnswers.get(guest);
    if (kept && kept.login === login) return kept.answer;
    const entry = { login, answer: null };
    entry.answer = (async () => {
        if (TEST.hidden) {
            const hook = global.__lbcbotTestCallAnswer;
            return typeof hook === 'function' ? !!(await hook(guest.getURL())) : false;
        }
        const host = guest.hostWebContents;
        const owner = host && !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null;
        const box = {
            type: 'question',
            buttons: ['Allow', 'Don\'t allow'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            message: `Let the Stream Together call on ${login}'s channel use your camera and microphone?`,
            detail: 'A Stream Together call on this channel is asking. LBCBot asks again for each new call, and nothing else on a dashboard can use them.',
        };
        const { response } = owner ? await dialog.showMessageBox(owner, box) : await dialog.showMessageBox(box);
        return response === 0;
    })().catch(() => false).then((ok) => {
        if (callAnswers.get(guest) === entry) callAllowed.set(guest, { login, ok });
        log(`The Stream Together call on ${login}'s channel was ${ok ? 'allowed' : 'refused'} the camera and microphone.`);
        return ok;
    });
    callAnswers.set(guest, entry);
    return entry.answer;
}

/** A screen the person just picked for a call (its WebContents → { source, at }), for the screen-share handler that follows the request. */
const sharePicks = new WeakMap();
/** A pick in progress for a call, so two requests show one picker. */
const sharePicking = new WeakMap();

/**
 * The person picks a screen for a call, every time it asks: the macOS Screen Recording check, then the picker. Run from the permission
 * request, where both getDisplayMedia and the old desktop getUserMedia (`chromeMediaSource: 'desktop'`) arrive, so neither shares
 * anything without a pick. getDisplayMedia shares what was picked (the screen-share handler below). The old API never reaches that
 * handler and captures the source id the page named once the request is answered yes, and Electron 45 gives main nothing that tells the
 * two requests apart: so a script in the call that the person has just let share one window could share another screen instead. A known
 * limit, not closed here. Test mode never opens the picker: the check answers through `global.__lbcbotTestSharePick(url)`, and without it
 * nothing is picked.
 */
function pickScreenFor(guest) {
    if (sharePicking.has(guest)) return sharePicking.get(guest);
    const picking = (async () => {
        if (TEST.hidden) {
            const hook = global.__lbcbotTestSharePick;
            return typeof hook === 'function' ? (await hook(guest.getURL())) || null : null;
        }
        /*
         * macOS gates screen capture behind a SYSTEM permission that nothing in this app can grant,
         * and — unlike camera and microphone — nothing in this app can even ASK for.
         *
         * `getMediaAccessStatus('screen')` is backed by `CGPreflightScreenCaptureAccess()`, a bool, so
         * on macOS it only ever answers 'granted' or 'denied': there is no 'not-determined' to fall
         * through on, and `askForMediaAccess` covers camera/microphone only. Verified on macOS 12.7.4 /
         * Electron 43: with status 'denied', `getSources` does NOT raise the system prompt, it throws
         * "Failed to get sources." So there is no programmatic path to the grant at all — the user has
         * to add the app in System Settings by hand. Short-circuit and say so precisely.
         */
        const screenAccess = process.platform === 'darwin'
            ? systemPreferences.getMediaAccessStatus('screen')
            : 'granted';
        if (screenAccess !== 'granted') {
            log(`Screen share is blocked (screen access is "${screenAccess}").`);
            await offerScreenRecordingAccess();
            return null;
        }
        const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 320, height: 180 },
        });
        if (!sources.length) {
            /*
             * Preflight said granted, yet there is nothing to capture — on macOS that almost always
             * means the permission was switched on while this process was already running, and the
             * grant only takes effect at launch. Same dialog: its second button is the relaunch.
             */
            log('Nothing to share — Screen Recording was most likely granted after launch.');
            await offerScreenRecordingAccess();
            return null;
        }
        const chosen = await chooseShareSource(sources, callLogin(guest.getURL()));
        if (!chosen) log('Screen share cancelled.');
        return chosen;
    })().catch((error) => {
        // Not every rejection here is an Error; Electron can reject with a bare string.
        log(`Screen share failed: ${(error && error.message) || String(error)}`);
        return null;
    }).then((source) => {
        sharePicking.delete(guest);
        if (source) sharePicks.set(guest, { source, at: Date.now() });
        return source;
    });
    sharePicking.set(guest, picking);
    return picking;
}

/** How long a pick waits for the screen-share handler that follows its request. */
const SHARE_PICK_MS = 30000;

function applyPermissionPolicy() {
    const s = session.fromPartition(DASHBOARD_PARTITION);
    // (No page in the partition reads this computer's files: a script there could point a webview at file:// and read it back.)
    s.protocol.handle('file', () => new Response('Not available here', { status: 403 }));
    const presenceOnly = (contents, details) => {
        if (contents && presenceGuests.has(contents)) return true;
        const urls = [details && details.requestingUrl, contents && !contents.isDestroyed() && contents.getURL()];
        return urls.some((url) => PRESENCE_MARKER.test(String(url || '')));
    };
    // (Only the Stream Together call may go on to ask for a device: capturePolicy.js says why. A Mac's camera grant is the whole app's.)
    const theCall = (contents, details, origin) => {
        const live = contents && !contents.isDestroyed();
        return callMayCapture({
            type: live ? contents.getType() : '',
            pageUrl: live ? contents.getURL() : '',
            requesting: [details && details.requestingUrl, details && details.securityOrigin, origin],
            presence: presenceOnly(contents, details),
        });
    };
    s.setPermissionRequestHandler((contents, permission, callback, details) => {
        if (CAPTURE_PERMISSIONS.has(permission) && presenceOnly(contents, details)) {
            log(`Denied ${permission}: presence-only call client has no devices by design`);
            callback(false);
            return;
        }
        if (!DEVICE_PERMISSIONS.has(permission)) {
            const ok = otherMayUse(permission, {
                mainFrame: !!(details && details.isMainFrame),
                ours: onOurSite(details && details.requestingUrl),
                externalURL: details && details.externalURL,
            });
            if (!ok) log(`Denied ${permission}${permission === 'openExternal' ? ` (${schemeOf(details && details.externalURL)})` : ''}`);
            callback(ok);
            return;
        }
        if (!theCall(contents, details)) {
            log(`Denied ${permission}: only the Stream Together call may use a camera, microphone or screen here`);
            callback(false);
            return;
        }
        // (Each is asked again after the answer: the page may have moved on while the box or the picker was open.)
        if (permission === 'display-capture') {
            // (Only ever video is shared; a call asking for sound too is noted, to learn what Twitch's share asks for.)
            if (details && Array.isArray(details.mediaTypes) && details.mediaTypes.includes('audio')) log('A screen share asked for sound too; only video is shared.');
            pickScreenFor(contents).then((source) => callback(!!source && theCall(contents, details)));
            return;
        }
        askAboutTheCall(contents).then((ok) => callback(ok && theCall(contents, details)));
    });
    // The request handler covers prompts; this covers the synchronous checks a page makes before asking. A call not yet asked reads as
    // allowed, so it goes on to ask (a "no" here would read as blocked and Twitch would never ask); the cost is that it can list the
    // devices' names first. One the person refused reads as refused until it loads another page.
    s.setPermissionCheckHandler((contents, permission, origin, details) => {
        if (!CAPTURE_PERMISSIONS.has(permission)) return otherMayUse(permission);
        if (presenceOnly(contents, details)) return false;
        if (!DEVICE_PERMISSIONS.has(permission)) return true;
        if (!theCall(contents, details, origin)) return false;
        const said = callAllowed.get(contents);
        return permission === 'display-capture' || !said || said.login !== callLogin(contents.getURL()) || said.ok;
    });

    s.setDisplayMediaRequestHandler((request, callback) => {
        const url = (request && request.frame && request.frame.url) || '';
        let guest = null;
        try { guest = request && request.frame ? webContents.fromFrame(request.frame) : null; } catch { guest = null; }
        if (PRESENCE_MARKER.test(url) || (guest && presenceGuests.has(guest))) {
            log('Denied screen share: presence-only call client has no devices by design');
            callback();
            return;
        }
        if (!guest || !theCall(guest, { requestingUrl: url })) {
            log('Denied screen share: only the Stream Together call may share a screen here');
            callback();
            return;
        }
        // (The picker ran at the request just before this: pickScreenFor. A pick is used once.)
        const pick = sharePicks.get(guest);
        sharePicks.delete(guest);
        if (!pick || Date.now() - pick.at > SHARE_PICK_MS) {
            log('Denied screen share: nothing was picked for it');
            callback();
            return;
        }
        log(`Sharing "${pick.source.name}".`);
        callback({ video: pick.source });
    });
}

/** Open dashboard windows, keyed by dashboardId (the string '' stands for the no-id picker window). */
const dashboardWindows = new Map();

/** The hosts an OAuth consent screen actually lives on, for the flows this app's dashboards can start. */
const AUTH_HOSTS = /^(id\.twitch\.tv|accounts\.google\.com|accounts\.spotify\.com)$/i;

const hostOf = (target) => {
    try {
        return new URL(target).host;
    } catch {
        return null;
    }
};
/** An address's scheme alone, for a log line (the rest of it can carry anything). */
const schemeOf = (target) => {
    const m = /^([a-z][a-z0-9+.-]*):/i.exec(String(target || ''));
    return m ? m[1].toLowerCase() : 'unnamed';
};
const pathOf = (target) => {
    try {
        return new URL(target).pathname.replace(/\/+$/, '') || '/';
    } catch {
        return null;
    }
};
/** Our own pages that open in the system browser rather than in-app. Must match routes.SONG_PLAYER in the web app. */
const EXTERNAL_PATHS = ['/song-player'];

/** Is this host the site (the configured one, or either production host while the old one redirects), so the OAuth callback leg is ours rather than a stray link. */
const isOurs = (host) => sites.isSiteHost(host, store.endpoints().siteUrl);

/** Whether a page's address is our site exactly: its scheme, host and port, so a plain-http copy of it is not. */
function onOurSite(url) {
    try {
        return new URL(url).origin === new URL(store.endpoints().siteUrl).origin;
    } catch (e) {
        return false;
    }
}

/**
 * Where a link is allowed to open.
 *
 * Three outcomes, and the first one is the whole reason this is not a two-liner:
 *
 * <ol>
 *   <li><b>A sign-in popup opens as a real popup.</b> The web app's OAuth flow opens a window, lets the provider
 *       redirect it back to `/auth?code=…`, and the callback page relays the code to `window.opener` by
 *       postMessage before closing itself. Denying the open and hand-rolling a BrowserWindow — which this did —
 *       produces a window with <b>no opener</b>, so the code has nowhere to go: the user signs in successfully,
 *       the popup sits on the landing page, and the dashboard behind it never learns anything happened. Allowing
 *       the open keeps the opener intact and the flow works. The override only pins the partition, so the popup
 *       shares the session it is signing in to.</li>
 *   <li><b>Other Twitch links stay in-app.</b> Twitch's backstage is the reason for being here — bouncing it to
 *       the system browser would mean a second login and lose the point.</li>
 *   <li><b>Everything else leaves.</b> A docs link must not replace the control surface a streamer is using
 *       mid-stream.</li>
 * </ol>
 */
const windowOpenPolicy = ({ url: target }) => {
    const host = hostOf(target || '');
    const ours = isOurs(host);
    /*
     * Pages of ours that must NOT run in here: the song player. YouTube serves ads to any plain Chromium, this app
     * included, and the streamer's YouTube Premium login or ad blocker lives in their own browser — which an app
     * cannot borrow or embed. So the Media Queue card's "Your browser" opens the player in the system browser.
     */
    if (ours && EXTERNAL_PATHS.includes(pathOf(target))) {
        shell.openExternal(target);
        return { action: 'deny' };
    }
    // "Confirm it's you" can't be answered in here, so its box sends the person to the same page in their browser; a
    // raid's "open their channel" does the same for a Twitch link.
    const inBrowser = ours || sites.isTwitchHost(host) ? sites.browserTarget(target) : null;
    if (inBrowser) {
        shell.openExternal(inBrowser);
        return { action: 'deny' };
    }
    if (host && (AUTH_HOSTS.test(host) || ours)) {
        return {
            action: 'allow',
            overrideBrowserWindowOptions: {
                // A consent screen is a tall narrow popup; a page of ours is a page. Sizing a `target="_blank"`
                // link to our own site like a sign-in box would open the rewards editor in a 520px column.
                ...(ours
                    ? { width: 1200, height: 860, title: 'LBCBot' }
                    : { width: 520, height: 760, title: 'Sign in' }),
                ...popupBase(),
            },
        };
    }
    // A dashboard card's "Sign in to Twitch" button. Opened as THE sign-in window, so it closes itself and every
    // card reloads the moment Twitch accepts the login (see watchTwitchSessionCookie).
    if (/^https:\/\/www\.twitch\.tv\/login\/?(\?|$)/i.test(target || '')) {
        openTwitchSignIn();
        return { action: 'deny' };
    }
    if (/^https:\/\/([a-z0-9-]+\.)*twitch\.tv(\/|$)/i.test(target || '')) {
        openTwitchWindow(target);
        return { action: 'deny' };
    }
    if (/^https?:\/\//i.test(target || '')) {
        shell.openExternal(target);
        return { action: 'deny' };
    }
    /*
     * A popup with no destination yet — `window.open()`, `window.open('')`, `window.open('about:blank')` —
     * which the opener then navigates or writes into itself. Denying one is INVISIBLE: the opener gets `null`
     * back from window.open and, if it does not check, simply does nothing. That is indistinguishable from a
     * dead button, and it is the shape Twitch's backstage uses for some of its panels.
     *
     * Allowed, because a blank popup carries nothing to vet: it can only ever be driven by the page that
     * opened it, and every page that can reach this handler is already one we host. It inherits the dashboard
     * partition for the same reason the auth popups do — a signed-out window here reads as a broken embed.
     */
    if (!host) {
        return {
            action: 'allow',
            overrideBrowserWindowOptions: {
                width: 1100,
                height: 820,
                ...popupBase(),
            },
        };
    }
    // Reached only by a non-http(s) scheme we do not handle. Logged because a silently-dropped window open is
    // otherwise unobservable from inside the app, and "I clicked it and nothing happened" is the only symptom.
    log(`Blocked window open: ${target}`);
    return { action: 'deny' };
};

/**
 * What every popup the policy allows is made with. Set as the override, these win over window.open's features: a page asking for
 * `webviewTag=yes` or `show=no` gets neither.
 */
function popupBase() {
    return {
        backgroundColor: '#0e0e10',
        autoHideMenuBar: true,
        show: !TEST.hidden,
        webPreferences: {
            partition: DASHBOARD_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
        },
    };
}

/**
 * Carry the policy and the UA onto a window Electron created for us.
 *
 * A popup allowed above is a fresh webContents with no handler of its own, so a second `window.open` from inside
 * the consent screen would land with default preferences and no partition — a signed-out window appearing
 * mid-sign-in. The UA is re-set here as well because the session-level value does not reach a webContents that
 * was already being constructed when it was applied.
 */
function adoptChildWindow(contents) {
    // Guarded because an empty string would REPLACE the inherited fallback with nothing, which is worse than
    // doing nothing at all. It is only empty before applySessionUserAgent has run, which no window outlives.
    if (DASHBOARD_USER_AGENT) {
        contents.setUserAgent(DASHBOARD_USER_AGENT);
    }
    contents.setWindowOpenHandler(windowOpenPolicy);
}

/** The dashboard windows: the only WebContents that may host a webview, while they show our site (guardEveryWebview refuses the rest). */
const webviewHosts = new WeakSet();

/**
 * A dashboard page: its window-open policy, the only place a webview may attach, and the dashboard's rules for each webview it makes
 * (presence, its popups, Backstage's sign-in, the call's answers). Test mode hands this to the capture check
 * (`global.__lbcbotDashboardHost`), so the check's host page is wired the same way.
 */
function hostDashboard(contents) {
    webviewHosts.add(contents);
    contents.setWindowOpenHandler(windowOpenPolicy);
    contents.on('did-create-window', (child) => adoptChildWindow(child.webContents));
    contents.on('did-attach-webview', (_event, guest) => {
        // (A page's `src =` and `webview.loadURL` both arrive here: no chrome://, file:// or view-source: page for the host to read back.)
        const load = guest.loadURL.bind(guest);
        // (Nor a body to send: `postData` names files the network service reads and uploads itself. Only these go on with an address.)
        guest.loadURL = (url, options) => {
            if (guestMayLoad(url) && !(options && options.postData)) {
                const { httpReferrer, userAgent, extraHeaders } = options || {};
                return load(url, { httpReferrer, userAgent, extraHeaders });
            }
            log(`Blocked a webview going to a ${schemeOf(url)} page${options && options.postData ? ' with a body' : ''}`);
            return Promise.reject(new Error('Not available here'));
        };
        watchPresence(guest);
        watchCall(guest);
        adoptChildWindow(guest);
        guest.on('did-create-window', (child) => adoptChildWindow(child.webContents));
        watchBackstageSignIn(guest);
    });
}
if (TEST.hidden) global.__lbcbotDashboardHost = hostDashboard;

/**
 * Every webview anywhere in the app is made safe before it exists (capturePolicy's guardWebview: the dashboard partition and its rules
 * whatever the page asked for, nothing a page doesn't have, and a Twitch page to start on), and only a dashboard page may host one: a popup
 * that turned webviews on through window.open's features, or any other page, is refused.
 */
function guardEveryWebview(contents) {
    contents.on('will-attach-webview', (event, webPreferences, params) => {
        if (!webviewHosts.has(contents) || !onOurSite(contents.getURL())) {
            log('Blocked a webview outside a dashboard page');
            event.preventDefault();
            return;
        }
        if (!guardWebview(webPreferences, params, DASHBOARD_PARTITION)) {
            log(`Blocked a webview starting at ${hostOf(params && params.src) || 'no address'}: dashboards embed only Twitch`);
            event.preventDefault();
        }
    });
}

/** Set on before-quit so a window closing during shutdown is remembered as "was open", not "user closed it". */
let isQuitting = false;

/**
 * Keep a saved rectangle on an actually-attached display.
 *
 * Monitors come and go — unplug the second screen and yesterday's coordinates put a window somewhere you
 * cannot see or drag back. Anything not substantially overlapping a real display falls back to centred
 * defaults rather than being restored faithfully into the void.
 */
function usableBounds(saved) {
    if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)
        || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) {
        return null;
    }
    const visible = screen.getAllDisplays().some((d) => {
        const w = d.workArea;
        const overlapX = Math.min(saved.x + saved.width, w.x + w.width) - Math.max(saved.x, w.x);
        const overlapY = Math.min(saved.y + saved.height, w.y + w.height) - Math.max(saved.y, w.y);
        // Require a decent patch on screen, not a single pixel of corner.
        return overlapX > 120 && overlapY > 80;
    });
    return visible ? saved : null;
}

/**
 * The streamer dashboard, in its own window — the whole point being that you do not have to go and find a
 * browser mid-stream. Several may be open at once, one per dashboard.
 *
 * <p>It LOADS the hosted site's chrome-free dashboard view rather than bundling a copy of the React app. The
 * frontend is a webpack build with a committed `build/` directory; vendoring it here would mean shipping a
 * second copy of the entire widget stack in every desktop release, and it would go stale the moment the site
 * deployed.
 *
 * <p>Deliberate choices:
 * <ul>
 *   <li><b>One shared persistent partition.</b> Sign in once and every dashboard window is signed in, across
 *       restarts, isolated from anything else the app does.</li>
 *   <li><b>A one-function preload, and emphatically no nodeIntegration.</b> These windows render a remote page. The
 *       app's own renderer is trusted and holds the IPC bridge; these get only `lbcbotDesktop.sessionToken()`
 *       (preload/dashboard.js), answered for our own site's page alone.</li>
 *   <li><b>`webviewTag` on.</b> This is what lets the Twitch Backstage widget embed Twitch's own backstage,
 *       which `X-Frame-Options: SAMEORIGIN` makes impossible in an ordinary iframe — a `<webview>` is a
 *       separate browsing context, so the header does not apply. It is a real widening of what this window
 *       can do, accepted because it only ever loads our own site and webview content is process-isolated
 *       from the host page.</li>
 *   <li><b>Twitch links open in-app; everything else leaves.</b> A docs link should go to the real browser,
 *       but Twitch's backstage is the whole point of being here and must stay on this logged-in partition.</li>
 * </ul>
 */
async function openDashboardWindow(dashboardId) {
    const key = dashboardId == null ? '' : String(dashboardId);
    const existing = dashboardWindows.get(key);
    if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) existing.restore();
        existing.focus();
        return { ok: true, reused: true };
    }

    const site = store.endpoints().siteUrl;
    if (!site) {
        return { ok: false, error: 'No site URL configured.' };
    }

    /*
     * Refuse to open a dashboard this app cannot sign in.
     *
     * The window's page signs itself in with a token this app exchanges for it. With no usable
     * credential the page falls through to the PUBLIC LANDING PAGE — a marketing page with a "Connect with
     * Twitch" button, inside a frameless window, which reads as the app being broken. Better to say what is
     * wrong where the user can fix it.
     *
     * Presence of a credential is not the test, and that distinction is the whole point: a credential minted
     * against a different API is present and useless (e.g. one minted by a dev build pointed at a local API). So
     * this asks for a TOKEN, which is the only thing that proves the credential is accepted by the API this
     * app is pointed at.
     */
    if (!store.hasCredential()) {
        return { ok: false, error: 'Connect this app to LBCBot first: click LBCBot at the bottom left.' };
    }
    if (!await lbcbot.token()) {
        return { ok: false, error: 'LBCBot would not accept this machine\'s credential. Sign in again from the account menu, bottom left.' };
    }

    const saved = usableBounds(store.dashboardWindow(key));
    const win = new BrowserWindow({
        icon: APP_ICON,
        ...(saved
            ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
            : { width: 1440, height: 900 }),
        title: 'LBCBot Dashboard',
        backgroundColor: '#0f1621',
        autoHideMenuBar: true,
        webPreferences: {
            partition: DASHBOARD_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: true,
            // Lets the page ask this app for a session token, so it signs itself in instead of showing a web login
            // nobody can complete in an embedded window. One function, nothing else — see the file.
            preload: path.join(__dirname, '..', 'preload', 'dashboard.js'),
        },
    });
    if (saved && saved.maximized) {
        win.maximize();
    }
    dashboardWindows.set(key, win);

    const url = key
        ? `${site}/dashboard-view?dashboardId=${encodeURIComponent(key)}`
        // No id: land on the normal page so the user can pick one, then use its pop-out button.
        : `${site}/dashboard`;
    // The UA comes from the session (see applySessionUserAgent) so it survives every later navigation; it is set
    // on this webContents too because the session value does not reach one already under construction.
    win.webContents.setUserAgent(DASHBOARD_USER_AGENT);
    win.loadURL(url);

    /*
     * Recover a dashboard whose page cannot recover itself.
     *
     * The page heals its own cards, socket and session after a sleep, but only while it is running. If its
     * renderer dies (killed across a sleep, out of memory, a crash) the window is blank and nothing in it can
     * notice; if a load fails (offline at launch, or at a reload) it sits on Chromium's error page. Either way,
     * load it again: it signs itself back in from the credential and rebuilds every card. A renderer that keeps
     * dying is retried slowly, so a page that crashes on load cannot spin.
     */
    let lastCrashReload = 0;
    win.webContents.on('render-process-gone', (_event, details) => {
        const reason = (details && details.reason) || 'unknown';
        log(`Dashboard renderer gone (${reason}) — reloading.`);
        if (win.isDestroyed() || reason === 'clean-exit') return;
        const wait = Date.now() - lastCrashReload < 60000 ? 15000 : 1000;
        lastCrashReload = Date.now();
        setTimeout(() => { if (!win.isDestroyed()) win.webContents.reload(); }, wait);
    });
    win.webContents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
        // -3 is ABORTED: one navigation superseding another, not a failure.
        if (!isMainFrame || code === -3) return;
        log(`Dashboard failed to load (${description || code}) — retrying in 10s.`);
        setTimeout(() => { if (!win.isDestroyed()) win.loadURL(failedUrl || url); }, 10000);
    });

    /*
     * The window-open policy, on the page and INSIDE the Twitch Backstage webview, and the webview guard (hostDashboard).
     *
     * A <webview> is its own webContents, so the host's handler above does not cover it — and the widget sets
     * `allowpopups`, which it needs because parts of Twitch's backstage (sign-in, some pickers) open a window.
     * Left alone, such a popup becomes an unmanaged BrowserWindow with DEFAULT webPreferences: no partition, so
     * a signed-out Twitch, which reads as "the embed made me log in again" for no visible reason.
     */
    hostDashboard(win.webContents);

    // Persist geometry as it changes rather than only on close, so a crash or a forced quit does not lose it.
    const remember = debounce(() => {
        if (win.isDestroyed() || win.isMinimized()) return;
        const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
        store.saveDashboardWindow(key, { ...b, maximized: win.isMaximized(), open: true });
    }, 400);
    win.on('resize', remember);
    win.on('move', remember);
    win.on('maximize', remember);
    win.on('unmaximize', remember);

    win.on('close', () => {
        if (win.isDestroyed()) return;
        const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
        // open:false when the USER closed it, true when we are shutting down — that is the difference between
        // "don't bring this back" and "restore my layout next launch".
        store.saveDashboardWindow(key, { ...b, maximized: win.isMaximized(), open: isQuitting });
    });
    win.on('closed', () => {
        if (dashboardWindows.get(key) === win) {
            dashboardWindows.delete(key);
        }
    });

    log(`Opened dashboard window at ${url}`);
    return { ok: true };
}

/**
 * Reload every open dashboard so each signs in again with the current credential (or shows it has none).
 *
 * Called when the credential CHANGES — an account added, switched to or removed — because a dashboard decides whether it
 * has a session once, during page startup. Without this, connecting leaves every already-open window stranded on the
 * signed-out page until it is closed and reopened, which looks like connecting did not work, and a switch would leave
 * the windows working as the account left behind. `except` is a window that reloads itself (the one whose account menu
 * asked for the switch: its page reloads once it hears back).
 */
function reloadDashboards(except = null) {
    dashboardWindows.forEach((win) => {
        if (!win.isDestroyed() && win.webContents !== except) {
            win.webContents.reload();
        }
    });
}

/**
 * After the account in use changed (added, switched to, removed): listen for its commands, tell LBCBot about its
 * GreenSplit, and load every dashboard window again as it. The STOMP topic is per user, so the old subscription went with
 * the old account (`lbcbot.resetSession`).
 */
async function afterAccountChange({ except = null } = {}) {
    reloadDashboards(except);
    await pushState();
    // Not waited for: a dashboard window asks for its token at once, and LBCBot being slow must not hold the switch.
    if (store.hasCredential()) {
        startDeviceControl()
            .then(() => announceGreenSplit())
            .catch((error) => log(`Listening for commands failed: ${error.message}`))
            // Its first exchange is what finds a credential LBCBot no longer accepts: the row then shows signed out.
            .then(() => pushState());
    }
}

/** Work as another listed account. `except`: a dashboard window that reloads itself. */
async function switchAccount(id, { except = null } = {}) {
    const row = store.accounts().find((r) => r.id === id);
    if (row && !store.getCredential(id)) {
        // Signed out: nothing to work as. Switching would leave every window signed out; it is signed in again instead.
        return { ok: false, signedOut: true, error: `Sign in to ${lbcbot.accountName(id)} again first.` };
    }
    if (store.activeAccountId() === id) {
        return { ok: true };
    }
    if (!lbcbot.useAccount(id)) {
        return { ok: false, error: 'That account is no longer on this computer.' };
    }
    log(`Switched to ${lbcbot.accountName(id)}.`);
    await afterAccountChange({ except });
    return { ok: true };
}

/**
 * Start adding an account (the device flow). Answers once the code is out; the approval is waited for in the
 * background, and when it comes the new account is the one in use (every dashboard window reloads as it).
 */
async function addAccount() {
    const started = await lbcbot.startAddAccount({
        onDone: async (outcome) => {
            if (outcome.ok) {
                log(`Signed in to ${outcome.username || 'the account'} on this computer.`);
                await afterAccountChange();
            } else {
                log(outcome.error);
                await pushState();
            }
            send('add-account-done', outcome);
            // The dashboard menus showing the code learn how it ended too (a success reloads them anyway): whether it
            // worked and why not, never more.
            dashboardWindows.forEach((win) => {
                if (!win.isDestroyed() && onOurSite(win.webContents.getURL())) {
                    win.webContents.send('dashboard-add-account-done', { ok: !!outcome.ok, error: outcome.ok ? null : outcome.error || null });
                }
            });
        },
    });
    if (started.ok) {
        log(`Approve code ${started.userCode} in your browser.`);
    }
    await pushState();
    return started;
}

/** Twitch's own UI (the Stream Together backstage), in-app on the dashboard's logged-in partition. */
let twitchWindow = null;

function openTwitchWindow(target) {
    const url = target || 'https://dashboard.twitch.tv/';
    if (twitchWindow && !twitchWindow.isDestroyed()) {
        twitchWindow.focus();
        twitchWindow.loadURL(url);
        return { ok: true, reused: true };
    }
    twitchWindow = new BrowserWindow({
        icon: APP_ICON,
        width: 1280,
        height: 860,
        title: 'Twitch',
        backgroundColor: '#0e0e10',
        autoHideMenuBar: true,
        webPreferences: {
            partition: DASHBOARD_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    // Twitch's own sign-in runs here when the backstage asks for it, so this window needs the same sticky UA and
    // the same popup policy as a dashboard — it is the window most likely to be told "browser not supported".
    adoptChildWindow(twitchWindow.webContents);
    twitchWindow.webContents.on('did-create-window', (child) => adoptChildWindow(child.webContents));
    watchForIntegrityRejection(twitchWindow.webContents);
    twitchWindow.loadURL(url);
    twitchWindow.on('closed', () => {
        twitchWindow = null;
        twitchSignInPending = false;
    });
    return { ok: true };
}

/**
 * Twitch sign-in for the backstage widget happens in the Twitch window, not in the `<webview>`'s inline form.
 *
 * <h3>The "browser not supported" failure, and what actually causes it</h3>
 *
 * Twitch answers a refused login with passport `error_code: 5025` and logs "Browser not supported - integrity
 * error". Despite the wording it is not about the UA: with the same Electron, UA, client hints and partition, a
 * login failed against one partition and succeeded against a fresh one. What differed was Twitch's DEVICE state
 * on .twitch.tv — the `unique_id` device cookie and integrity storage — which builds that announced a stale
 * Chrome had accumulated failed attempts against. Twitch keeps refusing that device; clearing its Twitch data
 * makes it a new device, and the login goes through (verified on Windows, Electron 43). See
 * {@link watchForIntegrityRejection}, which does that clear automatically.
 *
 * <h3>Why a separate window at all</h3>
 *
 * Signed out, dashboard.twitch.tv renders its login inline with no navigation to hook, and a login form squeezed
 * into a dashboard card is a poor place to type a password and a 2FA code. So a signed-out backstage opens the
 * Twitch window instead. It shares the partition, so the `auth-token` cookie it earns is the embed's too; the
 * cookie watcher then closes that window and reloads the embeds, which come back signed in.
 */
const TWITCH_AUTH_COOKIE = 'auth-token';
/*
 * The sign-in page: LBCBot's OAuth authorize URL, which redirects to Twitch's login.
 *
 * This is the path verified end to end on a clean device, and it leaves the same full `auth-token` web session on
 * .twitch.tv as any Twitch login — all the backstage needs. The cookie lands the moment the password is accepted,
 * before the consent screen, and the cookie watcher closes the window right then, so nothing is authorized here.
 */
const TWITCH_LBCBOT_CLIENT_ID = 'si19qnvsuhkwcm97xwoonntwz36bq9';
const TWITCH_LOGIN_URL = 'https://id.twitch.tv/oauth2/authorize?' + new URLSearchParams({
    client_id: TWITCH_LBCBOT_CLIENT_ID,
    response_type: 'code',
    redirect_uri: `${sites.DEFAULT_SITE_URL}/auth`,
    scope: 'user:read:email',
    force_verify: 'true',
    state: 'desktop-backstage-signin',
}).toString();

/** Set once the Twitch device data has been reset this run, so a login that still fails cannot loop the reset. */
let twitchDeviceReset = false;

/** Forget this partition's Twitch device: every .twitch.tv cookie and the storage of Twitch's own origins. */
async function clearTwitchDeviceData() {
    const s = session.fromPartition(DASHBOARD_PARTITION);
    const cookies = (await s.cookies.get({})).filter((c) => /(^|\.)twitch\.tv$/i.test((c.domain || '').replace(/^\./, '')));
    await Promise.all(cookies.map((c) => s.cookies
        .remove(`https://${c.domain.replace(/^\./, '')}${c.path || '/'}`, c.name)
        .catch(() => {})));
    const origins = ['www.twitch.tv', 'dashboard.twitch.tv', 'id.twitch.tv', 'passport.twitch.tv', 'gql.twitch.tv', 'm.twitch.tv'];
    await Promise.all(origins.map((o) => s.clearStorageData({ origin: `https://${o}` }).catch(() => {})));
    await s.flushStorageData();
}

/**
 * Recover from Twitch refusing this device: on its "integrity error", reset the device once and retry sign-in.
 *
 * Twitch's login page logs the refusal to its console ("Browser not supported - integrity error"), which is the
 * one place it is readable from here — the passport response body is not visible to webRequest. Once per app run:
 * if a fresh device is refused too, the cause is something else and repeating the reset would only loop.
 */
function watchForIntegrityRejection(contents) {
    contents.on('console-message', async (event, _level, legacyMessage) => {
        const message = (event && event.message) || legacyMessage || '';
        if (twitchDeviceReset || !/integrity error/i.test(message)) {
            return;
        }
        twitchDeviceReset = true;
        log('Twitch refused this device ("browser not supported"). Resetting its Twitch data and retrying sign-in.');
        await clearTwitchDeviceData();
        if (!contents.isDestroyed()) {
            contents.loadURL(TWITCH_LOGIN_URL);
        }
    });
}

/** Backstage webviews currently attached, so a completed sign-in can reload them all. */
const backstageGuests = new Set();

/** True while the Twitch window is open for a sign-in WE started, so only that window is closed afterwards. */
let twitchSignInPending = false;

async function twitchSignedIn() {
    const cookies = await session.fromPartition(DASHBOARD_PARTITION).cookies.get({
        domain: 'twitch.tv',
        name: TWITCH_AUTH_COOKIE,
    });
    return cookies.length > 0;
}

/**
 * Track a backstage webview so a completed sign-in can reload it.
 *
 * Deliberately does NOT open the sign-in window by itself. It used to, on every signed-out load, which put a
 * window on screen next to each card's own Twitch login form — several login forms, only one of which worked.
 * Now a signed-out card shows a single "Sign in to Twitch" button (frontend), and that click is the only thing
 * that opens the window (see windowOpenPolicy).
 */
function watchBackstageSignIn(guest) {
    backstageGuests.add(guest);
    guest.once('destroyed', () => backstageGuests.delete(guest));
}

/** The card's sign-in button: one window, focused if already open so a second click cannot wipe a half-typed login. */
function openTwitchSignIn() {
    if (twitchSignInPending && twitchWindow && !twitchWindow.isDestroyed()) {
        twitchWindow.focus();
        return;
    }
    log('Opening Twitch sign-in.');
    twitchSignInPending = true;
    openTwitchWindow(TWITCH_LOGIN_URL);
}

/**
 * Call once at startup: finishes a backstage sign-in the moment Twitch hands the partition its session cookie.
 *
 * Acts only on the signed-out → signed-in edge. Twitch rewrites `auth-token` while already signed in, and
 * reloading every backstage on each rewrite would loop a streamer's embed mid-stream.
 */
function watchTwitchSessionCookie() {
    let signedIn = true; // Assume signed in until checked, so a rewrite during the check cannot trigger a reload.
    twitchSignedIn().then((value) => { signedIn = value; }, () => { signedIn = false; });
    session.fromPartition(DASHBOARD_PARTITION).cookies.on('changed', (_event, cookie, cause, removed) => {
        if (cookie.name !== TWITCH_AUTH_COOKIE || !/(^|\.)twitch\.tv$/i.test(cookie.domain || '')) {
            return;
        }
        // An overwrite arrives as a removal (cause "overwrite") followed by an add — still signed in throughout.
        // Any other removal is a real sign-out or expiry.
        if (removed) {
            if (!/overwrite/.test(cause)) {
                signedIn = false;
            }
            return;
        }
        if (signedIn) {
            return;
        }
        signedIn = true;
        log('Signed in to Twitch — reloading the backstage.');
        if (twitchSignInPending && twitchWindow && !twitchWindow.isDestroyed()) {
            twitchWindow.close();
        }
        twitchSignInPending = false;
        backstageGuests.forEach((guest) => {
            if (!guest.isDestroyed()) {
                guest.reload();
            }
        });
    });
}

/** Trailing debounce. Resize and move fire per frame; writing settings.json that often would be absurd. */
function debounce(fn, ms) {
    let t = null;
    return (...args) => {
        if (t) clearTimeout(t);
        t = setTimeout(() => { t = null; fn(...args); }, ms);
    };
}

function buildServices() {
    lbcbot = new LbcBot({ onLog: log });

    updater = new Updater({
        onLog: log,
        marks: markStore(app.getPath('userData')),
        onStatus: (status) => send('update-status', status),
    });

    // One ObsBridge per OBS connection (obsconnections.js): the source PC's and the streaming PC's, say.
    obs = new ObsConnections({
        store: {
            list: () => store.obsConnections(),
            save: (list) => store.saveObsConnections(list),
            password: (id) => store.getObsPasswordFor(id),
            setPassword: (id, value) => store.setObsPasswordFor(id, value),
            deletePassword: (id) => store.setObsPasswordFor(id, null),
            settings: () => store.settings(),
        },
        makeBridge: (conn, hooks) => {
            const bridge = new ObsBridge(hooks);
            // Set up from the start, so one never connected yet (disconnected by hand) still answers a stats watch
            // with "not connected" instead of staying silent like an app with no OBS at all.
            bridge.url = conn.url;
            return bridge;
        },
        onLog: log,
        onStatus: (status) => {
            send('obs-status', status);
            if (vtuber) vtuber.obsChanged();
        },
        onObsEvent: async (event) => {
            // OBS -> LBCBot, from every OBS, tagged with which one (obsId, name). Fire and forget: a
            // failed post must not stall the OBS event stream, and the user will see it in the log.
            const result = await lbcbot.postObsEvent(event);
            if (!result.ok) {
                log(`Could not forward ${event.eventType}: ${result.error || result.status}`);
            }
        },
        // Live stats for a dashboard that is watching, each tagged obsId + name + the connections list. Not logged on failure: one
        // every 2 s would bury the log, and the dashboard already says when none arrive.
        onStats: async (payload, options) => {
            if (store.hasCredential()) await lbcbot.postObsStats(payload, options);
        },
    });

    // The VTuber page's frames go out through the OBS connections above (vtuber.js), to the overlays that follow a face. Its record (the
    // last 2 minutes, saved on a press) goes to the app's own data folder, never to a path the page names.
    const recordDir = path.join(app.getPath('userData'), RECORD_DIR);
    const shortcuts = TEST.hidden ? testShortcuts() : globalShortcut;
    vtuber = new Vtuber({
        record: {
            dir: recordDir,
            app: { name: 'LBCBot', version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch, electron: process.versions.electron, chrome: process.versions.chrome },
        },
        onRecord: (saved) => {
            lastRecord = saved.file;
            send('vtuber-record-saved', { name: saved.name, file: saved.file, frames: saved.frames, seconds: saved.seconds });
        },
        bridges: () => obs.bridges.values(),
        readFollowing: async () => {
            if (TEST.following) {
                const ids = new Set(TEST.following.split(',').map((x) => x.trim()).filter(Boolean));
                return { following: ids, all: ids };
            }
            if (!store.hasCredential()) return null;
            const result = await lbcbot.getOverlays();
            return result.ok ? followingOf(result.data) : null;
        },
        shortcuts,
        load: () => store.vtuber(),
        save: (value) => store.saveVtuber(value),
        onStatus: (status) => send('vtuber-status', status),
        onLog: log,
    });

    if (process.platform === 'win32') {
        sound = new SoundPresets({
            helper: TEST.hidden ? testSound() : new SoundHelper({ onLog: log }),
            load: () => store.sound(),
            save: (value) => store.saveSound(value),
            shortcuts,
            onChange: () => { send('sound-status', sound.status); showSoundTray(); },
            tell: (title, content) => { if (soundTray) soundTray.displayBalloon({ title, content, iconType: 'warning' }); },
            onLog: log,
        });
    }

    greensplit = new GreenSplitBridge({
        settings: () => store.settings(),
        token: () => store.getGreensplitToken(),
        onLog: log,
        onStatus: (status) => send('greensplit-status', status),
        onConnected: () => announceGreenSplit(),
        onGreenSplitEvent: async (event, { signal }) => {
            // GreenSplit -> LBCBot. The bridge sends these one at a time (so a split's SPLIT, GOLD and PACE arrive in
            // that order), bounds each with `signal`, and logs failures once per spell rather than once per trigger.
            // Without a credential there is nowhere to send them, and the account chip already says so.
            if (!store.hasCredential()) {
                return { ok: true };
            }
            return lbcbot.postGreenSplitEvent(event, { signal });
        },
    });
}

/**
 * The GreenSplit integration record's PUTs and DELETEs, one at a time in the order they were asked for — so a PUT still
 * in flight from a hello cannot land after the user's Disconnect and bring the record back. Each step decides when it
 * runs, not when it was queued, so a PUT queued before a Disconnect finds GreenSplit off and does nothing.
 */
let integrationCalls = Promise.resolve();
function integrationCall(step) {
    integrationCalls = integrationCalls.then(step).catch((error) => log(`GreenSplit setup call failed: ${error.message}`));
    return integrationCalls;
}

/**
 * Tell LBCBot GreenSplit is set up here, so the website shows its triggers and actions. On every hello, and again when
 * LBCBot is connected after GreenSplit already was.
 */
function announceGreenSplit() {
    return integrationCall(async () => {
        if (!greensplit || !greensplit.connected || !store.hasCredential()) {
            return;
        }
        const result = await lbcbot.putIntegration('greensplit', { appVersion: greensplit.appVersion || '' });
        if (!result.ok) {
            log(`Could not tell LBCBot that GreenSplit is set up: ${result.error || result.status}`);
        }
    });
}

/** Tell LBCBot GreenSplit is off here, so the website stops offering GreenSplit triggers it can no longer fire. */
function withdrawGreenSplit() {
    return integrationCall(async () => {
        if (!store.hasCredential()) {
            return;
        }
        const result = await lbcbot.deleteIntegration('greensplit');
        if (!result.ok) {
            log(`Could not tell LBCBot that GreenSplit is off: ${result.error || result.status}`);
        }
    });
}

/** LBCBot -> OBS / GreenSplit. Started once there is a credential, and restarted whenever one is obtained. */
async function startDeviceControl() {
    const started = await lbcbot.startDeviceControl(
        (command) => routeDeviceCommand(command, { obs, greensplit, onLog: log }),
    );
    if (!started) {
        log('Not listening for OBS or GreenSplit commands yet — connect to LBCBot first.');
    }
}

async function pushState() {
    send('state', {
        settings: store.settings(),
        lbcbotConnected: store.hasCredential(),
        obsConnected: obs ? obs.connected : false,
        // Each OBS connection, its state and its stream's (obsconnections.js `status`). Never a password.
        obs: obs ? obs.status : null,
        userId: lbcbot ? lbcbot.userId : null,
        // The accounts without their credentials, and the code of a sign-in waiting for its approval.
        accounts: store.accounts(),
        accountsFull: store.accountsFull(),
        maxAccounts: MAX_ACCOUNTS,
        adding: lbcbot && lbcbot.adding ? { userCode: lbcbot.adding.userCode, verificationUri: lbcbot.adding.verificationUri } : null,
        // Never the token: whether one is saved is in `greensplit.configured`.
        greensplit: greensplit ? greensplit.status : null,
    });
}

/**
 * Whether an IPC call comes from one of our dashboard windows while it shows our own site: a window that has navigated
 * anywhere else (a sign-in page, a link) gets nothing.
 */
function fromOurDashboard(event) {
    const fromDashboard = [...dashboardWindows.values()].some(
        (win) => !win.isDestroyed() && win.webContents.id === event.sender.id,
    );
    return fromDashboard && onOurSite(event.senderFrame && event.senderFrame.url);
}

function registerIpc() {
    /*
     * A dashboard window's page asking for a session token (the preload's `lbcbotDesktop.sessionToken`).
     *
     * The exchange happens here, so the window only ever holds an hour-long token: until 1.0.14 the preload seeded the
     * machine's credential itself into the page's localStorage, which sits on disk unencrypted in the window's
     * partition — exactly what credential-stealing malware reads — and undid the OS keychain that guards it here.
     *
     * Answered only to our own dashboard windows, and only while they show our own site: a window that has navigated
     * anywhere else (a sign-in page, a link) gets nothing.
     */
    ipcMain.handle('dashboard-session', async (event, fresh) => {
        if (!fromOurDashboard(event)) {
            return null;
        }
        const hadCredential = store.hasCredential();
        const session = await lbcbot.session({ fresh: fresh === true });
        if (!session && hadCredential && !store.hasCredential()) {
            pushState(); // the API refused the credential just now: the account menu says to sign in again
        }
        return session;
    });

    /*
     * The account menu of a dashboard window's page (2026-11-20): this computer's accounts, a switch, an add. Same guard
     * as the token. The list carries names and ids only, never a credential; a switch reloads every other dashboard
     * window here, and the asking page reloads itself once this answers.
     */
    ipcMain.handle('dashboard-accounts', async (event) => (fromOurDashboard(event) ? store.accounts() : null));
    ipcMain.handle('dashboard-switch-account', async (event, id) => {
        if (!fromOurDashboard(event) || typeof id !== 'string') {
            return { ok: false };
        }
        return switchAccount(id, { except: event.sender });
    });
    ipcMain.handle('dashboard-add-account', async (event) => {
        if (!fromOurDashboard(event)) {
            return { ok: false };
        }
        return addAccount();
    });

    ipcMain.handle('get-state', async () => {
        await pushState();
        // The update status is returned rather than only pushed: a check can finish before the renderer has
        // mounted, and an update that is ready to install must not be invisible until the next six-hour tick.
        return { settings: store.settings(), logLines, update: updater.status, version: app.getVersion() };
    });

    ipcMain.handle('check-for-updates', async () => {
        updater.check();
        return updater.status;
    });

    // The newer-version notice (notify-only: the Mac, macFeed.js; a Linux .deb): its fixed dmg or .deb in the browser, only while a newer
    // version is out. A test run (no window) notes it instead of opening a browser.
    ipcMain.handle('open-update-download', async () => {
        if (updater.status.state !== 'available') return { ok: false, error: 'No newer version is out.' };
        const url = updateMode().download || macDownloadUrl();
        if (TEST.hidden) {
            log(`Update: test run, not opening ${url}`);
            return { ok: true, url };
        }
        await shell.openExternal(url);
        return { ok: true, url };
    });

    ipcMain.handle('restart-for-update', async () => {
        // A capture session's files are closed first (10 s at most), as a quit does: the installer closes LBCBot
        // within seconds and would cut them off. The pane already says the install is starting.
        if (updater.status.state === 'ready' && capture && capture.s) {
            await Promise.race([capture.stop('update'), new Promise((r) => { setTimeout(r, 10000); })]);
        }
        return updater.restartAndInstall();
    });

    ipcMain.handle('update-settings', async (_event, rawPatch) => {
        // GreenSplit's address and on/off change only through connect/disconnect/forget below: the address is where
        // the keychain token gets sent, so the renderer never gets to write it unchecked.
        const { greensplitUrl, greensplitEnabled, ...patch } = rawPatch || {};
        // The OBS connections change only through the OBS calls below (store.js LOCKED), never a patch.
        const updated = store.update(patch);
        greensplit.settingsChanged(); // a new LiveSplit adapter port takes effect at once
        await pushState();
        return updated;
    });

    // The account menu's accounts: add one (the device flow), switch to one, remove one.
    ipcMain.handle('add-account', async () => addAccount());

    ipcMain.handle('switch-account', async (_event, id) => switchAccount(String(id)));

    ipcMain.handle('remove-account', async (_event, rawId) => {
        const id = String(rawId);
        const row = store.accounts().find((r) => r.id === id);
        if (!row) {
            return { ok: false };
        }
        const name = row.username || 'the account';
        const { revoked, wasActive } = await lbcbot.removeAccount(id);
        log(revoked
            ? `Removed ${name} from this computer and revoked its access.`
            : `Removed ${name} from this computer. LBCBot couldn't be reached to revoke its access: do that under Connected apps on the website.`);
        if (wasActive) {
            // Same reason as on a switch: a dashboard left open would keep working as an account this computer no
            // longer holds, which is exactly what removing it should not leave behind.
            await afterAccountChange();
        } else {
            await pushState();
        }
        return { ok: true, revoked };
    });

    /*
     * The OBS connections (obsconnections.js). A PC is added from the last scan's rows by address, or from an address
     * typed by hand; a password typed for it goes to that one address only. A saved connection's address never changes
     * (a new address is a new connection), so a renderer can't point a saved password anywhere else.
     */
    ipcMain.handle('obs-connect', async (_event, { id, password } = {}) => {
        const ok = await obs.connect(String(id), password ? String(password) : '');
        await pushState();
        const row = obs.status.connections.find((c) => c.id === String(id));
        return { ok, state: row ? row.state : 'off', error: row ? row.error : null };
    });

    ipcMain.handle('obs-disconnect', async (_event, id) => {
        await obs.disconnect(String(id));
        await pushState();
        return true;
    });

    let lastObsScan = [];
    ipcMain.handle('find-obs', async () => {
        try {
            lastObsScan = await obsDiscovery.discover();
            obs.noteScan(lastObsScan);
        } catch (error) {
            log(`Could not search the network for OBS: ${error.message}`);
            lastObsScan = [];
        }
        return lastObsScan;
    });

    // `{ host }` adds a PC from the last scan; `{ address }` one typed by hand. Either may carry its password.
    ipcMain.handle('add-obs', async (_event, { host, address, password } = {}) => {
        let wanted;
        if (host) {
            const row = lastObsScan.find((r) => r.host === String(host));
            if (!row) {
                return { ok: false, error: 'Search again: that PC is no longer in the list.' };
            }
            wanted = { url: row.url, reported: row.name || '', local: row.local };
        } else {
            wanted = { url: String(address || ''), reported: '', local: false };
        }
        const result = await obs.add({ ...wanted, password: password ? String(password) : '' });
        await pushState();
        return result;
    });

    ipcMain.handle('remove-obs', async (_event, id) => {
        const ok = await obs.remove(String(id));
        await pushState();
        return ok;
    });

    ipcMain.handle('rename-obs', async (_event, { id, name } = {}) => {
        const ok = obs.rename(String(id), String(name || ''));
        await pushState();
        return ok;
    });

    ipcMain.handle('move-obs', async (_event, { id, delta } = {}) => {
        const ok = obs.move(String(id), Number(delta));
        await pushState();
        return ok;
    });

    // Start or stop the stream on one OBS. The Undo window before a stop lives in the renderer.
    ipcMain.handle('set-streaming', async (_event, { id, on } = {}) => obs.setStreaming(id ? String(id) : null, Boolean(on)));

    /*
     * Turn GreenSplit on. `pasted` is a Connection URL straight from GreenSplit (or empty to reconnect with the saved
     * one): its address goes into settings and its token into the keychain, so the renderer never gets the token back.
     */
    ipcMain.handle('connect-greensplit', async (_event, pasted) => {
        if (pasted) {
            const parsed = parseConnectionUrl(pasted);
            if (!parsed.ok) {
                return { ok: false, error: parsed.error };
            }
            store.update({ greensplitUrl: parsed.url });
            await store.setGreensplitToken(parsed.token);
        }
        if (!greensplit.configured()) {
            return { ok: false, error: 'Paste the Connection URL from GreenSplit.' };
        }
        store.update({ greensplitEnabled: true });
        greensplit.connect();
        await pushState();
        return { ok: true };
    });

    /**
     * Turn GreenSplit off, and keep it off across restarts — and tell LBCBot, so the website stops offering GreenSplit
     * triggers it can no longer fire. The setup stays, so Connect turns it straight back on.
     */
    ipcMain.handle('disconnect-greensplit', async () => {
        store.update({ greensplitEnabled: false });
        greensplit.disconnect();
        log('Disconnected from GreenSplit.');
        await withdrawGreenSplit();
        await pushState();
        return true;
    });

    /** Forget the GreenSplit setup entirely: address and token gone, back to "Not set up". */
    ipcMain.handle('forget-greensplit', async () => {
        greensplit.disconnect();
        store.update({ greensplitUrl: '', greensplitEnabled: false });
        await store.setGreensplitToken(null);
        log('Forgot the GreenSplit setup on this computer.');
        await withdrawGreenSplit();
        await pushState();
        return true;
    });

    ipcMain.handle('get-overlays', async () => {
        const result = await lbcbot.getOverlays();
        return result.ok ? result.data : [];
    });

    // Overlays go into the first OBS in the list.
    ipcMain.handle('get-scenes', async () => (obs.first ? obs.first.getSceneList() : []));

    /** Open (or focus) the dashboard window. `dashboardId` is optional — without it the picker page loads. */
    ipcMain.handle('open-dashboard', async (_event, dashboardId) => openDashboardWindow(dashboardId));

    /** The dashboards this user has, so the renderer can offer them by name rather than by id. */
    ipcMain.handle('get-dashboards', async () => {
        const result = await lbcbot.getDashboards();
        return result.ok ? result.data : [];
    });

    /** Linked streaming platforms (Twitch / YouTube / Spotify) for this account. */
    ipcMain.handle('get-platforms', async () => {
        const id = store.activeAccountId();
        const result = await lbcbot.getPlatforms();
        if (!result.ok) {
            return null;
        }
        // The account list's name and platform for the account in use, from this answer (no call of its own).
        if (result.data && id === store.activeAccountId() && store.updateAccount(id, {
            username: result.data.username,
            platform: result.data.loginPlatform || result.data.mainPlatform,
        })) {
            pushState();
        }
        return result.data;
    });

    /**
     * Send the user to the website to link or unlink a platform.
     *
     * Deliberately the site's own Integrations page rather than building the OAuth URL here. That URL needs the
     * provider client ids and the exact scope list, which live in the frontend's runtime config and change —
     * duplicating them into a shipped desktop binary means a stale copy that fails silently the next time a
     * scope is added, and an installed app is the hardest thing in the system to update.
     *
     * The system browser, not an app window: this is an OAuth consent screen, and consent should happen somewhere
     * the user can see the real address bar.
     */
    ipcMain.handle('open-integrations', async () => {
        const site = store.endpoints().siteUrl;
        if (!site) {
            return { ok: false, error: 'No website URL configured.' };
        }
        await shell.openExternal(`${site}/integrations`);
        return { ok: true };
    });

    /* --------------------------------------------------------------- stream templates */

    ipcMain.handle('get-stream-templates', async () => {
        const result = await lbcbot.getStreamTemplates();
        return result.ok ? result.data : [];
    });

    ipcMain.handle('save-stream-template', async (_event, { id, template }) => {
        const result = await lbcbot.saveStreamTemplate(id, template);
        if (!result.ok) {
            log(`Could not save the template: ${result.error || result.status}`);
        }
        return result;
    });

    ipcMain.handle('delete-stream-template', async (_event, id) => {
        const result = await lbcbot.deleteStreamTemplate(id);
        if (!result.ok) {
            log(`Could not delete the template: ${result.error || result.status}`);
        }
        return result;
    });

    ipcMain.handle('link-stream-template', async (_event, { id, linkedTemplateId }) => {
        const result = await lbcbot.linkStreamTemplate(id, linkedTemplateId);
        if (!result.ok) {
            log(`Could not link the templates: ${result.error || result.status}`);
        }
        return result;
    });

    /**
     * Apply a template. The per-platform outcomes are logged as well as returned: the renderer shows them
     * inline, but "Twitch updated, YouTube skipped" is exactly the sort of thing worth being able to scroll
     * back to afterwards.
     */
    ipcMain.handle('apply-stream-template', async (_event, id) => {
        const result = await lbcbot.applyStreamTemplate(id);
        if (!result.ok) {
            log(`Could not apply the template: ${result.error || result.status}`);
            return result;
        }
        ['twitch', 'youtube'].forEach((platform) => {
            const outcome = result.data && result.data[platform];
            if (outcome && outcome.attempted) {
                log(`${platform}: ${outcome.message}`);
            }
        });
        return result;
    });

    ipcMain.handle('search-twitch-categories', async (_event, query) => {
        const result = await lbcbot.searchTwitchCategories(query);
        // The shape is Twitch's own { data: [ { id, name, box_art_url } ] }.
        return result.ok && result.data && Array.isArray(result.data.data) ? result.data.data : [];
    });

    /*
     * The VTuber page. Its frames are fire-and-forget (send, not invoke: 30 a second, nothing to answer), taken only from this app's own
     * window; vtuber.js checks each one. The camera itself runs in the page: here are its saved settings, Start and Stop, the moods.
     */
    const fromOwnWindow = (event) => !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
    ipcMain.on('vtuber-frame', (event, frame, reading) => {
        if (fromOwnWindow(event)) vtuber.frame(frame, reading);
    });
    ipcMain.handle('vtuber-get', async (event) => {
        if (!fromOwnWindow(event)) return null;
        return { settings: await vtuber.settings(), status: vtuber.status, platform: process.platform, timing: vtuber.timing(), testRun: TEST_RUN };
    });
    // "Save the last 2 minutes": main picks the file (the record folder, a new name each time); "Show it" opens that folder at the last one.
    ipcMain.handle('vtuber-save-record', async (event) => (fromOwnWindow(event) ? vtuber.saveRecord('button') : null));
    ipcMain.handle('vtuber-show-record', async (event) => {
        if (fromOwnWindow(event) && lastRecord) shell.showItemInFolder(lastRecord);
    });
    ipcMain.handle('vtuber-test-run-done', async (event, result) => {
        if (!TEST_RUN || !fromOwnWindow(event)) return;
        finishTestRun(result);
    });
    if (TEST_RUN) {
        // (Never left running: a camera that doesn't start, or a page that never answers, still ends it.)
        setTimeout(() => finishTestRun({ ok: false, why: 'The test run took too long.' }), (TEST_RUN.seconds + 180) * 1000).unref();
    }
    ipcMain.handle('vtuber-update', async (event, patch) => (fromOwnWindow(event) ? vtuber.update(patch) : null));
    ipcMain.handle('vtuber-start', async (event) => {
        if (!fromOwnWindow(event)) return { ok: false };
        // (A Stop while the system asks about the camera, or the window closed, and this Start lands nowhere.)
        const gen = vtuber.gen;
        const camera = await cameraAllowed();
        if (!camera.ok) return camera;
        if (gen !== vtuber.gen || !fromOwnWindow(event)) return { ok: false, stopped: true };
        // (Tracking goes on behind OBS, the window covered or minimized: Chromium would otherwise slow its timers.)
        mainWindow.webContents.setBackgroundThrottling(false);
        const status = await vtuber.start(gen);
        if (!status.tracking) {
            if (fromOwnWindow(event)) mainWindow.webContents.setBackgroundThrottling(!captureAwake);
            return { ok: false, stopped: true };
        }
        // (A capture session that stopped while this started throttled the page before tracking was on: not now it is.)
        if (fromOwnWindow(event)) mainWindow.webContents.setBackgroundThrottling(false);
        return { ok: true, status };
    });
    ipcMain.handle('vtuber-stop', async (event) => {
        if (!fromOwnWindow(event)) return null;
        // (A capture session still running keeps the page's pace: its stream mode records behind the game.)
        mainWindow.webContents.setBackgroundThrottling(!captureAwake);
        return vtuber.stop();
    });
    ipcMain.handle('vtuber-refresh', async (event) => (fromOwnWindow(event) ? vtuber.refresh() : null));
    ipcMain.handle('vtuber-mood', async (event, mood) => (fromOwnWindow(event) ? vtuber.pressMood(mood) : null));
    // (Either page recording a shortcut: both let theirs go.)
    const holdKeys = (on) => {
        if (sound) sound.holdShortcuts(on === true);
        return vtuber.holdKeys(on === true);
    };
    ipcMain.handle('vtuber-hold-keys', async (event, on) => (fromOwnWindow(event) ? holdKeys(on) : null));
    if (sound) {
        const handleSound = (channel, answer) => ipcMain.handle(channel, async (event, ...args) => (fromOwnWindow(event) ? answer(...args) : null));
        handleSound('sound-get', () => sound.read());
        handleSound('sound-capture', () => sound.capture());
        handleSound('sound-save', (preset, at) => sound.put(preset, Number.isInteger(at) && at >= 0 ? at : null));
        handleSound('sound-remove', (id) => sound.remove(String(id)));
        handleSound('sound-use', (id) => sound.use(String(id)));
        handleSound('sound-undo', () => sound.undo());
        handleSound('sound-hold-keys', async (on) => { await holdKeys(on); return sound.status; });
    }
    ipcMain.handle('vtuber-camera-settings', async (event) => {
        const url = CAMERA_SETTINGS[process.platform];
        if (fromOwnWindow(event) && url) await shell.openExternal(url);
    });

    /*
     * The Capture card (CAP-2): only from the app window's own page (its top frame, at its own file:// URL), only with the test tools on.
     * Every argument is checked here and again in vtuberCapture.js; the page names no file and no folder. The session's status goes back to
     * that page each second (it shows the recording on every pane), and a session stops if that page goes away (createWindow).
     */
    const fromMainPage = (event) => !!mainWindow && !mainWindow.isDestroyed() && fromPage(event, mainWindow.webContents, MAIN_PAGE);
    const fromCardPage = (event) => fromMainPage(event) && store.settings().testTools === true;
    ipcMain.handle('vtuber-capture-get', async (event, cameras) => {
        if (!fromMainPage(event)) return null;
        // (Test tools off: the card stays hidden, unless a session still runs, which it always shows.)
        if (!store.settings().testTools && !capture.s) return { on: false };
        // (The ticked cameras' names (the card's), or a count: room() checks either.)
        const ask = Number.isInteger(cameras) || (cameras && typeof cameras === 'object' && Array.isArray(cameras.names)) ? cameras : 1;
        return {
            on: true, status: capture.status(), moves: MOVES, standins: capture.offered.map((x, i) => ({ i, fps: x.fps })), disk: await capture.room(ask),
            prefs: prefsOut(store.capture()),
            // (CAP-7p: the last finished session, for its phone video: one session.json read, on the card's refresh only.)
            last: await lastSession(captureRoot(), capture.s ? capture.s.id : null).catch(() => null),
        };
    });
    // (CAP-S: the card's cap, ticks and Front, autosaved; checked in vtuberCapture.js. Only from the card's page with the tools on.)
    ipcMain.handle('vtuber-capture-prefs', async (event, raw) => {
        if (!fromCardPage(event)) return { ok: false, why: 'Not allowed.' };
        const r = cleanPrefs(raw, store.capture());
        if (r.why) return { ok: false, why: r.why };
        store.saveCapture(r.patch);
        return { ok: true, prefs: prefsOut(store.capture()) };
    });
    let phoneBusy = false; // (a phone video being added: no new recording meanwhile)
    ipcMain.handle('vtuber-capture-start', async (event, raw) => {
        if (!fromCardPage(event)) return { ok: false, why: 'Not allowed.' };
        // (Only from a window on screen, where the recording shows: never from one hidden or tucked away.)
        if (!TEST.hidden && !(mainWindow.isVisible() && !mainWindow.isMinimized())) return { ok: false, why: 'Not allowed.' };
        if (phoneBusy) return { ok: false, why: 'A phone video is being added: wait for it to finish.' };
        const card = cleanCardStart(raw, capture.offered);
        if (card.why) return { ok: false, why: card.why };
        if (card.cameras.some((c) => c.deviceId)) {
            const camera = await cameraAllowed();
            if (!camera.ok) return { ok: false, why: "LBCBot isn't allowed to use the camera.", blocked: true };
        }
        // (Checked again after the camera prompt: a window hidden or minimized while it was open never starts a recording.)
        if (!fromCardPage(event)) return { ok: false, why: 'Not allowed.' };
        if (!TEST.hidden && !(mainWindow.isVisible() && !mainWindow.isMinimized())) return { ok: false, why: 'Not allowed.' };
        if (phoneBusy) return { ok: false, why: 'A phone video is being added: wait for it to finish.' };
        return capture.start(card);
    });
    // (Stop is taken from the page with the tools off too: a session can always be stopped from where it's shown.)
    ipcMain.handle('vtuber-capture-stop', async (event) => (fromMainPage(event) ? capture.stop('stopped') : null));
    /*
     * CAP-7p: his phone's own MP4 added to a finished session as one more camera (main/vtuberCapturePhone.js reads, checks and copies it).
     * The page names only the session; main asks for the file in its own dialog. One at a time; never while a session records.
     */
    const SESSION_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
    ipcMain.handle('vtuber-capture-phone-add', async (event, id) => {
        if (!fromCardPage(event) || typeof id !== 'string' || !SESSION_ID.test(id)) return { ok: false, why: 'Not allowed.' };
        if (phoneBusy) return { ok: false, code: 'busy', why: 'A video is being added already.' };
        if (capture.active()) return { ok: false, code: 'running', why: 'Stop the recording first.' }; // (CAP-7p2: or one starting)
        phoneBusy = true;
        try {
            const pick = await dialog.showOpenDialog(mainWindow, {
                title: 'Add a phone video', buttonLabel: 'Add', properties: ['openFile'],
                filters: [{ name: 'Videos', extensions: ['mp4', 'MP4', 'm4v', 'mov', 'MOV'] }, { name: 'All files', extensions: ['*'] }],
            });
            if (pick.canceled || !pick.filePaths || !pick.filePaths[0]) return { ok: false, canceled: true };
            if (!fromCardPage(event)) return { ok: false, why: 'Not allowed.' };
            const send = (p) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('vtuber-capture-phone', { id, phase: p.phase, done: p.done }); };
            return await addPhoneVideo({
                root: captureRoot(), id, file: pick.filePaths[0], onProgress: send, log, running: capture.active(),
                freeBytes: async (dir) => { const s = await require('node:fs').promises.statfs(dir); return s.bavail * s.bsize; },
            });
        } finally { phoneBusy = false; }
    });
    ipcMain.handle('vtuber-capture-phone-remove', async (event, id, k) => {
        if (!fromCardPage(event) || typeof id !== 'string' || !SESSION_ID.test(id) || !Number.isInteger(k)) return { ok: false, why: 'Not allowed.' };
        // (CAP-7p2: Undo takes the add's guard, so a second press while the first runs is turned away, never run beside it.)
        if (phoneBusy) return { ok: false, code: 'busy', why: 'A video is being added already.' };
        phoneBusy = true;
        try { return await removePhoneVideo({ root: captureRoot(), id, k, log }); } finally { phoneBusy = false; }
    });
    // (A mark too: only a running session takes one, and only one started with the tools on can run.)
    ipcMain.handle('vtuber-capture-mark', async (event, move, at, by) => (fromMainPage(event) ? capture.mark(move, at, by) : { ok: false, why: 'Not allowed.' }));

    /**
     * One-click overlay setup: mint a scoped overlay key, build the component-view URL, and hand it straight to OBS.
     * The URL is never shown or copied anywhere. An overlay with a background goes in as two sources, round the game.
     */
    ipcMain.handle('add-overlay-to-obs', async (_event, { overlayId, overlayName, sceneName, width, height, widgets }) => {
        const target = obs.first;
        if (!target || !target.connected) {
            return { ok: false, error: 'Not connected to OBS.' };
        }
        const key = await lbcbot.createOverlayKey(overlayId, `OBS browser source - ${overlayName || overlayId}`);
        if (!key.ok || !key.data || !key.data.credential) {
            return { ok: false, error: 'Could not create an overlay key.' };
        }

        // Same base64 `data` packing the browser builds, so the component view parses it with no special case.
        const payload = Buffer.from(JSON.stringify({ key: key.data.credential, overlayId })).toString('base64');
        const siteUrl = store.endpoints().siteUrl;
        const url = `${siteUrl}/component-view?isComponentView=true&componentType=OVERLAY&data=${payload}`;

        try {
            const result = await target.addOverlay({
                sceneName,
                inputName: `LBCBot - ${overlayName || overlayId}`,
                url,
                width,
                height,
                widgets,
            });
            log(`${result.created ? 'Created' : 'Reused'} browser source "${result.inputName}" in "${result.sceneName}"${result.behindName ? `, with "${result.behindName}" behind the game` : ''}.`);
            return { ok: true, ...result };
        } catch (error) {
            return { ok: false, error: error.message };
        }
    });
}

/**
 * Clear the dashboard partition's page storage once, on the first start of 1.0.14.
 *
 * Until then the dashboard preload wrote this machine's credential into the page's localStorage: a plain file in the
 * partition, readable by anything running as the user, under lbcbot.com and the pre-move site alike (which only
 * redirects now, so no page there will ever remove it). Clearing the storage of every origin deletes those files. The
 * windows lose their local view settings once, and sign in again through the app as they always do.
 */
async function scrubDashboardStorage() {
    if (store.settings().dashboardStorageScrubbed) {
        return;
    }
    try {
        await session.fromPartition(DASHBOARD_PARTITION).clearStorageData({ storages: ['localstorage'] });
        store.update({ dashboardStorageScrubbed: true });
        log('Cleared the dashboard windows\' stored data (an older version kept this machine\'s credential there).');
    } catch (error) {
        log(`Could not clear the dashboard windows' stored data: ${error.message}`);
    }
}

app.whenReady().then(async () => {
    // First, before anything connects or opens: a remembered update installs now (UPD-1).
    const launch = await updateBeforeOpening();
    // (Quitting already: the updating window was closed, or Windows is ending the session.)
    if (launch.stop || isQuitting || sessionEnding) return;
    // The keychain only answers once the app is ready, and every credential read below is served from what this loads.
    await store.load();
    buildServices();
    registerIpc();
    // Before any window on the dashboard partition exists — a session UA does not reach WebContents that already
    // do. See applySessionUserAgent.
    applySessionUserAgent();
    // Same timing requirement, same reason: a handler set after a WebContents exists does not govern it.
    applyPermissionPolicy();
    const budgetOf = async () => {
        const n = await readNvencSessions();
        return n === null ? null : { inUse: n, limit: NVENC_LIMIT, budget: nvencBudget(n) };
    };
    // (CAP-7p2: a phone video's .part files, left by an add the app closed during, removed once at startup.)
    sweepParts(captureRoot(), log).catch(() => {});
    capture = new VtuberCapture({
        root: captureRoot(),
        app: { name: 'LBCBot', version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch, electron: process.versions.electron, chrome: process.versions.chrome },
        BrowserWindow, MessageChannelMain, powerSaveBlocker, log,
        html: path.join(__dirname, '..', 'renderer', 'vtuberCapture.html'),
        preload: path.join(__dirname, '..', 'preload', 'vtuberCapture.js'),
        // (Stand-in cameras, and the check's hooks, only in a hidden test run from source.)
        allowStandins: TEST.hidden,
        moves: MOVES, movesId: MOVES_ID,
        // (The card's saved choices, and each camera's measured rate, kept by the session that measured it.)
        prefs: { get: () => store.capture(), save: (patch) => store.saveCapture(patch) },
        // (The card's page, while it's there: the status each second, and each camera's preview as a small JPEG, copied.)
        onStatus: (status) => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('vtuber-capture-status', status);
            // (The Dock says REC while a session runs, whatever pane or window is in front.)
            const rec = !!(status && status.running);
            if (rec !== captureBadge && process.platform === 'darwin' && app.dock) { captureBadge = rec; app.dock.setBadge(rec ? 'REC' : ''); }
            // (CAP-R: while a session runs the page keeps its pace minimised or covered: its tracker's readings are the live track, and
            // stream mode records behind the game. Throttled again when it stops, unless the tracker still runs: it feeds OBS.)
            if (rec !== captureAwake && mainWindow && !mainWindow.isDestroyed()) {
                captureAwake = rec;
                mainWindow.webContents.setBackgroundThrottling(!(rec || (vtuber && vtuber.tracking)));
            }
        },
        onThumb: (k, data) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('vtuber-capture-thumb', k, new Uint8Array(data)); },
        // (CAP-R: NVIDIA's encoder sessions in use (Windows; null elsewhere, or with no NVIDIA card: nothing refused), and OBS's counters
        // for the give-way, from an OBS the app is connected to on this computer, the one whose stream the recording could hurt.)
        encoders: budgetOf,
        obsStats: () => localObsStats(obs.list, obs.bridges),
        onFinished: ({ id, dir }) => { captureReport.run({ id, dir }); },
    });
    // The quick report after each session (CAP-R), in its own hidden window; its lines go to the card with the session's last status.
    captureReport = new CaptureReport({
        BrowserWindow, MessageChannelMain, log,
        html: path.join(__dirname, '..', 'renderer', 'vtuberCaptureReport.html'),
        preload: path.join(__dirname, '..', 'preload', 'vtuberCapture.js'),
        onDone: (id, report) => { capture.setReport(id, report || { lines: [], failed: true }); },
    });
    // (A session the app never stopped, a crash or a power cut, closed now so it reads and moves like any other.)
    capture.recoverCrashed().catch((e) => log(`Capture: recovery: ${e.message}`));
    // The stand-ins a check run's card offers (none otherwise).
    capture.offered = [];
    // The VTuber page's readings go on into a running session's live record (vtuber.js keeps them for its own 2 minutes as well).
    vtuber.tap = { frame: (entry, names) => capture.live(entry, names), event: (kind, data, at) => capture.liveEvent(kind, data, at) };
    if (TEST.hidden) {
        global.__vtuberCapture = {
            offerStandins: (list) => { capture.offered = (Array.isArray(list) ? list : []).slice(0, 8); },
            mark: (move, at, by) => capture.mark(move, at, by),
            start: (o) => capture.start(o), stop: () => capture.stop(), status: () => capture.status(),
            setFree: (n) => { capture.testFree = n; },
            // (The recordings' bytes as a check sets them: a session running takes them as its bytes at Record.)
            setUsed: (n) => { capture.testUsed = n; if (capture.s && Number.isFinite(n)) capture.s.usedStart = n; },
            giveWayOff: (on) => { capture.giveWayOff = on === true; },
            // (The encoder sessions' check: the budget's reading off (null: no budget) or back on (main's own), to see the driver refuse.)
            budgetOff: (off) => { capture.deps.encoders = off === true ? null : budgetOf; },
            report: (dir, out) => captureReport.run({ id: 'check', dir, out }),
            recover: () => capture.recoverCrashed(),
            // (The give-way's check: an OBS on this Mac, its password from the check's environment, never stored or logged; the counters
            // read the way the app reads a connected one.)
            obsDirect: async (url) => {
                const bridge = new ObsBridge({ settings: () => ({ obsUrl: url }), password: () => process.env.LBCBOT_TEST_OBS_PASSWORD || null, name: () => 'check', onLog: () => {} });
                await bridge.connect();
                if (!bridge.connected) return { ok: false, state: bridge.state };
                const conn = { id: 'check', url, local: true };
                capture.deps.obsStats = () => localObsStats([conn], new Map([['check', bridge]]));
                capture.testObs = bridge;
                return { ok: true };
            },
            // (The card's eased-off state for its pictures: an OBS that skips a few frames every look, or none again.)
            obsSkipping: (on) => {
                let n = 0;
                capture.deps.obsStats = on === true ? async () => { n += 3; return { renderSkippedFrames: n, outputSkippedFrames: 0, renderTotalFrames: n * 20, outputTotalFrames: n * 20, averageFrameRenderTime: 4, activeFps: 60 }; } : null;
            },
            obsCall: (type, data) => (capture.testObs ? capture.testObs.obs.call(type, data || undefined).catch((e) => ({ error: String(e.message || e) })) : null),
            obsClose: async () => { if (capture.testObs) await capture.testObs.disconnect().catch(() => {}); capture.testObs = null; },
            windowState: (state) => {
                // (Shown out of the way (see-through, no clicks, never focused), minimised, or hidden: stream mode's check.)
                if (!mainWindow || mainWindow.isDestroyed()) return null;
                if (state === 'shown') { mainWindow.setOpacity(0); mainWindow.setIgnoreMouseEvents(true); mainWindow.setFocusable(false); mainWindow.showInactive(); }
                else if (state === 'minimised') mainWindow.minimize();
                else if (state === 'hidden') mainWindow.hide();
                // (Minimising animates: answered once it has, or after 5 s.)
                const now = () => ({ visible: mainWindow.isVisible(), minimised: mainWindow.isMinimized(), throttled: mainWindow.webContents.getBackgroundThrottling() });
                if (state !== 'minimised' || mainWindow.isMinimized()) return now();
                return new Promise((resolve) => {
                    const t = setTimeout(() => resolve(now()), 5000);
                    mainWindow.once('minimize', () => { clearTimeout(t); resolve(now()); });
                });
            },
            windowNow: () => (mainWindow && !mainWindow.isDestroyed() ? { visible: mainWindow.isVisible(), minimised: mainWindow.isMinimized(), throttled: mainWindow.webContents.getBackgroundThrottling() } : null),
            pid: () => (capture.s && capture.s.win && !capture.s.win.isDestroyed() ? capture.s.win.webContents.getOSProcessId() : null),
        };
    }
    applyMainWindowCameraPolicy();
    // Before any window can load Twitch: one signed-out page is enough to lock a dashboard behind a Windows dialog.
    applyTwitchPasskeyPolicy(session.fromPartition(DASHBOARD_PARTITION));
    // Before any dashboard window loads, so none reads the storage being cleared.
    await scrubDashboardStorage();
    registerPickerIpc();
    watchTwitchSessionCookie();
    createWindow();
    appStarted = true;
    if (sound) {
        sound.start();
        showSoundTray();
    }
    if (launch.window) {
        // The updating window goes once the app's own window has its page (or after 5 s): never a moment with neither.
        const splash = launch.window;
        const close = () => { if (!splash.isDestroyed()) splash.close(); };
        mainWindow.webContents.once('did-finish-load', close);
        setTimeout(close, 5000);
    }
    updater.start({ autoUpdater: launch.autoUpdater, downloading: launch.downloading });

    const settings = store.settings();
    if (store.hasCredential()) {
        await lbcbot.token();
        await startDeviceControl();
    }
    if (settings.autoConnectObs) {
        await obs.connectAll();
    }
    // Not awaited: GreenSplit is often opened after this app, and the bridge keeps trying in the background. Only if
    // it was left on: a Disconnect means off until the next Connect, restarts included.
    if (settings.greensplitEnabled && settings.autoConnectGreensplit && greensplit.configured()) {
        greensplit.connect();
    }
    await pushState();

    /*
     * Restore the dashboard layout: every window that was still open at the last quit, back at its own saved
     * position and size. Starting the app is then the whole setup step.
     *
     * Deliberately after the credential and OBS work above, so a slow token exchange does not delay the
     * windows appearing — they load the hosted site with their own session and do not depend on either.
     */
    const reopen = store.dashboardsToReopen();
    if (reopen.length) {
        /*
         * Now awaited, where it used to be fire-and-forget. The note above about not delaying the windows
         * still holds in spirit, but a window that opens instantly onto a login page is worse than one that
         * waits for the token exchange — and when the credential is not accepted, not opening at all beats
         * reopening the whole layout onto landing pages.
         */
        const opened = await Promise.all(reopen.map((id) => openDashboardWindow(id === '' ? null : id)));
        const failed = opened.find((r) => r && r.ok === false);
        if (failed) {
            log(`Did not reopen dashboards: ${failed.error}`);
        } else {
            log(`Reopened ${reopen.length} dashboard window${reopen.length === 1 ? '' : 's'}.`);
        }
    }

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

// Twitch's raid banner sends a chat page to the raided channel: the streamer's chat pop-out stays put wherever it is
// open — a card's webview, a card or a whole dashboard popped out, the Twitch window — so every page this app ever
// hosts gets the guard, not a list of them that a new kind of window would miss. It looks at addresses only, so it
// does nothing anywhere else.
app.on('web-contents-created', (_event, contents) => {
    keepChatOnRaid(contents, log);
    guardEveryWebview(contents);
});

// Distinguishes "the user closed this dashboard" from "the app is shutting down with it open" — the two mean
// opposite things for whether it should come back next launch. See the window's close handler.
app.on('before-quit', (event) => {
    isQuitting = true;
    // (A capture session running or stopping: its files closed first (10 s at most), then the quit goes on.)
    if (capture && capture.s && !quitAfterCapture) {
        event.preventDefault();
        quitAfterCapture = true;
        Promise.race([capture.stop('quit'), new Promise((r) => setTimeout(r, 10000))]).finally(() => app.quit());
    }
});

// (The VTuber page's hotkeys are the system's while it tracks: given back on the way out, whatever stopped it.)
app.on('will-quit', () => {
    if (vtuber) vtuber.stop();
    if (sound) sound.stop();
    if (soundTray) soundTray.destroy();
    globalShortcut.unregisterAll();
});

// The bridge is only useful while running, and a streamer closing the window means they are done with it — so quit
// rather than lingering. (A tray-resident mode is the obvious later refinement.)
app.on('window-all-closed', () => {
    if (updater) {
        updater.stop();
    }
    if (obs) {
        obs.disconnectAll();
    }
    if (greensplit) {
        greensplit.disconnect(); // closing the app is not turning GreenSplit off, so LBCBot is not told
    }
    if (lbcbot) {
        lbcbot.stopDeviceControl();
    }
    app.quit();
});
