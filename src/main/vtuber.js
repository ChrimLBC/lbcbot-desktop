'use strict';

const path = require('path');
const { pathToFileURL } = require('url');
const { performance } = require('perf_hooks');
const { makeRecordRing, cleanReading, cleanNames, writeRecord } = require('./vtuberRecord');
const { OtherTracker, cleanOther } = require('./vtuberOther');

/**
 * The VTuber page's main half (HANDOFF-vtuber step 4 part 2, VT-9): the frames the page's face tracker makes go out to OBS, to the overlays
 * whose 3D avatar follows the face ("Follow my face", the web app's AVATAR widget), and nowhere else.
 *
 * <p>How it goes: the page (renderer/vtuber.js) runs MediaPipe on the camera and hands each frame here over IPC. Each is read as untrusted
 * numbers (the web app's own trackFrame: every key clamped, the rest dropped), the hotkeys' mood is laid over it, and it goes to each OBS
 * that shows a following source, as obs-browser's `emit_event` (CallVendorRequest): obs-browser hands it to every browser source as a window
 * event, which the avatar reads. Capped near 30 a second, at most 3 in flight to one OBS (a slow OBS loses frames, never queues them).
 *
 * <p>Only while a following source is SHOWN: a browser source of an overlay with a following avatar, enabled, in the program scene or (studio
 * mode) the preview, nested scenes and groups included. Learned from OBS's own events while tracking (no poll): a scene switched, a source
 * shown or hidden, added, removed, renamed or pointed elsewhere starts one walk of the shown scenes. Nothing is asked of OBS, and no listener
 * is attached, while the page isn't tracking. Which overlays follow is read from the API once per Start (and on Refresh).
 *
 * <p>Nothing leaves the computer but to OBS: no frame, picture or point goes to the API or anywhere else.
 *
 * <p>The moods (VRM's five presets) are set by hand, as VSeeFace, VTube Studio and Warudo set theirs: a global hotkey (Electron's
 * globalShortcut, registered only while tracking) or the page's button toggles one; another switches to it. It eases in over 200 ms, and
 * while one is on the camera's moods (the page's "a held smile sets happy") are set aside.
 *
 * <p>The record (VT-25c, vtuberRecord.js): while it tracks, the last two minutes of frames are kept here, each with the reading the page made
 * it from and what became of it; "Save the last 2 minutes" (the page's button, or its own hotkey) writes them to the app's data folder.
 *
 * <p>Another tracker (VT-36, vtuberOther.js): with its switch on, another app's face, head or arms take the webcam's place in the frame. Off,
 * there is no socket, no timer and nothing of it in the way.
 */

const MOODS = ['happy', 'angry', 'sad', 'relaxed', 'surprised'];
/** Each mood's key in a frame: trackFrame's TRACK_MOODS, which the tests hold this to (a sync that changes it fails them). */
const MOOD_KEY = { happy: 'ha', angry: 'an', sad: 'sa', relaxed: 're', surprised: 'su' };
/** Control, not Command: Command+Shift+3/4/5 are the Mac's screenshots. */
const DEFAULT_HOTKEYS = Object.freeze({ happy: 'Control+Shift+1', angry: 'Control+Shift+2', sad: 'Control+Shift+3', relaxed: 'Control+Shift+4', surprised: 'Control+Shift+5',
    record: 'Control+Shift+9' });
/** What a hotkey can do: a mood, or save the last two minutes (the record). */
const HOTKEY_ACTIONS = [...MOODS, 'record'];
const RATE_HZ = 30, BURST = 2, IN_FLIGHT = 3, MOOD_EASE_MS = 200, WALK_DEBOUNCE_MS = 150, WALK_MAX_WAIT_MS = 500, REREAD_MS = 30_000, READ_TIMEOUT_MS = 8000;
/** OBS answering no frame for this long (ms): how long frames take isn't known any more (OBS stuck or gone, or nobody before the camera). */
const QUIET_MS = 2000;
/**
 * The OBS events that can change which sources are shown (obs-websocket 5's Config, Scenes, Inputs, SceneItems and Ui, all in its default
 * subscription). InputSettingsChanged counts only for a browser source a walk has read: a clock or a now-playing text changes its settings
 * every second, and that's no reason to look again.
 */
const SHOWN_EVENTS = ['CurrentProgramSceneChanged', 'CurrentPreviewSceneChanged', 'StudioModeStateChanged', 'SceneItemEnableStateChanged',
    'SceneItemCreated', 'SceneItemRemoved', 'SceneNameChanged', 'SceneRemoved', 'InputSettingsChanged', 'InputNameChanged', 'InputRemoved',
    'CurrentSceneCollectionChanged'];

