'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * The entire renderer-facing API surface.
 *
 * Deliberately narrow and verb-shaped rather than exposing `ipcRenderer` directly: the renderer never sees the
 * credential, never talks to OBS or GreenSplit, and never calls the LBCBot API. With `contextIsolation` on and
 * `nodeIntegration` off, this list is the hard boundary — anything not named here is unreachable from the page.
 */
contextBridge.exposeInMainWorld('lbcbot', {
    getState: () => ipcRenderer.invoke('get-state'),
    updateSettings: (patch) => ipcRenderer.invoke('update-settings', patch),

    // LBCBot accounts on this computer. The pane names them by an id of this app's own; credentials stay in main.
    addAccount: () => ipcRenderer.invoke('add-account'),
    switchAccount: (id) => ipcRenderer.invoke('switch-account', id),
    removeAccount: (id) => ipcRenderer.invoke('remove-account', id),

    // The OBS connections (several: the source PC's and the streaming PC's). Each is named by its id; a password goes
    // one way, to the main process, and is never sent back.
    findObs: () => ipcRenderer.invoke('find-obs'),
    addObs: (options) => ipcRenderer.invoke('add-obs', options),
    removeObs: (id) => ipcRenderer.invoke('remove-obs', id),
    renameObs: (id, name) => ipcRenderer.invoke('rename-obs', { id, name }),
    moveObs: (id, delta) => ipcRenderer.invoke('move-obs', { id, delta }),
    connectObs: (id, password) => ipcRenderer.invoke('obs-connect', { id, password }),
    disconnectObs: (id) => ipcRenderer.invoke('obs-disconnect', id),
    setStreaming: (id, on) => ipcRenderer.invoke('set-streaming', { id, on }),

    // GreenSplit. The pasted Connection URL goes one way: its token is kept in the main process and never sent back.
    connectGreenSplit: (connectionUrl) => ipcRenderer.invoke('connect-greensplit', connectionUrl),
    disconnectGreenSplit: () => ipcRenderer.invoke('disconnect-greensplit'),
    forgetGreenSplit: () => ipcRenderer.invoke('forget-greensplit'),

    getOverlays: () => ipcRenderer.invoke('get-overlays'),
    getScenes: () => ipcRenderer.invoke('get-scenes'),
    addOverlayToObs: (options) => ipcRenderer.invoke('add-overlay-to-obs', options),

    // The dashboard window. The renderer only asks for it to open — it never gets a handle to that window, and
    // that window never gets this bridge (it loads the remote site and must stay untrusted).
    getDashboards: () => ipcRenderer.invoke('get-dashboards'),
    openDashboard: (dashboardId) => ipcRenderer.invoke('open-dashboard', dashboardId),

    // Linked streaming platforms. Read-only here — changing them happens on the website.
    getPlatforms: () => ipcRenderer.invoke('get-platforms'),
    openIntegrations: () => ipcRenderer.invoke('open-integrations'),

    // Stream templates. The renderer edits plain objects; the main process owns the credential and the calls.
    getStreamTemplates: () => ipcRenderer.invoke('get-stream-templates'),
    saveStreamTemplate: (id, template) => ipcRenderer.invoke('save-stream-template', { id, template }),
    deleteStreamTemplate: (id) => ipcRenderer.invoke('delete-stream-template', id),
    applyStreamTemplate: (id) => ipcRenderer.invoke('apply-stream-template', id),
    linkStreamTemplate: (id, linkedTemplateId) => ipcRenderer.invoke('link-stream-template', { id, linkedTemplateId }),
    searchTwitchCategories: (query) => ipcRenderer.invoke('search-twitch-categories', query),

    // Updates. The renderer can ask for a check and can apply a downloaded one; it never sees a URL or a file,
    // and cannot make the app install anything that electron-updater has not already verified by checksum.
    checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
    restartForUpdate: () => ipcRenderer.invoke('restart-for-update'),
    // The Mac's notice: opens the fixed download in the browser (main holds the address; nothing here names one).
    openUpdateDownload: () => ipcRenderer.invoke('open-update-download'),

    // The VTuber page (vtuber.js in main): the page runs the camera and its face tracker and hands each frame over; main checks it and
    // sends it to OBS. No picture or point crosses, only the frame's numbers. `frame` is one-way: 30 a second, nothing to answer.
    vtuber: {
        get: () => ipcRenderer.invoke('vtuber-get'),
        update: (patch) => ipcRenderer.invoke('vtuber-update', patch),
        start: () => ipcRenderer.invoke('vtuber-start'),
        stop: () => ipcRenderer.invoke('vtuber-stop'),
        refresh: () => ipcRenderer.invoke('vtuber-refresh'),
        mood: (mood) => ipcRenderer.invoke('vtuber-mood', mood),
        holdKeys: (on) => ipcRenderer.invoke('vtuber-hold-keys', on),
        openCameraSettings: () => ipcRenderer.invoke('vtuber-camera-settings'),
        // (With each frame read, sent or not, the reading it was made from: kept by main for "Save the last 2 minutes", numbers only.)
        frame: (frame, reading) => ipcRenderer.send('vtuber-frame', frame, reading),
        saveRecord: () => ipcRenderer.invoke('vtuber-save-record'),
        // The Capture card (test tools): main checks every argument and names every file; the page gets the status and previews back.
        capture: {
            get: (cameras) => ipcRenderer.invoke('vtuber-capture-get', cameras),
            start: (request) => ipcRenderer.invoke('vtuber-capture-start', request),
            stop: () => ipcRenderer.invoke('vtuber-capture-stop'),
            mark: (move, at, by) => ipcRenderer.invoke('vtuber-capture-mark', move, at, by),
            prefs: (choices) => ipcRenderer.invoke('vtuber-capture-prefs', choices),
            // (CAP-7p: a phone's video added to a finished session; main asks for the file and copies it; its progress comes back.)
            phoneAdd: (id) => ipcRenderer.invoke('vtuber-capture-phone-add', id),
            phoneRemove: (id, k) => ipcRenderer.invoke('vtuber-capture-phone-remove', id, k),
            onPhone: (handler) => {
                const listener = (_event, progress) => handler(progress);
                ipcRenderer.on('vtuber-capture-phone', listener);
                return () => ipcRenderer.removeListener('vtuber-capture-phone', listener);
            },
            onStatus: (handler) => {
                const listener = (_event, status) => handler(status);
                ipcRenderer.on('vtuber-capture-status', listener);
                return () => ipcRenderer.removeListener('vtuber-capture-status', listener);
            },
            onThumb: (handler) => {
                const listener = (_event, k, data) => handler(k, data);
                ipcRenderer.on('vtuber-capture-thumb', listener);
                return () => ipcRenderer.removeListener('vtuber-capture-thumb', listener);
            },
        },
        showRecord: () => ipcRenderer.invoke('vtuber-show-record'),
        testRunDone: (result) => ipcRenderer.invoke('vtuber-test-run-done', result),
        onStatus: (handler) => {
            const listener = (_event, status) => handler(status);
            ipcRenderer.on('vtuber-status', listener);
            return () => ipcRenderer.removeListener('vtuber-status', listener);
        },
        onRecordSaved: (handler) => {
            const listener = (_event, saved) => handler(saved);
            ipcRenderer.on('vtuber-record-saved', listener);
            return () => ipcRenderer.removeListener('vtuber-record-saved', listener);
        },
    },

    // The Sound page (main/sound.js), on Windows only: presets of its output devices and volume mixer.
    sound: process.platform !== 'win32' ? null : {
        get: () => ipcRenderer.invoke('sound-get'),
        capture: () => ipcRenderer.invoke('sound-capture'),
        save: (preset, at) => ipcRenderer.invoke('sound-save', preset, at),
        remove: (id) => ipcRenderer.invoke('sound-remove', id),
        use: (id) => ipcRenderer.invoke('sound-use', id),
        undo: () => ipcRenderer.invoke('sound-undo'),
        // (While a shortcut is recorded the held ones let go, so its keys reach the page.)
        holdKeys: (on) => ipcRenderer.invoke('sound-hold-keys', on),
        onChange: (handler) => {
            const listener = (_event, status) => handler(status);
            ipcRenderer.on('sound-status', listener);
            return () => ipcRenderer.removeListener('sound-status', listener);
        },
    },

    // Push channels. Each returns an unsubscribe so a re-render cannot stack duplicate listeners.
    onState: (handler) => {
        const listener = (_event, payload) => handler(payload);
        ipcRenderer.on('state', listener);
        return () => ipcRenderer.removeListener('state', listener);
    },
    onLog: (handler) => {
        const listener = (_event, line) => handler(line);
        ipcRenderer.on('log', listener);
        return () => ipcRenderer.removeListener('log', listener);
    },
    onObsStatus: (handler) => {
        const listener = (_event, status) => handler(status);
        ipcRenderer.on('obs-status', listener);
        return () => ipcRenderer.removeListener('obs-status', listener);
    },
    onGreenSplitStatus: (handler) => {
        const listener = (_event, status) => handler(status);
        ipcRenderer.on('greensplit-status', listener);
        return () => ipcRenderer.removeListener('greensplit-status', listener);
    },
    onUpdateStatus: (handler) => {
        const listener = (_event, status) => handler(status);
        ipcRenderer.on('update-status', listener);
        return () => ipcRenderer.removeListener('update-status', listener);
    },
    // How an "Add account" ended: `{ ok, username }` or `{ ok: false, error }`, the words to show.
    onAddAccountDone: (handler) => {
        const listener = (_event, outcome) => handler(outcome);
        ipcRenderer.on('add-account-done', listener);
        return () => ipcRenderer.removeListener('add-account-done', listener);
    },
});
