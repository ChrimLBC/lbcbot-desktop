'use strict';

/**
 * The Capture card's camera list and disk line (HANDOFF-vtuber-capture CAP-S): which cameras start ticked, the ticks and Front he chose (saved
 * in main by each camera's name, so they outlive the page and the app), a camera that failed tried again, and the hours left in words.
 *
 * <p>Apart from the card so a Node test can drive it (test/vtuberCaptureCard.test.js). Loaded by index.html as a plain script
 * (window.vtuberCaptureCams) and by Node with require. Nothing here touches the page or a camera.
 */
(function (root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.vtuberCaptureCams = api;
}(typeof self !== 'undefined' ? self : this, () => {
    /**
     * Cameras that are another app's picture, not a lens: they start unticked (a tick by hand still records one, and is kept). OBS's, NVIDIA
     * Broadcast's, and the common others; "virtual" in a name covers most (OBS, Windows, Elgato, Animaze, ManyCam, Streamlabs).
     */
    const VIRTUAL = /virtual|\bv-?cam\b|NVIDIA Broadcast|OBS-Camera|OBS Cam|Snap Camera|ManyCam|mmhmm|\bCamo\b|\bNDI\b|DroidCam|Iriun|EpocCam|SplitCam|YouCam|e2eSoft|Logi(tech)? Capture|VTube ?Studio|Animaze|Streamlabs|vMix|CamTwist|Prism Lens|Broadcast Camera/i;
    /** OBS's own camera, as each system lists it. */
    const OBS = /OBS Virtual Camera|OBS-Camera/i;
    const BUSY = 'Another app is using this camera.';
    const OBS_OFF = 'OBS Virtual Camera sends no picture: start the Virtual Camera in OBS.';
    /** A camera that failed is tried again this often while the card is on screen and not recording, one camera at a time. */
    const RETRY_MS = 5000;

    const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
    const isVirtual = (name) => VIRTUAL.test(String(name || ''));
    /** A name worth saving a tick under: a camera listed before it was ever opened has no label yet ("Camera 2"). */
    const savable = (pick) => typeof pick === 'string' && !!pick && !/^Camera \d+$/.test(pick);

    /** Each camera's saved name: its label, and for the second of the same label on, `label #2`, `#3` (in the order the system lists them). */
    function pickKeys(names) {
        const seen = new Map();
        return names.map((n) => {
            const j = (seen.get(n) || 0) + 1;
            seen.set(n, j);
            return j === 1 ? n : `${n} #${j}`;
        });
    }

    /** Ticked or not: the saved tick for a camera seen before; else a real camera ticked, a virtual one not. */
    const includeOf = (picks, pick, virtual) => (own(picks, pick) && typeof picks[pick] === 'boolean' ? picks[pick] : !virtual);

    /**
     * The list from what the system lists: `devices` [{ deviceId, label }], `standins` [{ i, fps }] (a check's), `picks` { name: ticked } and
     * `savedFront` (a name) as saved, `old` the cameras listed before (each kept as it was, so a re-list never touches a tick), `front` the key now.
     * Returns { cams, front, gone (the old cameras not listed now), same (the same keys in the same order) }.
     */
    function listCams({ devices = [], standins = [], picks = {}, savedFront = null, old = [], front = null } = {}) {
        const names = devices.map((d, i) => d.label || `Camera ${i + 1}`);
        const keys = pickKeys(names);
        const list = [
            ...devices.map((d, i) => ({ key: `d:${d.deviceId}`, kind: 'device', id: d.deviceId, name: names[i], pick: keys[i], virtual: isVirtual(names[i]) })),
            ...standins.map((s) => {
                const name = `Stand-in ${s.i + 1} · ${s.fps} fps`;
                return { key: `s:${s.i}`, kind: 'standin', i: s.i, name, pick: name, virtual: false };
            }),
        ];
        const was = new Map(old.map((c) => [c.key, c]));
        const cams = list.map((c) => {
            const w = was.get(c.key);
            if (w) {
                // (A camera whose label came late (once opened): its tick is read again under its real name, unless he ticked it here.)
                if (w.pick !== c.pick && !w.hand) w.include = includeOf(picks, c.pick, c.virtual);
                Object.assign(w, { name: c.name, pick: c.pick, virtual: c.virtual });
                return w;
            }
            return { ...c, include: includeOf(picks, c.pick, c.virtual), hand: false, auto: false, k: null, stream: null, opening: false, why: '', tried: 0, el: null };
        });
        let f = cams.some((c) => c.key === front) ? front : null;
        if (!f) {
            const saved = savedFront ? cams.find((c) => c.pick === savedFront) : null;
            f = (saved || cams.find((c) => c.include && c.kind === 'device') || cams.find((c) => c.include) || cams.find((c) => c.kind === 'device') || cams[0] || {}).key || null;
        }
        const same = cams.length === old.length && cams.every((c, j) => old[j].key === c.key);
        return { cams, front: f, gone: old.filter((c) => !cams.includes(c)), same };
    }

    /** Why a camera didn't open, in words. OBS's camera fails when its Virtual Camera isn't started: that's what it says, whatever the error. */
    function whyOf(err, name) {
        const n = err && err.name;
        if (OBS.test(String(name || ''))) return OBS_OFF;
        if (n === 'NotReadableError') return BUSY;
        if (n === 'AbortError') return 'This camera sends no picture.';
        return "This camera won't open.";
    }

    /**
     * A preview's open, settled: `stream` (it opened) or `err`. Opened: the why goes, and a camera that was left out only because it failed is
     * ticked as before. Failed: the why, and a camera he never ticked by hand (nor saved) is left out, since a Record would only go on without it.
     */
    function settle(c, { stream = null, err = null, picks = {} } = {}) {
        c.opening = false;
        if (stream) {
            c.why = '';
            if (c.auto) { c.auto = false; c.include = includeOf(picks, c.pick, c.virtual); }
            return c;
        }
        c.why = whyOf(err || {}, c.name);
        if (c.include && !c.hand && !own(picks, c.pick)) { c.include = false; c.auto = true; }
        return c;
    }

    /**
     * The next camera to try again, or null: only while the card is on screen and not recording, only a camera that failed, one at a time
     * (none while another is opening), each at most every RETRY_MS, the longest waiting first.
     */
    function retryNext(cams, { now = Date.now(), onScreen = true, busy = false } = {}) {
        if (!onScreen || busy || cams.some((c) => c.opening)) return null;
        const due = cams.filter((c) => c.kind === 'device' && c.why && !c.stream && now - (c.tried || 0) >= RETRY_MS);
        due.sort((a, b) => (a.tried || 0) - (b.tried || 0));
        return due[0] || null;
    }

    /* ---- The disk line ----------------------------------------------------------------------------------------------------------------- */

    const gb = (b) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${(b / 1e9).toFixed(b >= 100e9 ? 0 : 1)} GB`);
    /** Hours in words: whole hours, or minutes under an hour. */
    const dur = (h) => (!Number.isFinite(h) ? '' : h >= 1 ? `${Math.floor(h)} h` : `${Math.max(0, Math.floor(h * 60))} min`);
    const capGbOf = (d) => (d && Number.isFinite(d.cap) ? Math.round(d.cap / 1e9) : null);

    /**
     * The card's disk line. Before Record, `d` is main's room(): { free, cap, used, moves: { hours, by, canStart, left }, stream: {...} }; the
     * hours are the moves list's, and streaming's beside them when they differ by a tenth or more. While recording, `d` is the session's
     * status.disk: { free, cap, left, by, hours, measured }. Returns { text, low (no Record), why (the message for no Record) }.
     */
    function diskLine(d, running = false) {
        if (!d || !Number.isFinite(d.free)) return { text: '', low: false, why: '' };
        const cap = capGbOf(d);
        if (running) {
            const where = d.by === 'cap' ? `${gb(d.left)} left of ${cap} GB` : `${gb(d.free)} free`;
            return { text: Number.isFinite(d.hours) ? `${where} · about ${dur(d.hours)} left` : where, low: false, why: '' };
        }
        const m = d.moves || {}, s = d.stream || {};
        const where = m.by === 'cap' ? `${gb(m.left)} left of ${cap} GB` : `${gb(d.free)} free`;
        if (m.canStart === false) {
            return { text: m.by === 'cap' ? where : `Disk nearly full: ${gb(d.free)} free`, low: true, why: m.by === 'cap' ? `Under an hour left of your ${cap} GB.` : 'Not enough room on the disk for an hour.' };
        }
        const both = Number.isFinite(s.hours) && Number.isFinite(m.hours) && Math.abs(s.hours - m.hours) >= 0.1 * m.hours && dur(s.hours) !== dur(m.hours);
        return { text: `${where} · about ${dur(m.hours)}${both ? ` · ${dur(s.hours)} streaming` : ''}`, low: false, why: '' };
    }

    return { VIRTUAL, OBS, BUSY, OBS_OFF, RETRY_MS, isVirtual, savable, pickKeys, includeOf, listCams, whyOf, settle, retryNext, gb, dur, diskLine };
}));