/**
 * A hotkey a person can set: at least one of Control, Alt or Command with one key. A plain key, or Shift with one, would be taken from every
 * app while tracking (typing in chat).
 */
const MODIFIER = /^(?:Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|Shift|Super|Meta)$/;
const KEY = /^(?:[0-9A-Z]|F(?:[1-9]|1[0-9]|2[0-4])|num[0-9]|Space|Tab|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|[-=[\];',./`\\])$/;
const validHotkey = (accel) => {
    if (typeof accel !== 'string' || accel.length > 60) return false;
    const parts = accel.split('+');
    if (parts.length === 2 && parts[1] === '' && parts[0] && MODIFIER.test(parts[0])) return false; // ("Ctrl+" alone)
    const key = parts.pop(), mods = parts;
    return KEY.test(key) && mods.length > 0 && mods.every((m) => MODIFIER.test(m)) && new Set(mods).size === mods.length
        && mods.some((m) => !/^Shift$/.test(m));
};

/**
 * The arms and hands (VT-10): the arms (Pose Landmarker) on unless switched off; the hands (Hand Landmarker, two more models' time a frame
 * on top of Pose's) off unless switched on, from what each costs a frame (tools/vtuber-check.js).
 */
const ARMS_DEFAULT = true, HANDS_DEFAULT = false;

/**
 * The page's saved settings, read back (or written) checked: what isn't right is dropped. `readCalibration`: faceFrame's. A Calibrate is the
 * face's alone (VT-25e, as VTube Studio's and Warudo's): an arm rest saved before (perhaps taken with an arm raised) is dropped, the arms rest
 * hanging.
 */
const cleanSettings = (raw, readCalibration) => {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const hotkeys = {};
    const given = r.hotkeys && typeof r.hotkeys === 'object' ? r.hotkeys : {};
    for (const m of HOTKEY_ACTIONS) {
        const k = Object.prototype.hasOwnProperty.call(given, m) ? given[m] : DEFAULT_HOTKEYS[m];
        hotkeys[m] = k === '' ? '' : validHotkey(k) ? k : DEFAULT_HOTKEYS[m];
    }
    const calibration = (r.calibration && readCalibration && readCalibration(r.calibration)) || null;
    if (calibration) delete calibration.arms;
    return {
        cameraId: typeof r.cameraId === 'string' && r.cameraId.length <= 256 ? r.cameraId : '',
        calibration,
        hotkeys,
        smile: r.smile === true,
        arms: typeof r.arms === 'boolean' ? r.arms : ARMS_DEFAULT,
        hands: typeof r.hands === 'boolean' ? r.hands : HANDS_DEFAULT,
        // (Another tracker's, VT-36: only once it's been set.)
        ...(r.other ? { other: cleanOther(r.other) } : {}),
    };
};

/** A token bucket: `hz` a second on average, `burst` at once (a camera's frames come unevenly). */
function makeRate({ hz = RATE_HZ, burst = BURST, now = Date.now } = {}) {
    let tokens = burst, at = now();
    return {
        take() {
            const t = now();
            tokens = Math.min(burst, tokens + (Math.max(0, t - at) * hz) / 1000);
            at = t;
            if (tokens < 1) return false;
            tokens -= 1;
            return true;
        },
        reset() { tokens = burst; at = now(); },
    };
}

/**
 * The hotkeys' mood: `press(mood)` toggles it (another switches to it), `apply(frame)` lays it over a frame, eased over `easeMs`. While one
 * is on or fading, all five come from here: the camera's are set aside.
 */
function makeMoods({ easeMs = MOOD_EASE_MS, now = Date.now } = {}) {
    let on = null, at = now();
    const level = Object.fromEntries(MOODS.map((m) => [m, 0]));
    const step = () => {
        const t = now(), d = Math.max(0, t - at) / easeMs;
        at = t;
        for (const m of MOODS) level[m] = m === on ? Math.min(1, level[m] + d) : Math.max(0, level[m] - d);
    };
    return {
        get on() { return on; },
        press(mood) {
            if (!MOODS.includes(mood)) return on;
            step();
            on = on === mood ? null : mood;
            return on;
        },
        clear() { on = null; for (const m of MOODS) level[m] = 0; at = now(); },
        apply(frame) {
            step();
            if (!MOODS.some((m) => level[m] > 0)) return frame;
            for (const m of MOODS) frame[MOOD_KEY[m]] = Math.round(level[m] * 100) / 100;
            return frame;
        },
    };
}

/**
 * The overlay a browser source shows, from its URL (index.js's add-overlay-to-obs: component-view, `data` = base64 JSON with overlayId, put in
 * the URL as it is, so a '+' in it is a '+'), or null. (The half behind the game has no avatar, so it shows none.) The URL carries the overlay's
 * key: only the id is kept, nothing else is logged or sent.
 */
const overlayIdOf = (url) => {
    try {
        const u = String(url || '');
        if (u.length > 8192 || !/[?&]componentType=OVERLAY(?:&|#|$)/.test(u)) return null;
        const m = /[?&]data=([^&#]*)/.exec(u);
        if (!m || !m[1]) return null;
        const { overlayId: id, half } = JSON.parse(Buffer.from(decodeURIComponent(m[1]).replace(/ /g, '+'), 'base64').toString('utf8'));
        if (half === 'behind') return null;
        return (typeof id === 'string' && id.length <= 64) || Number.isSafeInteger(id) ? String(id) : null;
    } catch {
        return null;
    }
};

/** An avatar widget's settings (a JSON string, the web app's avatarConfig), or {}. */
const avatarConfigOf = (w) => {
    try {
        const c = JSON.parse((w && w.avatar && w.avatar.avatarConfig) || '{}');
        return c && typeof c === 'object' ? c : {};
    } catch {
        return {};
    }
};

/** A 3D body with its character picked: only that follows a face (the web app's characterShown; PNG pictures don't move with it). */
const follows3d = (c) => c.tracked === true && c.body === '3D' && !!c.character && Number.isSafeInteger(Number(c.character.modelId))
    && Number(c.character.modelId) > 0;

/**
 * From the account's overlays (GET /users/overlay): `{ following, all }`, Sets of overlay ids: those with a shown AVATAR widget whose 3D body
 * follows the face ("Follow my face": its avatarConfig's `tracked`), and every one.
 */
const followingOf = (overlays) => {
    const following = new Set(), all = new Set();
    for (const o of Array.isArray(overlays) ? overlays : []) {
        if (!o || o.overlayId == null) continue;
        const id = String(o.overlayId);
        all.add(id);
        const widgets = Array.isArray(o.widgets) ? o.widgets : [];
        if (widgets.some((w) => w && w.widgetType === 'AVATAR' && w.visible !== false && follows3d(avatarConfigOf(w)))) following.add(id);
    }
    return { following, all };
};

/**
 * One OBS's following sources that are shown, kept up to date from its events while started. `follows(overlayId)` says whether an overlay
 * has a following avatar; `onChange()` is told when the list changes.
 */
class ShownWatch {
    constructor({ bridge, follows, onChange = () => {}, onUnknown = () => {}, onLog = () => {}, setTimer = setTimeout, clearTimer = clearTimeout,
        now = Date.now, debounceMs = WALK_DEBOUNCE_MS, maxWaitMs = WALK_MAX_WAIT_MS }) {
        Object.assign(this, { bridge, follows, onChange, onUnknown, onLog, setTimer, clearTimer, now, debounceMs, maxWaitMs });
        this.shown = [];
        /** Each browser source's overlay id (or null), by input name: read once, dropped when OBS says it changed. */
        this.overlays = new Map();
        /** Moved on by every drop from `overlays`: a read that was in flight across one isn't kept. */
        this.cacheGen = 0;
        this.seq = 0;
        this.timer = null;
        this.since = 0; // when the waiting walk was first asked for
        this.listeners = null;
    }

    forget(inputName) {
        this.cacheGen += 1;
        if (inputName === undefined) this.overlays.clear();
        else this.overlays.delete(inputName);
    }

    start() {
        if (this.listeners) return this.walk();
        const obs = this.bridge.obs;
        this.listeners = SHOWN_EVENTS.map((name) => {
            const fn = (e) => {
                if (name === 'InputSettingsChanged' && !(e && this.overlays.has(e.inputName))) return;
                if (e && (name === 'InputSettingsChanged' || name === 'InputRemoved')) this.forget(e.inputName);
                if (e && name === 'InputNameChanged') this.forget(e.oldInputName);
                // (Another collection's sources can have the same names and other overlays.)
                if (name === 'CurrentSceneCollectionChanged') this.forget();
                this.schedule();
            };
            obs.on(name, fn);
            return [name, fn];
        });
        return this.walk();
    }

    stop() {
        if (this.listeners) for (const [name, fn] of this.listeners) this.bridge.obs.off(name, fn);
        this.listeners = null;
        if (this.timer) this.clearTimer(this.timer);
        this.timer = null;
        this.seq += 1; // a walk in flight lands nowhere
        this.forget();
        this.set([]);
    }

    /** One walk soon: events in a row wait for the last, but never more than `maxWaitMs` from the first (a busy OBS can't hold it off). */
    schedule() {
        if (!this.listeners) return;
        if (this.timer) {
            if (this.now() - this.since >= this.maxWaitMs) return;
            this.clearTimer(this.timer);
        } else {
            this.since = this.now();
        }
        this.timer = this.setTimer(() => { this.timer = null; this.walk(); }, this.debounceMs);
    }

    /** The sources a new list of following overlays changes (Refresh, or the API read once more). */
    recheck() { this.schedule(); }

    async overlayOf(inputName) {
        if (this.overlays.has(inputName)) return this.overlays.get(inputName);
        const gen = this.cacheGen;
        const r = await this.bridge.obs.call('GetInputSettings', { inputName }).catch(() => null);
        const id = overlayIdOf(r && r.inputSettings && r.inputSettings.url);
        // (Not kept when OBS didn't answer, or the source changed while it was asked: the next walk asks again.)
        if (r && gen === this.cacheGen) this.overlays.set(inputName, id);
        return id;
    }

    async walk() {
        const seq = ++this.seq;
        const obs = this.bridge.obs;
        if (!this.bridge.connected) { this.set([]); return this.shown; }
        try {
            const scenes = new Set();
            const prog = await obs.call('GetCurrentProgramScene');
            scenes.add(prog.sceneName || prog.currentProgramSceneName);
            const studio = await obs.call('GetStudioModeEnabled').catch(() => null);
            if (studio && studio.studioModeEnabled) {
                const preview = await obs.call('GetCurrentPreviewScene').catch(() => null);
                if (preview) scenes.add(preview.sceneName || preview.currentPreviewSceneName);
            }
            const shown = new Set(), seen = new Set();
            let unknown = false;
            const visit = async (name, group, depth) => {
                const key = `${group ? 'g' : 's'}:${name}`;
                if (!name || depth > 8 || seen.has(key)) return;
                seen.add(key);
                const list = await obs.call(group ? 'GetGroupSceneItemList' : 'GetSceneItemList', { sceneName: name }).catch(() => null);
                // (A scene's items are asked about together: one round trip each, not one after another.)
                await Promise.all(((list && list.sceneItems) || []).map(async (item) => {
                    if (!item.sceneItemEnabled) return;
                    if (item.isGroup) await visit(item.sourceName, true, depth + 1);
                    else if (item.sourceType === 'OBS_SOURCE_TYPE_SCENE') await visit(item.sourceName, false, depth + 1);
                    else if (item.inputKind === 'browser_source') {
                        const id = await this.overlayOf(item.sourceName);
                        const follows = id ? this.follows(id) : false;
                        if (follows) shown.add(item.sourceName);
                        else if (follows === undefined) unknown = true;
                    }
                }));
            };
            await Promise.all([...scenes].map((s) => visit(s, false, 0)));
            if (seq !== this.seq) return this.shown;
            this.set([...shown].sort());
            if (unknown) this.onUnknown();
        } catch (error) {
            if (seq !== this.seq) return this.shown;
            this.onLog(`VTuber: couldn't read OBS's scenes (${error.message}).`);
            this.set([]);
        }
        return this.shown;
    }

    set(list) {
        if (list.length === this.shown.length && list.every((s, i) => s === this.shown[i])) return;
        this.shown = list;
        this.onChange();
    }
}

/**
 * The page's main half. `bridges()`: the OBS connections' ObsBridges; `readFollowing()`: the ids of the overlays with a following avatar (a
 * `{ following, all }`, Sets of ids: those with a following avatar, and every one the account has; null when the API can't be read); `shortcuts`: Electron's globalShortcut; `load()`/`save(value)`: this machine's saved page settings.
 * `record`: `{ dir, app }`, the folder records are saved to (the app's own) and what the file says of the app (null: no saving);
 * `onRecord(result)`: a record saved; `mono()`: a clock that only goes forward (ms).
 */
class Vtuber {
    constructor({ bridges, readFollowing, shortcuts, load = () => ({}), save = () => {}, onStatus = () => {}, onLog = () => {},
        now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, importShared = defaultImport, record = null, onRecord = () => {},
        mono = () => performance.now(), other = {} }) {
        Object.assign(this, { bridges, readFollowing, shortcuts, load, save, onStatus, onLog, now, setTimer, clearTimer, importShared, record, onRecord, mono });
        /** The last two minutes' frames, while tracking (the record); the save writing now, if one is. */
        this.ring = makeRecordRing();
        this.saving = null;
        this.tracking = false;
        this.following = new Set();
        /** Every overlay the account had at the last read; null while it couldn't be read. */
        this.known = null;
        this.lastRead = 0;
        this.watches = new Map(); // bridge -> ShownWatch
        /** bridge -> { n }, the frames in flight to it: a new Map each Start and a new count each connection, so an old answer can't free a slot. */
        this.inFlight = new Map();
        /** Moved on by every Stop: a Start still waiting (the system's camera question, the first load) lands nowhere. */
        this.gen = 0;
        this.readSeq = 0;
        this.rate = makeRate({ now });
        this.moods = makeMoods({ now });
        // (Another tracker, VT-36. `other`: a test's own door. Its own frames go out only while tracking, and only with no webcam frame to go with.)
        this.other = new OtherTracker({
            now: mono, setTimer, clearTimer, onLog, ...other, shared: () => this.shared, onStatus: () => this.publish(),
            onFrame: () => { const f = this.tracking && this.shared && this.other.alone(); if (f) this.send(f); },
        });
        this.registered = {}; // mood -> 'ok' | 'taken' | 'off'
        this.held = []; // the accelerators registered
        this.scratch = {};
        this.shared = null;
        this.sent = 0;
        /** Each OBS's last 300 answers: how long each took, how old the frame was as it went (ms), and when the last came (mono). See timesOf. */
        this.times = new Map();
    }

    /** The web app's frame format and calibration check (src/shared), loaded once. */
    async ready() {
        if (!this.shared) this.shared = await this.importShared();
        return this.shared;
    }

    /** The saved page settings, checked. */
    async settings() {
        const { frame } = await this.ready();
        return cleanSettings(this.load(), frame.readCalibration);
    }

    /** Save a change to the page's settings (the camera, a Calibrate, a hotkey, the smile): checked, merged, written. Answers what's saved. */
    async update(patch) {
        const { frame } = await this.ready();
        const readCalibration = frame.readCalibration;
        const now = cleanSettings(this.load(), readCalibration);
        const p = patch && typeof patch === 'object' ? patch : {};
        const next = cleanSettings({
            ...now,
            ...(Object.prototype.hasOwnProperty.call(p, 'cameraId') ? { cameraId: p.cameraId } : {}),
            ...(Object.prototype.hasOwnProperty.call(p, 'calibration') ? { calibration: p.calibration } : {}),
            ...(Object.prototype.hasOwnProperty.call(p, 'smile') ? { smile: p.smile } : {}),
            ...(typeof p.arms === 'boolean' ? { arms: p.arms } : {}),
            ...(typeof p.hands === 'boolean' ? { hands: p.hands } : {}),
            hotkeys: { ...now.hotkeys, ...(p.hotkeys && typeof p.hotkeys === 'object' ? p.hotkeys : {}) },
            other: p.other && typeof p.other === 'object' ? { ...(now.other || {}), ...p.other } : now.other,
        }, readCalibration);
        this.save(next);
        if (p.other && next.other) this.other.set(next.other);
        if (this.tracking && ['calibration', 'smile', 'arms', 'hands', 'other'].some((k) => Object.prototype.hasOwnProperty.call(p, k))) {
            this.ring.event('settings', settingsOf(next), this.mono());
            this.tapEvent('settings', settingsOf(next));
        }
        if (this.tracking && p.hotkeys) this.registerHotkeys(next.hotkeys);
        this.publish();
        return next;
    }

    /** The page is there: another tracker's door opens, if its switch is on. */
    async otherHere() {
        const { left } = this.other, { other } = await this.settings();
        if (left !== this.other.left) return this.status; // (gone again meanwhile)
        if (other) this.other.set(other);
        this.other.here(true);
        return this.status;
    }

    /** The other tracker's head as it is now is straight ahead. Answers the settings, or null: no head is coming from it. */
    async lookAhead() {
        const zero = this.other.ahead();
        return zero ? this.update({ other: { zero } }) : null;
    }

    /** The page is gone (closed, crashed, or the app quitting): as Stop, and the other tracker's door shuts. */
    gone() {
        this.other.here(false);
        return this.stop();
    }

    /** Start, unless a Stop came after `gen` was read (index.js reads it before asking the system for the camera). */
    async start(gen = this.gen) {
        const settings = await this.settings();
        const { hotkeys } = settings;
        if (gen !== this.gen || this.tracking) return this.status;
        this.tracking = true;
        this.ring.clear();
        this.ring.event('start', settingsOf(settings), this.mono());
        this.tapEvent('start', settingsOf(settings));
        this.rate.reset();
        this.moods.clear();
        this.registerHotkeys(hotkeys);
        this.publish();
        await this.refresh();
        return this.status;
    }

    stop() {
        this.gen += 1;
        if (!this.tracking) return this.status;
        this.tracking = false;
        this.unregisterHotkeys();
        for (const w of this.watches.values()) w.stop();
        this.watches.clear();
        this.inFlight = new Map();
        this.moods.clear();
        this.ring.clear();
        this.tapEvent('stop', {});
        this.publish();
        return this.status;
    }

    /** A tracker event into a capture session's live record, when one is tapping (index.js sets `tap`: { frame, event }). */
    tapEvent(kind, data) {
        if (this.tap) { try { this.tap.event(kind, data, this.mono()); } catch { /* not kept */ } }
    }

    /**
     * While the page records a shortcut the held ones let go, so the keys reach it (a held one would toggle its mood instead), and after,
     * they're held again.
     */
    async holdKeys(on) {
        if (!on) { if (this.tracking) { this.unregisterHotkeys(); this.publish(); } return this.status; }
        const { hotkeys } = await this.settings();
        if (this.tracking && !this.held.length) { this.registerHotkeys(hotkeys); this.publish(); }
        return this.status;
    }

    /** Read which overlays follow again (Start, Refresh, or a shown source of an overlay not in the list), then look at OBS again. */
    async refresh() {
        if (!this.tracking) return this.status;
        const seq = ++this.readSeq;
        this.lastRead = this.now();
        // (A stalled API answers "couldn't read" after a while rather than holding the page on Starting.)
        let timer = null;
        const read = await Promise.race([
            Promise.resolve().then(() => this.readFollowing()).catch(() => null),
            new Promise((resolve) => { timer = this.setTimer(() => resolve(null), READ_TIMEOUT_MS); }),
        ]);
        this.clearTimer(timer);
        // (Only the latest read counts: an older one landing late is dropped.)
        if (!this.tracking || seq !== this.readSeq) return this.status;
        const ok = !!(read && read.following instanceof Set && read.all instanceof Set);
        this.following = ok ? read.following : new Set();
        this.known = ok ? read.all : null;
        // (A watch made just now walks as it starts: only those from before look again.)
        const before = [...this.watches.values()];
        this.obsChanged();
        for (const w of before) w.recheck();
        return this.status;
    }

    /** The OBS connections changed (one connected, lost, added or removed): watch each connected one while tracking. */
    obsChanged() {
        if (!this.tracking) return;
        const live = new Set([...this.bridges()].filter((b) => b && b.connected));
        for (const [bridge, w] of this.watches) {
            if (!live.has(bridge)) { w.stop(); this.watches.delete(bridge); this.inFlight.delete(bridge); }
        }
        for (const bridge of live) {
            if (this.watches.has(bridge)) continue;
            const w = new ShownWatch({
                bridge,
                // (An overlay the last read didn't have, or no read: undefined, and the list is read again, at most every 30 s.)
                follows: (id) => (this.following.has(id) ? true : this.known && this.known.has(id) ? false : undefined),
                onChange: () => { this.forgetTimes(); this.publish(); }, // (a Stop too, or another OBS's: how long frames take is read afresh)
                onUnknown: () => { if (this.now() - this.lastRead > REREAD_MS) this.refresh(); },
                onLog: this.onLog,
                setTimer: this.setTimer,
                clearTimer: this.clearTimer,
                now: this.now,
            });
            this.watches.set(bridge, w);
            w.start();
        }
        this.publish();
    }

    /**
     * A frame from the page: checked, its mood laid over, sent to each OBS showing a following source. Answers what became of it: 'sent',
     * 'busy' (every OBS still had 3 in flight), 'capped' (past 30 a second), 'none-shown', 'bad', 'none' (no frame made), 'not-tracking'.
     * `reading`: the MediaPipe reading the page made it from (vtuberRecord's cleanReading), kept in the record with the frame and its fate.
     */
    frame(raw, reading) {
        if (!this.tracking || !this.shared) return 'not-tracking';
        const r = reading === undefined ? null : cleanReading(reading);
        if (r && reading.names !== undefined) { const names = cleanNames(reading.names); if (names) this.ring.names = names; }
        const kept = r ? { ...r, at: this.mono(), result: '', frame: null, rtt: null } : null;
        const result = this.send(this.other.on ? this.other.withWebcam(raw) : raw, kept);
        if (kept) {
            kept.result = result;
            this.ring.push(kept);
            // (A capture session running: the same reading into its live record, for the session's whole length (CAP-2).)
            if (this.tap) { try { this.tap.frame(kept, this.ring.names); } catch { /* the session's own to count */ } }
        }
        return result;
    }

    send(raw, kept) {
        if (raw == null) return kept ? 'none' : 'bad';
        const { readTrack, packTrack, NO_TIME } = this.shared.track;
        const f = readTrack(raw, this.scratch);
        if (!f) return 'bad';
        f.ag = NO_TIME; // (main's to say, once it goes: never the page's)
        const targets = [...this.watches].filter(([bridge, w]) => w.shown.length && bridge.connected).map(([bridge]) => bridge);
        // (Not sent: the frame as the page made it, checked.)
        if (!targets.length) { if (kept) kept.frame = packTrack(f); return 'none-shown'; }
        if (!this.rate.take()) { if (kept) kept.frame = packTrack(f); return 'capped'; }
        // (How old it is as it goes (VT-37): the tracker's read, then what's passed since by the computer's clock, which the page and main share.)
        if (kept) { const [, , wall, readMs] = kept.t; f.ag = readMs + Math.max(0, this.now() - wall); }
        const out = packTrack(this.moods.apply(f));
        if (kept) kept.frame = out;
        const m0 = this.mono();
        const answered = () => { if (kept && kept.rtt === null) kept.rtt = this.mono() - m0; };
        let sent = 0;
        for (const bridge of targets) {
            if (!this.inFlight.has(bridge)) this.inFlight.set(bridge, { n: 0 });
            const slot = this.inFlight.get(bridge);
            if (slot.n >= IN_FLIGHT) continue;
            slot.n += 1;
            const t0 = this.mono(), times = this.timesOf(bridge);
            bridge.emitEvent(this.shared.track.TRACK_EVENT, out).then(() => { this.note(times, t0, out.ag); answered(); }, () => {}).finally(() => { slot.n = Math.max(0, slot.n - 1); });
            sent += 1;
        }
        this.sent += sent;
        if (!sent && kept) { f.ag = NO_TIME; kept.frame = packTrack(f); }
        return sent ? 'sent' : 'busy';
    }

    /**
     * Save the last two minutes (the page's button, `by` 'button', or the hotkey, 'shortcut'): one gzipped JSON in the record folder, a new
     * file each time. Answers { ok, file, name, frames, seconds, bytes } or { ok: false, why: 'not-tracking' | 'off' | 'empty' | 'write' }.
     * A press while one writes answers that one's.
     */
    saveRecord(by = 'button') {
        if (!this.tracking) return Promise.resolve({ ok: false, why: 'not-tracking' });
        if (!this.record || !this.record.dir) return Promise.resolve({ ok: false, why: 'off' });
        if (this.saving) return this.saving;
        if (!this.ring.size) return Promise.resolve({ ok: false, why: 'empty' });
        const entries = this.ring.entries(), names = this.ring.names, events = this.ring.events();
        const wall = this.now(), mono = this.mono();
        const last = entries[entries.length - 1];
        this.saving = (async () => {
            try {
                const settings = await this.settings();
                const header = {
                    app: this.record.app || {},
                    saved: new Date(wall).toISOString(),
                    by,
                    // (Main's `at` is `mono`'s: a frame's wall time is wall - (mono - at). The page's own clocks are each frame's.)
                    clocks: { wall, mono },
                    settings: settingsOf(settings),
                    delegate: last.st[8] === 1 ? 'GPU' : 'CPU',
                    send: { hz: RATE_HZ, burst: BURST, inFlight: IN_FLIGHT },
                };
                const got = await writeRecord({ dir: this.record.dir, header, entries, names, events, now: new Date(wall) });
                const out = { ok: true, file: got.file, name: path.basename(got.file), frames: got.frames, seconds: got.seconds, bytes: got.bytes };
                this.onLog(`VTuber: saved the last ${Math.round(got.seconds)} s (${got.frames} frames) to ${got.file}`);
                try { this.onRecord(out); } catch { /* the page gone */ }
                return out;
            } catch (e) {
                this.onLog(`VTuber: couldn't save the last 2 minutes: ${(e && e.message) || e}`);
                return { ok: false, why: 'write' };
            } finally {
                this.saving = null;
            }
        })();
        return this.saving;
    }

    /** A mood's hotkey or button: toggles it (another switches to it). */
    pressMood(mood) {
        if (!this.tracking) return null;
        const on = this.moods.press(mood);
        this.publish();
        return on;
    }

    registerHotkeys(hotkeys) {
        this.unregisterHotkeys();
        for (const m of HOTKEY_ACTIONS) {
            const accel = hotkeys[m];
            if (!accel) { this.registered[m] = 'off'; continue; }
            let ok = false;
            const act = m === 'record' ? () => { this.saveRecord('shortcut'); } : () => this.pressMood(m);
            try { ok = this.shortcuts.register(accel, act); } catch { ok = false; }
            this.registered[m] = ok ? 'ok' : 'taken';
            if (ok) this.held.push(accel);
        }
    }

    unregisterHotkeys() {
        for (const accel of this.held) { try { this.shortcuts.unregister(accel); } catch { /* gone already */ } }
        this.held = [];
        this.registered = {};
    }

    /** One OBS's own times, so that one on another PC isn't mixed with one on this. */
    timesOf(bridge) {
        if (!this.times.has(bridge)) this.times.set(bridge, { rtts: [], ages: [], answeredAt: -Infinity });
        return this.times.get(bridge);
    }

    /**
     * An OBS answered a frame sent at `t0` (mono: the computer's clock may be set meanwhile), `ag` ms old as it went (`times`: that OBS's). After
     * a quiet spell they're read afresh: its network may be another. The frames it was stuck on, or the computer slept on, say nothing of the next,
     * and aren't an OBS that answers: slowed down past that, how long frames take isn't known any more, whatever it was before.
     */
    note(times, t0, ag) {
        const at = this.mono();
        if (at - times.answeredAt > QUIET_MS) { times.rtts = []; times.ages = []; }
        if (at - t0 > QUIET_MS) return;
        times.answeredAt = at;
        for (const [list, ms] of [[times.rtts, at - t0], [times.ages, ag]]) {
            if (ms === undefined) continue;
            list.push(ms);
            if (list.length > 300) list.shift();
        }
    }

    /** (An answer still to come goes to the times let go, never among the new ones.) */
    forgetTimes() { this.times = new Map(); }

    /**
     * How long frames take, from the last 300 an OBS answered since its times were last read afresh: the time from a frame's arrival here to
     * its answer to the emit_event (`medianMs`, `p95Ms`), and how old a frame is as it goes, from the picture in the page's hand (`agedMs`;
     * null while no OBS has answered lately, or no age is known). With more than one OBS: the quickest that answers, so "at least" holds for each.
     */
    timing() {
        const at = (list, q) => { const l = [...list].sort((a, b) => a - b); return l.length ? l[Math.min(l.length - 1, Math.floor(q * l.length))] : 0; };
        const all = [...this.times.values()].filter((t) => t.rtts.length), live = all.filter((t) => this.mono() - t.answeredAt <= QUIET_MS);
        const [best] = (live.length ? live : all).map((t) => ({ t, ms: at(t.rtts, 0.5) })).sort((a, b) => a.ms - b.ms);
        return { frames: this.sent, medianMs: best ? best.ms : 0, p95Ms: best ? at(best.t.rtts, 0.95) : 0, agedMs: live.length && best.t.ages.length ? at(best.t.ages, 0.5) : null };
    }

    get status() {
        const bridges = [...this.bridges()].filter(Boolean);
        return {
            tracking: this.tracking,
            /** 'none' (no OBS set up), 'off' (none connected), 'on'. */
            obs: !bridges.length ? 'none' : bridges.some((b) => b.connected) ? 'on' : 'off',
            /** The overlays with a following avatar (null: the API couldn't be read). */
            following: this.tracking && this.known ? this.following.size : null,
            /** The following sources shown, by OBS: [{ obs, sources }]. */
            shown: [...this.watches].filter(([, w]) => w.shown.length).map(([bridge, w]) => ({ obs: (bridge.name && bridge.name()) || bridge.status.host || 'OBS', sources: w.shown })),
            mood: this.moods.on,
            hotkeys: { ...this.registered },
            other: this.other.status,
        };
    }

    publish() {
        this.onStatus(this.status);
    }
}

/** The settings a record notes: what changes how a frame is made. */
const settingsOf = (s) => ({
    arms: s.arms, hands: s.hands, smile: s.smile, calibration: s.calibration,
    ...(s.other && s.other.on ? { other: { face: s.other.face, head: s.other.head, hands: s.other.hands, swap: s.other.swap } } : {}),
});

/** src/shared: the web app's trackFrame and faceFrame (ES modules: tools/sync-tracker.sh copies them). */
async function defaultImport() {
    const at = (f) => pathToFileURL(path.join(__dirname, '..', 'shared', f)).href;
    const [track, frame, arms] = await Promise.all([import(at('avatar/trackFrame.js')), import(at('tracker/faceFrame.js')), import(at('tracker/armFrame.js'))]);
    return { track, frame, arms };
}

module.exports = { Vtuber, ShownWatch, makeRate, makeMoods, cleanSettings, validHotkey, ARMS_DEFAULT, HANDS_DEFAULT, overlayIdOf, followingOf, MOODS, MOOD_KEY, DEFAULT_HOTKEYS, HOTKEY_ACTIONS, SHOWN_EVENTS, RATE_HZ, IN_FLIGHT, WALK_MAX_WAIT_MS };
