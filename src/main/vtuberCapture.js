'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL, fileURLToPath } = require('url');
const { DROP, LOST_CODES } = require('../renderer/vtuberCaptureQueue');
const { openLiveRecord, LIVE_FILE, LIVE_KIND } = require('./vtuberLive');
const { makeGiveWay, GIVE_WAY, KEEP_EVERY } = require('./vtuberCaptureGiveWay');

/**
 * VTuber capture's recording engine (HANDOFF-vtuber-capture CAP-1, capture-plan.md §2.1, §2.9, §2.11): main's half. A session opens one
 * hidden capture window (renderer/vtuberCapture.js) that pumps and encodes every camera; main makes the session's id and folder and writes
 * every file. Nothing here has IPC: CAP-2's card reaches start / stop / mark / status through main/index.js, which checks the page.
 *
 * <p>The session folder: `<userData>/vtuber-capture/<id>/` (0700), never named by a page. In it (each 0600):
 * - `cam-<k>.h264`: the camera's H.264 as an Annex-B stream (ffmpeg reads it as it is);
 * - `cam-<k>.idx`: one tab-separated row a frame the camera handed over, kept or dropped (INDEX_COLUMNS), flushed each second;
 * - `session.json`: kind `lbcbot-capture` v1: the app, the cameras (label, the mode asked and got), the clock, start, stop, the front
 *   camera, the move list and `marks` (each move's start and end, session ms, from the card's prompter);
 * - `live.jsonl.gz`: the VTuber page's tracker readings for the whole session (vtuberLive.js), on the same clock through its page's origin.
 * Files stay readable after a stop, a crashed window, a full disk or a quit: the index never names bytes that aren't written, and
 * session.json is written at the start (stop null) and again at the stop.
 *
 * <p>Beside the stream (CAP-R): a session is `moves` (the prompter's) or `stream` (quiet: no prompter; the motion gate keeps one frame a
 * second of a still camera). In both, the recording gives way to OBS (vtuberCaptureGiveWay.js): main reads the capture window's encoder
 * load and, when the app is connected to an OBS on this computer, OBS's own counters, and asks the window for fewer frames. Each camera's
 * still stretches and each give-way step go into session.json. A session the app never stopped (a crash, a power cut) is closed on the
 * app's next start (recoverSession): its counts from its index, its stop marked crashed.
 *
 * <p>The clock: every time is session ms, `performance.timeOrigin + performance.now()` in the capture window, the same clock as every other
 * window of the app. Each camera's own timestamps are fitted to it (a running minimum of in-hand - camera time) for status only; the index
 * keeps the raw times.
 */

const CAPTURE_DIR = 'vtuber-capture';
const SESSION_KIND = 'lbcbot-capture', SESSION_V = 1;
const MAX_CAMERAS = 8;
const BITRATE = Object.freeze({ default: 6e6, min: 1e6, max: 50e6 });
/**
 * Each mode's bitrate (CAP-S, 12-13): the lowest of 4, 6, 8 and 10 Mbps that keeps the compression line (the joints move within 2× the trackers'
 * own floor, p50 and p99) on the CAP-3 reels and the render, moves and stream (the gate's sparse frames) alike. It was 10 Mbps for both, then
 * 4. It moved to 6 on Chris's own stream footage (CAP-S2, 12-14): at 4 the front camera broke the 2× line at p50 on 4 of 5 moving windows
 * (2.01-2.12×) and the C920 on one; at 6 every moving window passes on both cameras (worst 1.89 / 1.78 and 1.83 / 1.86).
 */
const MODE_BITRATE = Object.freeze({ moves: 6e6, stream: 6e6 });
/** The recordings' cap, "Use at most N GB" on the card (GB of 1e9 bytes): 250 GB unless he sets another. */
const CAP = Object.freeze({ defaultGb: 250, minGb: 1, maxGb: 100000 });
/** A session's own bytes an hour are believed once it has run this long; each camera's are kept for the next session's estimate. */
const MEASURE_AFTER_MS = 60000;
/** The most names kept with a tick (the card's) and with a measured rate (a mode's): the oldest go first. */
const PICKS_MAX = 64, RATES_MAX = 32;
const KEY_EVERY_US = 1e6;
const FLUSH_MS = 1000;
/** Below this much free space a session stops; one starts only with room for an hour above it. */
const FLOOR_BYTES = 2 * 1024 ** 3;
/** An hour's bytes: the bitrate with room for variable rate, and an index row a frame. */
const HOUR_MARGIN = 1.25, INDEX_ROW_BYTES = 100;
/**
 * Main's write queue, for the whole session (shared out between its cameras): past this many bytes not yet on disk, a frame's chunk is
 * dropped (DROP.main), never held; and past ROWS_MAX rows waiting a camera's rows are counted, not kept (a disk that has stalled).
 */
const PENDING_MAX = 256 * 1024 * 1024, ROWS_MAX = 65536;
/** One chunk's ceiling (a 4K keyframe at a high bitrate is a few MB). */
const CHUNK_MAX = 32 * 1024 * 1024;
const OPEN_MS = 20000, STOP_MS = 5000;
/** On the way out of the app the live record's last bytes get this long (the quit waits 10 s for the whole stop). */
const QUIT_CLOSE_MS = 2000;
const INDEX_COLUMNS = Object.freeze(['n', 'offset', 'size', 'key', 'ts_us', 'in_hand_ms', 'capture_ms', 'wall_ms', 'w', 'h', 'dropped']);
const INDEX_HEAD = `# lbcbot-capture index v1: dropped 0 kept, 1 encoder queue full, 2 encoder gave none, 3 main's write queue full, 4 stopping, 5 gave way to the stream, 6 still (stream mode)\n${INDEX_COLUMNS.join('\t')}\n`;
const MODES = Object.freeze(['moves', 'stream']);
/** The most still stretches and give-way steps a session keeps (a camera's; the session's). */
const STILL_MAX = 20000, STEPS_MAX = 2000;
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
/** A thumbnail from the capture window (a JPEG for the card's preview): its most bytes, and the least time between two of a camera's. */
const THUMB_MAX = 64 * 1024, THUMB_EVERY_MS = 200;
/** The most marks a session keeps (the list is 48 moves; back, pause and again make more). */
const MARKS_MAX = 5000;
/** A page clock (timeOrigin + now, ms since 1970) this far from main's wall clock is not believed. */
const CLOCK_SLACK_MS = 24 * 3600 * 1000;

/* ---- Names and paths ------------------------------------------------------------------------------------------------------------------ */

const pad = (n, k = 2) => String(n).padStart(k, '0');
/** A session's id: YYYYMMDD-HHMMSS-<6 hex>, in the computer's own time. */
const sessionId = (d = new Date(), rand = () => crypto.randomBytes(3).toString('hex')) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${rand()}`;

/** The session's folder under `root`, or a throw: only an id of sessionId's shape, and only straight under root. */
function sessionDir(root, id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('not a session id');
    const dir = path.join(root, id);
    if (path.dirname(dir) !== path.resolve(root) || path.basename(dir) !== id) throw new Error('not under the capture folder');
    return dir;
}
const camFile = (dir, k, ext) => {
    if (!Number.isInteger(k) || k < 0 || k >= MAX_CAMERAS) throw new Error('not a camera');
    return path.join(dir, `cam-${k}.${ext}`);
};

/* ---- What may come in ----------------------------------------------------------------------------------------------------------------- */

/**
 * start()'s options checked: { cameras, bitrate, front, pageOrigin } or { why }. A camera is { deviceId, fps? (30 or 60; unset: 60 where
 * offered) }, or, only when `allowStandins` (a check run), { standin: { fps, offsetMs, jitterMs } }. `front`: the index of the camera the
 * model's input comes from, or null. `pageOrigin`: the VTuber page's performance.timeOrigin (its readings' clock), or null.
 */
function cleanStart(opts, { allowStandins = false, now = Date.now() } = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const list = Array.isArray(o.cameras) ? o.cameras : null;
    if (!list || !list.length || list.length > MAX_CAMERAS) return { why: `1 to ${MAX_CAMERAS} cameras` };
    const askedMode = o.mode == null ? 'moves' : o.mode;
    const bitrate = o.bitrate == null ? (MODES.includes(askedMode) ? MODE_BITRATE[askedMode] : BITRATE.default) : o.bitrate;
    if (!Number.isInteger(bitrate) || bitrate < BITRATE.min || bitrate > BITRATE.max) return { why: 'bitrate out of range' };
    const cameras = [];
    const seen = new Set();
    for (const c of list) {
        if (!c || typeof c !== 'object') return { why: 'not a camera' };
        if (c.standin) {
            const s = c.standin;
            const ok = allowStandins && Number.isInteger(s.fps) && s.fps >= 5 && s.fps <= 60
                && Number.isFinite(s.offsetMs) && s.offsetMs >= 0 && s.offsetMs <= 1000
                && Number.isFinite(s.jitterMs) && s.jitterMs >= 0 && s.jitterMs < 1000 / s.fps;
            if (!ok) return { why: 'not a stand-in' };
            cameras.push({ k: cameras.length, standin: { fps: s.fps, offsetMs: s.offsetMs, jitterMs: s.jitterMs }, ...(okName(c.name) ? { name: c.name } : {}) });
            continue;
        }
        if (typeof c.deviceId !== 'string' || !c.deviceId || c.deviceId.length > 512 || /[\0-\x1f]/.test(c.deviceId) || seen.has(c.deviceId)) return { why: 'not a camera' };
        if (c.fps != null && c.fps !== 30 && c.fps !== 60) return { why: 'fps 30 or 60' };
        seen.add(c.deviceId);
        cameras.push({ k: cameras.length, deviceId: c.deviceId, ...(c.fps ? { fps: c.fps } : {}), ...(okName(c.name) ? { name: c.name } : {}) });
    }
    const front = o.front == null ? null : o.front;
    if (front !== null && !int(front, 0, cameras.length - 1)) return { why: 'not a front camera' };
    const pageOrigin = o.pageOrigin == null ? null : o.pageOrigin;
    if (pageOrigin !== null && !pageTime(pageOrigin, now)) return { why: 'not a page clock' };
    const pc = o.pageClock == null ? null : o.pageClock;
    if (pc !== null && !(pc && typeof pc === 'object' && pageTime(pc.now, now) && pageTime(pc.wall, now))) return { why: 'not a page clock' };
    const pageClock = pc && { now: pc.now, wall: pc.wall };
    const mode = o.mode == null ? 'moves' : o.mode;
    if (!MODES.includes(mode)) return { why: 'not a mode' };
    return { cameras, bitrate, front, pageOrigin, pageClock, mode };
}

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
/** A camera's name as the card shows it (its label): the key its tick and its measured rate are kept under, never a file's name. */
const okName = (v, max = 200) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\0-\x1f]/.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
/**
 * A time on the page's clock (ms since 1970): after 1970 and not a day past main's. No floor against now: the page's clock is its load time
 * plus a monotonic count, which stands still while the Mac sleeps, so an app open for days (with nights asleep) reads well behind.
 */
const pageTime = (v, now) => fin(v) && v > 0 && v - now < CLOCK_SLACK_MS;
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const bytesOf = (d) => (d instanceof ArrayBuffer ? Buffer.from(d) : ArrayBuffer.isView(d) ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : null);

/** A row from the capture window checked: { k, n, ts, inHand, capture, wall, w, h, key, dropped, data (a Buffer or null) } or null. */
function cleanRow(m, cameraCount) {
    if (!m || typeof m !== 'object') return null;
    if (!int(m.k, 0, cameraCount - 1) || !int(m.n, 0, 2 ** 31) || !fin(m.ts) || Math.abs(m.ts) > Number.MAX_SAFE_INTEGER) return null;
    if (!fin(m.inHand) || !fin(m.wall) || !(m.capture === null || fin(m.capture)) || !int(m.w, 0, 16384) || !int(m.h, 0, 16384)) return null;
    if (!int(m.dropped, 0, 6)) return null;
    let data = null, dropped = m.dropped;
    if (dropped === DROP.kept) {
        data = bytesOf(m.data);
        if (!data || !data.length) return null;
        // (A chunk too big to take: the frame's row stays, dropped by main, so the frames after it wait for a keyframe.)
        if (data.length > CHUNK_MAX) { data = null; dropped = DROP.main; }
    }
    return { k: m.k, n: m.n, ts: Math.round(m.ts), inHand: m.inHand, capture: m.capture, wall: m.wall, w: m.w, h: m.h, key: m.key === true, dropped, data };
}

/**
 * An IPC call from `webContents`' own page: its top frame (no parent), a `file:` URL whose path is exactly `file` (a hash allowed; no query,
 * no host). Not a page it navigated to, not a frame inside it.
 */
function fromPage(event, webContents, file) {
    if (!event || !webContents || event.sender !== webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent || typeof frame.url !== 'string') return false;
    let u;
    try { u = new URL(frame.url); } catch { return false; }
    if (u.protocol !== 'file:' || u.host !== '' || u.search !== '') return false;
    try { return fileURLToPath(u) === file; } catch { return false; }
}

/**
 * The card's Record, as it comes from the page (index.js's 'vtuber-capture-start'), checked and turned into start()'s options: { cameras,
 * front, pageOrigin } or { why }. A camera is { deviceId } (a string the page listed), or { standin: i }, the i-th of `offered`, the stand-ins
 * a check run offers (none otherwise). Nothing else of the page's is passed on: no bitrate, no fps, no stand-in's own numbers.
 */
function cleanCardStart(raw, offered = []) {
    const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!o || !Array.isArray(o.cameras) || !o.cameras.length || o.cameras.length > MAX_CAMERAS) return { why: 'Pick a camera.' };
    const cameras = [];
    for (const c of o.cameras) {
        if (!c || typeof c !== 'object') return { why: 'not a camera' };
        if (c.standin !== undefined) {
            if (!int(c.standin, 0, offered.length - 1)) return { why: 'not a camera' };
            cameras.push({ standin: { ...offered[c.standin] }, ...(okName(c.name) ? { name: c.name } : {}) });
        } else if (typeof c.deviceId === 'string' && c.deviceId && c.deviceId.length <= 512 && !/[\0-\x1f]/.test(c.deviceId)) {
            cameras.push({ deviceId: c.deviceId, ...(okName(c.name) ? { name: c.name } : {}) });
        } else {
            return { why: 'not a camera' };
        }
    }
    if (o.front != null && !int(o.front, 0, cameras.length - 1)) return { why: 'not a front camera' };
    if (o.pageOrigin != null && !fin(o.pageOrigin)) return { why: 'not a page clock' };
    if (o.pageNow != null && !fin(o.pageNow)) return { why: 'not a page clock' };
    if (o.mode != null && !MODES.includes(o.mode)) return { why: 'not a mode' };
    return {
        cameras, front: o.front == null ? null : o.front, pageOrigin: o.pageOrigin == null ? null : o.pageOrigin, mode: o.mode || 'moves',
        // (The page's clock as Record left it, against main's as it came: with the capture window's the same way, the two clocks' gap.)
        pageClock: o.pageNow == null ? null : { now: o.pageNow, wall: Date.now() },
    };
}

/* ---- The index ------------------------------------------------------------------------------------------------------------------------ */

const ms3 = (x) => (Math.round(x * 1000) / 1000).toFixed(3);
/** The page clock's gap to the session's: (capture window now - main's wall) - (page now - main's wall), each taken as it came. */
const pageOffset = (s) => (s.capClock && s.pageClock
    ? Math.round(((s.capClock.now - s.capClock.wall) - (s.pageClock.now - s.pageClock.wall)) * 1000) / 1000 : null);

/** One index row as written (INDEX_COLUMNS, tabs, a newline). A dropped frame: offset -1, size 0. */
const indexRow = (r) => `${r.n}\t${r.offset}\t${r.size}\t${r.key ? 1 : 0}\t${r.ts}\t${ms3(r.inHand)}\t${r.capture == null ? '-' : ms3(r.capture)}\t${Math.round(r.wall)}\t${r.w}\t${r.h}\t${r.dropped}\n`;

/** An index file's text read back: its rows (a partial last line, as a crash may leave, is left out). */
function parseIndex(text) {
    const rows = [];
    const lines = String(text).split('\n');
    lines.pop(); // (after the last newline: empty, or a line cut short)
    for (const line of lines) {
        if (!line || line[0] === '#' || line.startsWith('n\t')) continue;
        const v = line.split('\t');
        if (v.length !== INDEX_COLUMNS.length) continue;
        rows.push({ n: +v[0], offset: +v[1], size: +v[2], key: v[3] === '1', ts: +v[4], inHand: +v[5], capture: v[6] === '-' ? null : +v[6], wall: +v[7], w: +v[8], h: +v[9], dropped: +v[10] });
    }
    return rows;
}

/* ---- The clock fit ---------------------------------------------------------------------------------------------------------------------- */

/**
 * A camera's time mapped to the session clock: session ≈ ts/1000 + the least (in-hand - ts/1000) seen, the frame that waited least. A
 * camera time that goes back (the camera reopened) starts the fit again. For status only: the index keeps the raw times.
 */
function makeFit() {
    let min = Infinity, last = -Infinity, count = 0;
    return {
        /** A frame: its wait over the fit's best (ms). */
        add(tsUs, inHandMs) {
            if (tsUs < last) { min = Infinity; count = 0; }
            last = tsUs;
            const d = inHandMs - tsUs / 1000;
            if (d < min) min = d;
            count += 1;
            return d - min;
        },
        get offsetMs() { return Number.isFinite(min) ? min : null; },
        get count() { return count; },
        map(tsUs) { return Number.isFinite(min) ? tsUs / 1000 + min : null; },
    };
}

/* ---- The disk guard ----------------------------------------------------------------------------------------------------------------- */

/** An hour of the cameras at `bitrate` (bytes): the video with room for its variable rate, and the index. */
const hourBytes = (cameras, bitrate) => Math.ceil(cameras.length * (bitrate / 8) * 3600 * HOUR_MARGIN
    + cameras.reduce((a, c) => a + ((c.standin && c.standin.fps) || c.fps || 60), 0) * 3600 * INDEX_ROW_BYTES);
/** Free bytes where `dir` is (statfs: available to this user). */
async function freeBytes(statfs, dir) {
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
}
const roomToStart = (free, need, floor = FLOOR_BYTES) => free >= need + floor;

/**
 * Bytes an hour for `cameras` ({ name?, fps? }) in `mode`: each camera's last measured rate in that mode (`rates`, as saved: { mode: { name:
 * { bph } } }), or the padded estimate at `bitrate` (the mode's). Returns { bytes, measured (how many cameras had a measured rate) }.
 */
function hourFor(cameras, mode, rates, bitrate = MODE_BITRATE[mode] || BITRATE.default) {
    const r = rates && typeof rates === 'object' && rates[mode] && typeof rates[mode] === 'object' ? rates[mode] : {};
    let bytes = 0, measured = 0;
    for (const c of cameras) {
        const m = c && okName(c.name) && Object.prototype.hasOwnProperty.call(r, c.name) ? r[c.name] : null;
        if (m && fin(m.bph) && m.bph > 0) { bytes += m.bph; measured += 1; } else bytes += hourBytes([{ fps: (c && c.fps) || 30 }], bitrate);
    }
    return { bytes: Math.ceil(bytes), measured };
}

/**
 * The room left for recordings: the smaller of the cap's (cap - used) and the disk's (free - floor), `by` whichever it was, the hours that
 * is at `hour` bytes an hour, and whether an hour fits (a session starts only with an hour's room, as at the floor).
 */
function roomOf({ free, floor = FLOOR_BYTES, cap = null, used = 0, hour }) {
    const disk = fin(free) ? Math.max(0, free - floor) : null;
    const under = fin(cap) ? Math.max(0, cap - (used || 0)) : null;
    // (A disk that can't be read gives no hours: the cap alone would promise room that may not be there.)
    const left = disk === null ? null : under === null ? disk : Math.min(disk, under);
    const by = left === null ? null : under !== null && under <= disk ? 'cap' : 'disk';
    return { left, by, hours: left === null || !(hour > 0) ? null : left / hour, canStart: disk !== null && left !== null && hour > 0 && left >= hour };
}

/**
 * Bytes the recordings take: every file under each session's folder (readdir and a stat a file, links never followed). Read when the card
 * reads the disk and at Record, never each second: a session's own bytes are main's count of what it wrote.
 */
async function usedBytes(root, { fsp = fs.promises, depth = 3 } = {}) {
    const walk = async (dir, d) => {
        let names = [];
        try { names = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
        let n = 0;
        for (const e of names) {
            const p = path.join(dir, e.name);
            if (e.isFile()) { try { n += (await fsp.lstat(p)).size; } catch { /* gone */ } } else if (e.isDirectory() && d > 0) n += await walk(p, d - 1);
        }
        return n;
    };
    let ids = [];
    try { ids = await fsp.readdir(root); } catch { return 0; }
    let total = 0;
    for (const id of ids) if (ID_RE.test(id)) total += await walk(path.join(root, id), depth);
    return total;
}

/** The cap in bytes from what's saved (the default when nothing valid is). */
const capGbOf = (saved) => (saved && int(saved.capGb, CAP.minGb, CAP.maxGb) ? saved.capGb : CAP.defaultGb);

/**
 * The card's choices (index.js's 'vtuber-capture-prefs'), checked and merged into what's saved: { patch } or { why }. `capGb` a whole number
 * of GB; `picks` { name: ticked } (merged, the newest last, at most PICKS_MAX kept); `front` a name or null.
 */
function cleanPrefs(raw, saved = {}) {
    const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!o) return { why: 'not a choice' };
    const patch = {};
    if (o.capGb !== undefined) {
        if (!int(o.capGb, CAP.minGb, CAP.maxGb)) return { why: `${CAP.minGb} to ${CAP.maxGb} GB` };
        patch.capGb = o.capGb;
    }
    if (o.picks !== undefined) {
        if (!o.picks || typeof o.picks !== 'object' || Array.isArray(o.picks)) return { why: 'not a pick' };
        const entries = Object.entries(o.picks);
        if (entries.length > PICKS_MAX) return { why: 'too many picks' };
        const picks = {};
        const was = saved && saved.picks && typeof saved.picks === 'object' && !Array.isArray(saved.picks) ? saved.picks : {};
        for (const [k, v] of Object.entries(was)) if (okName(k, 220) && typeof v === 'boolean') picks[k] = v;
        for (const [k, v] of entries) {
            if (!okName(k, 220) || typeof v !== 'boolean') return { why: 'not a pick' };
            delete picks[k];
            picks[k] = v;
        }
        const keys = Object.keys(picks);
        for (const k of keys.slice(0, Math.max(0, keys.length - PICKS_MAX))) delete picks[k];
        patch.picks = picks;
    }
    if (o.front !== undefined) {
        if (o.front !== null && !okName(o.front, 220)) return { why: 'not a camera' };
        patch.front = o.front;
    }
    if (!Object.keys(patch).length) return { why: 'nothing to save' };
    return { patch };
}

/** What the card is told of the saved choices: { capGb, picks, front }, each checked. */
function prefsOut(saved) {
    const s = saved && typeof saved === 'object' ? saved : {};
    const picks = {};
    if (s.picks && typeof s.picks === 'object' && !Array.isArray(s.picks)) for (const [k, v] of Object.entries(s.picks)) if (okName(k, 220) && typeof v === 'boolean') picks[k] = v;
    return { capGb: capGbOf(s), picks, front: okName(s.front, 220) ? s.front : null, min: CAP.minGb, max: CAP.maxGb };
}
const roomToGoOn = (free, floor = FLOOR_BYTES) => free >= floor;

/* ---- A camera's two files ----------------------------------------------------------------------------------------------------------- */

/**
 * A camera's writer: chunks and rows wait in memory and go to disk each second (flush), the video first, then the rows that name it, so
 * the index never names bytes that aren't written. Past `pendingMax` bytes waiting or being written, a chunk is dropped (its row says
 * so), and so is every chunk after it up to the next keyframe: a P-frame whose reference is gone decodes as garbage.
 */
async function openCameraFiles(dir, k, { fsp = fs.promises, pendingMax = PENDING_MAX, rowsMax = ROWS_MAX } = {}) {
    const video = await fsp.open(camFile(dir, k, 'h264'), 'wx', 0o600);
    let index;
    try {
        index = await fsp.open(camFile(dir, k, 'idx'), 'wx', 0o600);
        await index.write(INDEX_HEAD);
    } catch (e) {
        await video.close().catch(() => {});
        if (index) await index.close().catch(() => {});
        throw e;
    }
    let indexBytes = Buffer.byteLength(INDEX_HEAD);
    let bytes = 0, written = 0, rowsWritten = 0, rowsLost = 0, pendingBytes = 0, bufs = [], rows = [], closed = false, failed = null, chain = Promise.resolve();
    let broken = false;
    return {
        get bytes() { return written; },
        /** The index's bytes on disk. */
        get indexBytes() { return indexBytes; },
        get rows() { return rowsWritten; },
        get rowsLost() { return rowsLost; },
        get pending() { return pendingBytes; },
        get failed() { return failed; },
        /** A row, with its chunk's bytes (a Buffer) or none. Returns the row's drop code (DROP.main when the queue is full). */
        add(row, data) {
            if (closed) return row.dropped || DROP.stop;
            if (rows.length >= rowsMax) { rowsLost += 1; broken = true; return DROP.main; }
            if (row.dropped === DROP.main) broken = true;
            if (data && (pendingBytes + data.length > pendingMax || (broken && !row.key))) { data = null; row.dropped = DROP.main; broken = true; }
            if (data) broken = false;
            if (data) {
                row.offset = bytes; row.size = data.length;
                bytes += data.length; pendingBytes += data.length;
                bufs.push(data);
            } else {
                row.offset = -1; row.size = 0;
            }
            rows.push(indexRow(row));
            return row.dropped;
        },
        /** What waits, to disk: the video, then its rows, one flush after another. A failed write (a full disk) is kept in `failed` and thrown. */
        flush() {
            const next = chain.then(flushNow);
            chain = next.catch(() => {});
            return next;
        },
        async close() {
            if (closed) return;
            closed = true;
            await chain;
            await Promise.allSettled([video.close(), index.close()]);
        },
    };
    async function flushNow() {
            if (failed) throw failed;
            if (!bufs.length && !rows.length) return;
            const b = bufs, r = rows;
            bufs = []; rows = [];
            try {
                if (b.length) {
                    let done = 0;
                    const total = b.reduce((a, x) => a + x.length, 0);
                    const { bytesWritten } = await video.writev(b, written);
                    done = bytesWritten;
                    if (done < total) {
                        const rest = Buffer.concat(b).subarray(done);
                        for (let at = 0; at < rest.length;) {
                            const { bytesWritten: w } = await video.write(rest, at, rest.length - at, written + done + at);
                            if (!w) throw Object.assign(new Error('nothing written'), { code: 'EIO' });
                            at += w;
                        }
                    }
                    written += total;
                    pendingBytes -= total;
                }
                if (r.length) {
                    const text = Buffer.from(r.join(''));
                    for (let at = 0; at < text.length;) {
                        const { bytesWritten: w } = await index.write(text, at, text.length - at, null);
                        if (!w) throw Object.assign(new Error('nothing written'), { code: 'EIO' });
                        at += w;
                    }
                    rowsWritten += r.length;
                    indexBytes += text.length;
                }
            } catch (e) {
                failed = e;
                throw e;
            }
    }
}

/** session.json, whole each time: written beside and renamed over, so a reader never sees half of one. */
async function writeSessionJson(dir, doc, { fsp = fs.promises } = {}) {
    const file = path.join(dir, 'session.json'), tmp = `${file}.tmp`;
    // (A new file each time: 'wx' never follows a link left at its name.)
    await fsp.rm(tmp, { force: true });
    // (CAP-7p2: on the disk before the rename: a phone video's add or Undo rewrites a finished session's file.)
    const fh = await fsp.open(tmp, 'wx', 0o600);
    try { await fh.writeFile(`${JSON.stringify(doc, null, 2)}\n`); await fh.sync(); } finally { await fh.close(); }
    await fsp.rename(tmp, file);
}

/* ---- A session the app never stopped -------------------------------------------------------------------------------------------- */

const num = (v) => (fin(v) ? v : 0);
/** A camera's count for one drop code (0 when the session predates it). */
const dropOf = (c, code) => (c.drops && Number.isFinite(c.drops[code]) ? c.drops[code] : 0);
/** Rows by drop code: [kept, queue, encoder, main, stop, gave way, still]. */
const countCodes = (rows) => {
    const codes = [0, 0, 0, 0, 0, 0, 0];
    for (const r of rows) if (int(r.dropped, 0, 6)) codes[r.dropped] += 1;
    return codes;
};

/**
 * A session folder whose session.json has no stop (the app crashed, or the computer lost power): each camera's counts read back from its
 * index (a row a crash cut short is left out, and its video's bytes past the last row are never named), its open still stretches and move
 * closed, and its stop set to its files' last write and marked crashed; session.json written again, so it moves and reads like any other.
 * Answers the doc written, or null (not a session, or one that stopped).
 */
async function recoverSession(dir, { fsp = fs.promises, now = Date.now() } = {}) {
    let doc;
    try { doc = JSON.parse(await fsp.readFile(path.join(dir, 'session.json'), 'utf8')); } catch { return null; }
    if (!doc || typeof doc !== 'object' || doc.kind !== SESSION_KIND || doc.stop || !Array.isArray(doc.cameras)) return null;
    let last = 0;
    const seen = async (file) => {
        try { const st = await fsp.stat(file); last = Math.max(last, st.mtimeMs); return st; } catch { return null; }
    };
    await seen(path.join(dir, 'session.json'));
    await seen(path.join(dir, LIVE_FILE));
    const why = 'crashed: the app ended without stopping it';
    for (const c of doc.cameras) {
        if (!c || typeof c !== 'object' || !int(c.k, 0, MAX_CAMERAS - 1)) continue;
        const idx = camFile(dir, c.k, 'idx');
        if (!(await seen(idx))) continue;
        const video = await seen(camFile(dir, c.k, 'h264'));
        const codes = countCodes(parseIndex(await fsp.readFile(idx, 'utf8')));
        Object.assign(c, {
            frames: codes.reduce((a, x) => a + x, 0), kept: codes[DROP.kept], dropped: LOST_CODES.reduce((a, x) => a + codes[x], 0),
            leftOut: { gaveWay: codes[DROP.gaveWay], still: codes[DROP.still] }, bytes: video ? video.size : 0,
        });
        if (Array.isArray(c.still)) for (const x of c.still) if (x && x.end === null) x.cut = why;
    }
    if (Array.isArray(doc.marks)) { const m = doc.marks[doc.marks.length - 1]; if (m && m.end === null) m.cut = why; }
    doc.stop = { wall: new Date(last || now).toISOString(), why, recovered: new Date(now).toISOString() };
    await writeSessionJson(dir, doc, { fsp });
    return doc;
}

/* ---- The engine -------------------------------------------------------------------------------------------------------------------- */

/**
 * One session at a time. `deps`: root (the vtuber-capture folder), app (what session.json says of the app), BrowserWindow and
 * MessageChannelMain (Electron's, or a test's), statfs, log, allowStandins (a check run only), html and preload (the capture window's).
 */
class VtuberCapture {
    constructor(deps) {
        this.deps = { statfs: fs.promises.statfs, log: () => {}, allowStandins: false, floor: FLOOR_BYTES, flushMs: FLUSH_MS, ...deps };
        this.s = null;
        this.last = null;
        this.pageUrl = this.deps.html ? pathToFileURL(this.deps.html).href : null;
    }

    get running() { return !!this.s && !this.s.ending; }

    /** Whether `contents` is the capture window of a session that's running: the camera rule's one widening (main/index.js). */
    holds(contents) {
        const s = this.s;
        if (!s || s.ending || !s.win || s.win.isDestroyed() || contents !== s.win.webContents) return false;
        return !!this.pageUrl && contents.getURL() === this.pageUrl;
    }

    /** Whether an OBS on this computer is connected: deps.obsStats answers a promise for one, null for none. */
    obsHere() {
        try {
            const p = this.deps.obsStats ? this.deps.obsStats() : null;
            if (p && typeof p.then === 'function') p.then(null, () => {});
            return p !== null && p !== undefined;
        } catch {
            return false;
        }
    }

    /** The card's saved choices and the measured rates (deps.prefs: { get, save }; none in a test without it). */
    saved() {
        try { return (this.deps.prefs && this.deps.prefs.get()) || {}; } catch { return {}; }
    }

    /** The recordings' cap in bytes. */
    capBytes() { return capGbOf(this.saved()) * 1e9; }

    /** Bytes the recordings take now (the test hook's number when a check set one). */
    async used() {
        if (Number.isFinite(this.testUsed)) return this.testUsed;
        return usedBytes(this.deps.root);
    }

    /** A session's own bytes so far: every camera's video and index, and the live record. Main's count of what it wrote: no stat. */
    sessionBytes(s) {
        let n = s.live ? s.live.bytes || 0 : 0;
        for (const c of s.cameras) if (c.files) n += c.files.bytes + c.files.indexBytes;
        return n;
    }

    /**
     * The disk while a session runs: what's free, the cap, the recordings' bytes, and the hours left at the session's own bytes an hour once it
     * has run MEASURE_AFTER_MS (its estimate before).
     */
    diskNow(s) {
        const ms = s.start ? Date.now() - Date.parse(s.start.wall) : 0;
        const bytes = this.sessionBytes(s);
        const measured = ms >= MEASURE_AFTER_MS && bytes > 0;
        const hour = measured ? Math.round((bytes / ms) * 3600e3) : s.need;
        const used = (s.usedStart || 0) + bytes;
        const r = roomOf({ free: s.free, floor: this.deps.floor, cap: s.cap, used, hour });
        return { free: s.free, floor: this.deps.floor, hour, measured, cap: s.cap, used, bytes, left: r.left, by: r.by, hours: r.hours };
    }

    /** Each camera's bytes an hour in this session's mode, kept for the next session's estimate (a session that ran MEASURE_AFTER_MS). */
    keepRates(s) {
        const p = this.deps.prefs;
        const ms = s.start && s.stop ? Date.parse(s.stop.wall) - Date.parse(s.start.wall) : 0;
        if (!p || ms < MEASURE_AFTER_MS) return;
        const on = s.cameras.filter((c) => c.files && c.kept > 0 && okName(c.ask.name || c.label));
        if (!on.length) return;
        // (The live record shared out between the cameras: the sum of their rates is the session's.)
        const live = (s.live ? s.live.bytes || 0 : 0) / on.length;
        const saved = this.saved();
        const all = saved.rates && typeof saved.rates === 'object' && !Array.isArray(saved.rates) ? { ...saved.rates } : {};
        const mine = all[s.mode] && typeof all[s.mode] === 'object' ? { ...all[s.mode] } : {};
        for (const c of on) {
            const name = c.ask.name || c.label;
            delete mine[name];
            mine[name] = { bph: Math.round(((c.files.bytes + c.files.indexBytes + live) / ms) * 3600e3), at: new Date().toISOString() };
        }
        const keys = Object.keys(mine);
        for (const k of keys.slice(0, Math.max(0, keys.length - RATES_MAX))) delete mine[k];
        all[s.mode] = mine;
        try { p.save({ rates: all }); } catch (e) { this.deps.log(`Capture: rates not kept: ${e.message}`); }
    }

    /** Free bytes where sessions go (the test hook's number when a check set one). */
    async free() {
        if (Number.isFinite(this.testFree)) return this.testFree;
        return freeBytes(this.deps.statfs, this.deps.root);
    }

    /**
     * Start a session: { ok: true, id, dir, cameras } once every camera opened or failed, or { ok: false, why }. CAP-7p2: claimed before
     * its first wait (`starting`), so nothing else starts, and no phone video is added, while it checks the disk and the encoders.
     */
    async start(opts) {
        if (this.s || this.starting) return { ok: false, why: 'A session is running.' };
        this.starting = true;
        try { return await this.begin(opts); } finally { this.starting = false; }
    }

    /** A session running, or one starting. */
    active() { return !!(this.s || this.starting); }

    async begin(opts) {
        if (this.s) return { ok: false, why: 'A session is running.' };
        const clean = cleanStart(opts, { allowStandins: this.deps.allowStandins });
        if (clean.why) return { ok: false, why: clean.why };
        const { cameras, bitrate, front, pageOrigin, pageClock, mode } = clean;
        const need = hourFor(cameras.map((c) => ({ name: c.name, fps: (c.standin && c.standin.fps) || c.fps || 60 })), mode, this.saved().rates, bitrate).bytes;
        let free;
        try { await fs.promises.mkdir(this.deps.root, { recursive: true, mode: 0o700 }); free = await this.free(); } catch (e) { return { ok: false, why: `The disk can't be read: ${e.code || e.message}` }; }
        const cap = this.capBytes(), usedStart = await this.used();
        const room = roomOf({ free, floor: this.deps.floor, cap, used: usedStart, hour: need });
        if (!room.canStart) return { ok: false, why: room.by === 'cap' ? `Under an hour left of your ${Math.round(cap / 1e9)} GB.` : 'Not enough room on the disk for an hour.', free, need };
        // (NVIDIA's video encoders are shared with OBS's: what's in use now, read before any camera opens (null: not known, nothing refused).)
        let encoders = null;
        if (this.deps.encoders) { try { encoders = await this.deps.encoders(); } catch { encoders = null; } }
        if (this.s) return { ok: false, why: 'A session is running.' };
        // (Stream mode beside an OBS on this computer starts low and ramps up: GIVE_WAY's slow start. A check's control run never does.)
        const startLevel = mode === 'stream' && !this.giveWayOff && this.obsHere() ? GIVE_WAY.startLevel : 0;

        const id = sessionId();
        const dir = sessionDir(this.deps.root, id);
        const s = this.s = {
            id, dir, bitrate, need, cap, usedStart, cameras: cameras.map((c) => ({
                k: c.k, ask: c, label: null, asked: null, got: null, codec: null, hw: null, standin: null, state: 'opening', why: null,
                files: null, fit: makeFit(), frames: 0, kept: 0, drops: [0, 0, 0, 0, 0, 0, 0], lost: 0, prevTs: null, excess: 0, lastFrames: 0, fps: 0,
                lastKept: 0, keptFps: 0, still: [], isStill: false,
            })),
            origin: null, start: null, stop: null, win: null, port: null, timer: null, ending: null, bad: 0, made: null, free,
            opened: null, stopped: null, front, pageOrigin, pageClock, capClock: null, marks: [], live: null, dirty: false,
            mode, encoders, gw: makeGiveWay({ start: startLevel, waitRamp: true }), level: startLevel, steps: startLevel ? [{ wall: Date.now(), level: startLevel, why: 'stream mode beside OBS starts low', start: true }] : [], load: null, loadStat: { n: 0, sum: 0, peak: 0, inFlightPeak: 0 },
            obs: { looks: 0, last: null, skipped: 0, renderSkipped: 0, outputSkipped: 0, renderFrames: 0, outputFrames: 0 },
        };
        // (Past the encoders' budget a camera is refused before it opens: OBS's stream and recording keep theirs.)
        if (encoders && Number.isInteger(encoders.budget)) {
            let real = 0;
            for (const c of s.cameras) {
                if (c.ask.standin) continue;
                real += 1;
                if (real > encoders.budget) Object.assign(c, { state: 'failed', why: 'no free video encoder: OBS keeps the ones it needs' });
            }
        }
        try {
            await fs.promises.mkdir(dir, { mode: 0o700 });
            const pendingMax = Math.floor(PENDING_MAX / s.cameras.length);
            for (const c of s.cameras) c.files = await openCameraFiles(dir, c.k, { pendingMax });
            s.live = await openLiveRecord(dir, { id, pageOrigin, app: this.deps.app || null });
            s.start = { wall: new Date().toISOString() };
            await this.writeJson(s);
        } catch (e) {
            if (this.s === s && !s.ending) await this.finish(`couldn't write: ${e.code || e.message}`);
        }
        // (A stop that came while the files were being made: what was opened is closed, and nothing more starts.)
        if (this.s !== s || s.ending) {
            for (const c of s.cameras) if (c.files) await c.files.close();
            if (s.live) await s.live.close().catch(() => {});
            return { ok: false, why: (this.last && this.last.why && `The session ended: ${this.last.why}.`) || "Couldn't write the session." };
        }

        if (!s.cameras.some((c) => c.state === 'opening')) {
            await this.finish('no camera: no free video encoder');
            return { ok: false, why: 'No camera opened (no free video encoder: OBS keeps the ones it needs).' };
        }
        let opened;
        s.opened = new Promise((r) => { opened = r; });
        s.openedDone = opened;
        try {
            this.openWindow(s, cameras.filter((c) => s.cameras[c.k].state === 'opening'));
        } catch (e) {
            await this.finish(`window: ${e.message}`);
            return { ok: false, why: "The capture window didn't open." };
        }
        s.timer = setInterval(() => this.tick(), this.deps.flushMs);
        s.gwTimer = setInterval(() => { this.look(s); }, GIVE_WAY.lookMs);
        // (A recording mustn't be napped: macOS's App Nap slows a hidden window's timers and pumps.)
        if (this.deps.powerSaveBlocker) s.blocker = this.deps.powerSaveBlocker.start('prevent-app-suspension');
        // (Cameras opened one at a time beside OBS get their gaps on top.)
        const openMs = OPEN_MS + (s.level > 0 ? cameras.length * GIVE_WAY.openGapMs : 0);
        const done = await Promise.race([s.opened, new Promise((r) => setTimeout(() => r('timeout'), openMs))]);
        if (this.s !== s || s.ending) return { ok: false, why: (this.last && this.last.why) || 'The session ended.' };
        if (done === 'timeout') {
            s.gw.rampFrom(Date.now());
            s.cameras.forEach((c) => {
                if (c.state !== 'opening') return;
                c.state = 'failed'; c.why = 'no answer';
                // (The window lets that camera go: it records nothing after main called it failed.)
                try { s.port.postMessage({ type: 'drop', k: c.k }); } catch { /* gone */ }
            });
        }
        if (!s.cameras.some((c) => c.state === 'on')) {
            const why = s.cameras.map((c) => c.why).filter(Boolean)[0] || 'no camera opened';
            await this.stop(`no camera: ${why}`);
            return { ok: false, why: `No camera opened (${why}).` };
        }
        await this.writeJson(s).catch(() => {});
        return { ok: true, id, dir, cameras: s.cameras.map((c) => ({ k: c.k, state: c.state, label: c.label, got: c.got, why: c.why })) };
    }

    openWindow(s, cameras) {
        const { BrowserWindow, MessageChannelMain } = this.deps;
        const win = s.win = new BrowserWindow({
            show: false, width: 320, height: 240, title: 'LBCBot capture', skipTaskbar: true, paintWhenInitiallyHidden: false,
            webPreferences: { preload: this.deps.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
        });
        // (Its own page and nothing else, ever.)
        win.webContents.on('will-navigate', (e) => e.preventDefault());
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('render-process-gone', (_e, d) => { if (this.s === s) this.stop(`window gone (${(d && d.reason) || 'gone'})`); });
        win.on('closed', () => { if (this.s === s) this.stop('window closed'); });
        const { port1, port2 } = new MessageChannelMain();
        s.port = port1;
        port1.on('message', (e) => { if (this.s === s) this.onMessage(s, e.data); });
        port1.start();
        win.loadFile(this.deps.html).then(() => {
            if (this.s !== s || s.ending || win.isDestroyed()) return;
            win.webContents.postMessage('vtuber-capture-port', null, [port2]);
            s.portSent = true;
            // (Stream mode: the gate keeps one frame a second of a still camera, and no software encoder ever takes the stream's CPU.)
            port1.postMessage({ type: 'start', bitrate: s.bitrate, keyEveryUs: KEY_EVERY_US, cap: 8, cameras, gate: s.mode === 'stream', software: s.mode !== 'stream', every: KEEP_EVERY[s.level], openGapMs: s.level > 0 ? GIVE_WAY.openGapMs : 0 });
        }).catch((e) => { if (this.s === s) this.stop(`window didn't load: ${e.message}`); });
    }

    onMessage(s, m) {
        if (!m || typeof m !== 'object') { s.bad += 1; return; }
        const cam = (k) => (Number.isInteger(k) ? s.cameras[k] : null);
        switch (m.type) {
            case 'row': {
                const r = cleanRow(m, s.cameras.length);
                if (!r) { s.bad += 1; return; }
                const c = s.cameras[r.k];
                // (Only a camera that's on: one main called failed (no answer in time) was told to stop.)
                if (c.state !== 'on') { s.bad += 1; return; }
                c.frames += 1;
                const code = c.files.add(r, r.data);
                if (code) c.drops[code] += 1; else c.kept += 1;
                c.excess = c.fit.add(r.ts, r.inHand);
                const period = c.got && c.got.frameRate > 0 ? 1e6 / c.got.frameRate : 0;
                if (period && c.prevTs !== null && r.ts - c.prevTs > 1.5 * period) c.lost += Math.round((r.ts - c.prevTs) / period) - 1;
                c.prevTs = r.ts;
                return;
            }
            case 'standin': {
                const c = cam(m.k);
                if (c && c.standin && fin(m.zeroUs)) c.standin.zeroUs = m.zeroUs; else s.bad += 1;
                return;
            }
            case 'hello':
                if (fin(m.origin)) s.origin = m.origin;
                if (fin(m.now) && !s.capClock) s.capClock = { now: m.now, wall: Date.now() };
                return;
            case 'ready':
                // (The slow start's ramp waits until the last camera opened, not from Record.)
                s.gw.rampFrom(Date.now());
                return;
            case 'load': {
                // (The capture window's encoders, four times a second: the give-way's early sign.)
                if (!fin(m.encMs) || m.encMs < 0 || !fin(m.periodMs) || m.periodMs <= 0 || !int(m.inFlight, 0, 1024)) { s.bad += 1; return; }
                const l = s.load;
                // (Two in one look: the one further behind as a pair, never one camera's wait against another's pace.)
                const worse = !l || m.encMs / m.periodMs > l.encMs / l.periodMs;
                s.load = { encMs: worse ? m.encMs : l.encMs, periodMs: worse ? m.periodMs : l.periodMs, inFlight: Math.max(l ? l.inFlight : 0, m.inFlight) };
                const st = s.loadStat, ratio = m.encMs / m.periodMs;
                st.n += 1; st.sum += ratio; st.peak = Math.max(st.peak, ratio); st.inFlightPeak = Math.max(st.inFlightPeak, m.inFlight);
                return;
            }
            case 'still': {
                // (A camera's still stretch begins (the gate saw no motion for its hold) or ends (the first motion).)
                const c = cam(m.k);
                if (!c || c.state !== 'on' || !fin(m.start) || !(m.what === 'start' || (m.what === 'end' && fin(m.end) && m.end >= m.start))) { s.bad += 1; return; }
                const open = c.still[c.still.length - 1];
                if (m.what === 'start') {
                    c.isStill = true;
                    if ((!open || open.end !== null) && c.still.length < STILL_MAX) c.still.push({ start: m.start, end: null });
                } else {
                    c.isStill = false;
                    if (open && open.end === null) open.end = m.end;
                }
                s.dirty = true;
                return;
            }
            case 'pace': {
                // (A camera slower than it promised, or back at its rate, and what was done about its exposure: vtuberCapturePace.js.)
                const c = cam(m.k);
                if (!c || c.state !== 'on' || !fin(m.rate) || m.rate < 0 || typeof m.slow !== 'boolean') { s.bad += 1; return; }
                c.pace = { rate: m.rate, slow: m.slow, exposure: typeof m.exposure === 'string' ? m.exposure.slice(0, 20) : (c.pace && c.pace.exposure) || null };
                if (m.slow || m.exposure) this.deps.log(`Capture: camera ${c.k} at ${m.rate} of ${c.got ? c.got.frameRate : '?'} fps${m.exposure ? `, exposure ${c.pace.exposure}` : ''}`);
                s.dirty = true;
                return;
            }
            case 'thumb': {
                // (The card's preview of what's recorded: a small JPEG, at most every THUMB_EVERY_MS a camera, straight on to the page.)
                const c = cam(m.k);
                const data = bytesOf(m.data);
                const now = Date.now();
                if (!c || c.state !== 'on' || !data || data.length < 4 || data.length > THUMB_MAX || data[0] !== 0xff || data[1] !== 0xd8) { s.bad += 1; return; }
                if (now - (c.thumbAt || 0) < THUMB_EVERY_MS) return;
                c.thumbAt = now;
                if (this.deps.onThumb) this.deps.onThumb(c.k, data);
                return;
            }
            case 'error':
                s.errors = (s.errors || 0) + 1;
                this.deps.log(`Capture window: ${typeof m.why === 'string' ? m.why.slice(0, 200) : 'error'}`);
                return;
            case 'opened': {
                const c = cam(m.k);
                if (!c || c.state !== 'opening') { s.bad += 1; return; }
                const mode = (x) => (x && typeof x === 'object' ? { width: +x.width || 0, height: +x.height || 0, frameRate: +x.frameRate || 0 } : null);
                Object.assign(c, {
                    state: 'on', label: typeof m.label === 'string' ? m.label.slice(0, 200) : '', asked: mode(m.asked), got: mode(m.got),
                    codec: typeof m.codec === 'string' ? m.codec.slice(0, 40) : null, hw: typeof m.hw === 'string' ? m.hw.slice(0, 40) : null,
                    standin: c.ask.standin && m.standin && typeof m.standin === 'object' ? { ...c.ask.standin, zeroUs: +m.standin.zeroUs, base: +m.standin.base } : null,
                });
                this.maybeOpened(s);
                return;
            }
            case 'failed': case 'ended': {
                const c = cam(m.k);
                if (!c) { s.bad += 1; return; }
                if (c.state === 'failed') return;
                c.why = typeof m.why === 'string' ? m.why.slice(0, 200) : m.type;
                c.state = m.type;
                this.deps.log(`Capture: camera ${c.k} ${m.type}: ${c.why}`);
                this.maybeOpened(s);
                if (s.cameras.every((x) => x.state === 'failed' || x.state === 'ended') && s.cameras.some((x) => x.state === 'ended')) this.stop('every camera ended');
                return;
            }
            case 'stopped':
                if (int(m.orphans, 0, 2 ** 31)) s.orphans = m.orphans;
                // (Stand-ins' own counts: a check's session only.)
                s.made = s.cameras.some((c) => c.ask.standin) && Array.isArray(m.standins) ? m.standins.slice(0, s.cameras.length).filter((x) => x && int(x.k, 0, 7) && int(x.made, 0, 2 ** 31)).map((x) => ({ k: x.k, made: x.made, drawMs: fin(x.drawMs) ? Math.round(x.drawMs) : null, floorMs: fin(x.floorMs) ? Math.round(x.floorMs * 1000) / 1000 : null })) : null;
                if (s.stopped) s.stopped();
                return;
            default:
                s.bad += 1;
        }
    }

    maybeOpened(s) {
        if (!s.cameras.every((c) => c.state !== 'opening')) return;
        // (Every camera answered: the slow start's ramp may begin, even should the window's 'ready' never come.)
        s.gw.rampFrom(Date.now());
        if (s.openedDone) s.openedDone(true);
    }

    /** Each second: what waits goes to disk; the session stops on a failed write or when the disk is nearly full. */
    async tick() {
        const s = this.s;
        if (!s || s.ending || s.ticking) return;
        s.ticking = true;
        try {
            // (Frames a second over the time since the last tick: a tick held up by a slow flush doesn't double it.)
            const now = Date.now(), sec = s.lastTick ? Math.max(0.001, (now - s.lastTick) / 1000) : this.deps.flushMs / 1000;
            s.lastTick = now;
            for (const c of s.cameras) {
                c.fps = Math.round((c.frames - c.lastFrames) / sec); c.lastFrames = c.frames;
                c.keptFps = Math.round((c.kept - c.lastKept) / sec); c.lastKept = c.kept;
            }
            try {
                for (const c of s.cameras) await c.files.flush();
                if (s.live) await s.live.flush();
            } catch (e) {
                s.ticking = false;
                this.stop(`write failed: ${e.code || e.message}`);
                return;
            }
            let free = null;
            try { free = await this.free(); } catch { /* unknown: go on */ }
            s.free = free;
            if (free !== null && !roomToGoOn(free, this.deps.floor)) { s.ticking = false; this.stop('disk nearly full'); return; }
            // (The cap stops it the same way: the recordings' bytes at Record and this session's own, counted as written.)
            if (fin(s.cap) && s.usedStart + this.sessionBytes(s) >= s.cap) { s.ticking = false; this.stop(`at your ${Math.round(s.cap / 1e9)} GB cap`); return; }
            if (s.dirty) { s.dirty = false; this.writeJson(s).catch((e) => this.deps.log(`Capture: session.json not written: ${e.code || e.message}`)); }
            this.tell();
        } finally {
            s.ticking = false;
        }
    }

    /** Stop the session: the window flushes its encoders, every file is closed, session.json says why. Returns the last status. */
    stop(why = 'stopped') {
        const s = this.s;
        if (!s) return Promise.resolve(this.last);
        // (Set before anything runs: closing the window below fires 'closed', which must find the session already ending.)
        if (!s.ending) { s.why = why; s.ending = (async () => { await null; return this.end(s, why); })(); }
        return s.ending;
    }

    /**
     * The give-way's look, four times a second (vtuberCaptureGiveWay.js): the window's encoder load since the last look and, twice a
     * second, OBS's counters (deps.obsStats: GetStats from an OBS on this computer, or null). A new level goes to the window at once.
     */
    async look(s) {
        if (this.s !== s || s.ending || s.looking) return;
        s.looking = true;
        try {
            const now = Date.now();
            let obs = null;
            if (this.deps.obsStats && now - (s.obsAt || 0) >= GIVE_WAY.obsEveryMs) {
                s.obsAt = now;
                obs = await Promise.resolve().then(() => this.deps.obsStats()).catch(() => null);
                if (this.s !== s || s.ending) return;
                if (obs && typeof obs === 'object') this.obsSeen(s, obs); else obs = null;
            }
            const own = s.load;
            s.load = null;
            // (A check's control run: OBS and the load still recorded, the level never moved.)
            if (this.giveWayOff) return;
            const r = s.gw.update(now, obs, own);
            if (!r.changed) return;
            s.level = r.level;
            if (s.port && s.portSent) { try { s.port.postMessage({ type: 'level', every: KEEP_EVERY[r.level] }); } catch { /* gone */ } }
            if (s.steps.length < STEPS_MAX) s.steps.push({ wall: now, level: r.level, why: r.why });
            s.dirty = true;
            this.deps.log(`Capture ${s.id}: level ${r.level} (${r.why})`);
        } finally {
            s.looking = false;
        }
    }

    /** OBS's counters, summed over the session (counters that went back: OBS or its output restarted, a new base). */
    obsSeen(s, o) {
        const c = { r: num(o.renderSkippedFrames), o: num(o.outputSkippedFrames), rt: num(o.renderTotalFrames), ot: num(o.outputTotalFrames) };
        const b = s.obs.last, t = s.obs;
        t.looks += 1;
        if (b) {
            if (c.r >= b.r && c.rt >= b.rt) { t.renderSkipped += c.r - b.r; t.renderFrames += c.rt - b.rt; }
            if (c.o >= b.o && c.ot >= b.ot) { t.outputSkipped += c.o - b.o; t.outputFrames += c.ot - b.ot; }
            t.skipped = t.renderSkipped + t.outputSkipped;
        }
        t.last = c;
        t.at = Date.now();
    }

    async end(s, why) {
        clearInterval(s.timer);
        clearInterval(s.gwTimer);
        // (start() waiting on its cameras answers now.)
        if (s.openedDone) s.openedDone('stopped');
        // (A window still there flushes its encoders first, so the last frames are in the files.)
        if (s.win && !s.win.isDestroyed() && !s.win.webContents.isCrashed() && s.port && s.portSent) {
            const said = new Promise((r) => { s.stopped = r; });
            try { s.port.postMessage({ type: 'stop' }); } catch { /* gone */ }
            await Promise.race([said, new Promise((r) => setTimeout(r, STOP_MS))]);
        }
        // (No camera from here: the rule's widening ends with the session.)
        if (s.win && !s.win.isDestroyed()) s.win.destroy();
        try { if (s.port) s.port.close(); } catch { /* closed */ }
        return this.finish(why);
    }

    /** The files closed and session.json's stop written. */
    async finish(why) {
        const s = this.s;
        if (!s) return this.last;
        s.ending = s.ending || Promise.resolve();
        clearInterval(s.timer);
        clearInterval(s.gwTimer);
        if (s.blocker != null && this.deps.powerSaveBlocker) { this.deps.powerSaveBlocker.stop(s.blocker); s.blocker = null; }
        for (const c of s.cameras) {
            if (!c.files) continue;
            await c.files.flush().catch(() => {});
            await c.files.close();
        }
        if (s.live) await s.live.close(why === 'quit' ? QUIT_CLOSE_MS : undefined).catch(() => {});
        // (A move still open when the session ended without the card's last mark: its end is unknown, and says why.)
        const open = s.marks[s.marks.length - 1];
        if (open && open.end === null) open.cut = why;
        for (const c of s.cameras) { const x = c.still[c.still.length - 1]; if (x && x.end === null) x.cut = why; }
        s.stop = { wall: new Date().toISOString(), why };
        this.keepRates(s);
        await this.writeJson(s).catch((e) => this.deps.log(`Capture: session.json not written: ${e.code || e.message}`));
        const out = this.status();
        out.running = false;
        out.why = why;
        this.last = out;
        this.s = null;
        this.deps.log(`Capture ${s.id} stopped: ${why}`);
        this.tell();
        // (The quick report, after: main/vtuberCaptureReport.js, in its own hidden window.)
        if (this.deps.onFinished && s.cameras.some((c) => c.kept > 0)) {
            try { this.deps.onFinished({ id: s.id, dir: s.dir, mode: s.mode }); } catch (e) { this.deps.log(`Capture: no report: ${e.message}`); }
        }
        return out;
    }

    /** The quick report of the session that ended last, into its status (the card shows it). */
    setReport(id, report) {
        if (!this.last || this.last.id !== id || this.s) return false;
        this.last.report = report;
        this.tell();
        return true;
    }

    /** Every session the app never stopped (recoverSession), closed: the ids. Run once at the app's start. */
    async recoverCrashed() {
        let names = [];
        try { names = await fs.promises.readdir(this.deps.root); } catch { return []; }
        const out = [];
        for (const id of names.sort()) {
            if (!ID_RE.test(id) || (this.s && this.s.id === id)) continue;
            try {
                if (await recoverSession(sessionDir(this.deps.root, id))) { out.push(id); this.deps.log(`Capture ${id}: closed after a crash`); }
            } catch (e) {
                this.deps.log(`Capture ${id}: not closed after a crash: ${e.code || e.message}`);
            }
        }
        return out;
    }

    /** The status to whoever shows it (the card), each second and at the end. */
    tell() {
        if (!this.deps.onStatus) return;
        try { this.deps.onStatus(this.status()); } catch (e) { this.deps.log(`Capture: status not shown: ${e.message}`); }
    }

    /** A reading the VTuber page's tracker handed main (vtuber.js's kept frame), into the session's live record. */
    live(entry, names) {
        const s = this.s;
        if (!s || s.ending || !s.live) return false;
        return s.live.add(entry, names);
    }

    /** The tracker's start, stop or settings, into the live record. */
    liveEvent(kind, data, at) {
        const s = this.s;
        if (!s || s.ending || !s.live) return false;
        return s.live.event(kind, data, at);
    }

    /**
     * The prompter's mark: `move` (a number on the list, 1 to the list's length) starts at `at` (page ms, the page's timeOrigin + now),
     * ending the one before; `move` null ends the one open (a pause, the list done, a Stop). Answers { ok, marks, open } or { ok: false, why }.
     */
    mark(move, at, by = 'key') {
        const s = this.s;
        if (!s || s.ending) return { ok: false, why: 'not recording' };
        const moves = this.deps.moves || [];
        if (move !== null && !int(move, 1, moves.length)) return { ok: false, why: 'not a move' };
        if (!pageTime(at, Date.now())) return { ok: false, why: 'not a time' };
        // (Never before the page's own start: a page time is its timeOrigin + now.)
        if (fin(s.pageOrigin) && at < s.pageOrigin) return { ok: false, why: 'not a time' };
        const how = ['key', 'timer', 'button', 'back', 'pause', 'stop', 'done'].includes(by) ? by : 'key';
        const last = s.marks[s.marks.length - 1];
        if (move === null && !(last && last.end === null)) return { ok: true, marks: s.marks.length, open: null };
        if (last && at < (last.end === null ? last.start : last.end)) return { ok: false, why: 'before the last mark' };
        if (last && last.end === null) { last.end = at; last.endBy = how; }
        if (move !== null) {
            if (s.marks.length >= MARKS_MAX) return { ok: false, why: 'too many marks' };
            s.marks.push({ move, start: at, end: null, by: how });
        }
        // (Written by the next tick, and at the end: a page sending marks fast never makes a write each.)
        s.dirty = true;
        const now = s.marks[s.marks.length - 1];
        return { ok: true, marks: s.marks.length, open: now && now.end === null ? now.move : null };
    }

    /**
     * The disk where sessions go, for the card: { free, floor, cap, used, and per mode { hour (bytes an hour for these cameras: measured or
     * the estimate), measured, left, by ('cap' or 'disk'), hours, canStart } }, and the moves mode's hour, hours and canStart at the top.
     * `ask`: { names: [the ticked cameras' names] }, or a count of cameras (names unknown: the estimate).
     */
    async room(ask = 1) {
        const names = ask && typeof ask === 'object' && Array.isArray(ask.names) ? ask.names.slice(0, MAX_CAMERAS) : null;
        const n = names ? Math.max(1, names.length) : Math.max(1, Math.min(MAX_CAMERAS, Number.isInteger(ask) ? ask : 1));
        const cams = Array.from({ length: n }, (_, i) => ({ name: names && okName(names[i]) ? names[i] : null, fps: 30 }));
        let free = null;
        try { await fs.promises.mkdir(this.deps.root, { recursive: true, mode: 0o700 }); free = await this.free(); } catch { /* unknown */ }
        const floor = this.deps.floor, cap = this.capBytes(), used = await this.used(), rates = this.saved().rates;
        const out = { free, floor, cap, used };
        for (const mode of MODES) {
            const h = hourFor(cams, mode, rates);
            const r = roomOf({ free, floor, cap, used, hour: h.bytes });
            out[mode] = { hour: h.bytes, measured: h.measured, left: r.left, by: r.by, hours: r.hours, canStart: free !== null && r.canStart };
        }
        return { ...out, hour: out.moves.hour, hours: out.moves.hours, canStart: out.moves.canStart };
    }

    /** session.json, one write after another (two at once would share its temporary file). */
    writeJson(s) {
        const next = (s.json || Promise.resolve()).catch(() => {}).then(() => writeSessionJson(s.dir, this.session(s)));
        s.json = next;
        return next;
    }

    /** session.json's content. */
    session(s) {
        const { app } = this.deps;
        return {
            kind: SESSION_KIND, v: SESSION_V, id: s.id,
            app: app || null,
            clock: {
                session: 'ms, performance.timeOrigin + performance.now() in the capture window (the app\'s one clock)', origin: s.origin,
                page: {
                    offsetMs: pageOffset(s),
                    note: 'session ms = page ms + offsetMs; page ms: the VTuber page\'s timeOrigin + now (the live record\'s pageOrigin + page, and the marks). Measured at Record, within a few ms; null: not measured',
                },
            },
            mode: s.mode, bitrate: s.bitrate, keyEveryUs: KEY_EVERY_US,
            cameras: s.cameras.map((c) => ({
                k: c.k, label: c.label, asked: c.asked, got: c.got, codec: c.codec, hardware: c.hw, state: c.state, why: c.why,
                video: `cam-${c.k}.h264`, index: `cam-${c.k}.idx`, ...(c.standin ? { standin: c.standin } : {}),
                frames: c.frames, kept: c.kept, dropped: LOST_CODES.reduce((a, x) => a + dropOf(c, x), 0),
                leftOut: { gaveWay: dropOf(c, DROP.gaveWay), still: dropOf(c, DROP.still) }, lost: c.lost, pace: c.pace || null, bytes: c.files ? c.files.bytes : 0,
                fit: { offsetMs: c.fit.offsetMs, frames: c.fit.count },
                still: (c.still || []).map((x) => ({ start: x.start, end: x.end, ...(x.cut ? { cut: x.cut } : {}) })),
            })),
            stillClock: 'session ms; a camera\'s still stretch runs from its last motion to its next (end null: the session ended first). Stream mode keeps one frame a second of it (index dropped 6)',
            giveWay: {
                note: 'the recording gave way to the stream: wall ms since 1970, the level (0 every frame, 1 every 2nd, 2 every 4th, 3 none; index dropped 5)',
                steps: s.steps || [], obs: s.obs ? { ...s.obs, last: undefined } : null, load: this.loadOf(s),
            },
            encoders: s.encoders,
            ...(s.made ? { standinsMade: s.made } : {}),
            orphans: s.orphans || 0, errors: s.errors || 0, bad: s.bad,
            front: s.front,
            live: {
                file: LIVE_FILE, kind: LIVE_KIND, pageOrigin: s.pageOrigin, frames: s.live ? s.live.frames : 0, lost: s.live ? s.live.lost : 0,
                ...(s.live && s.live.slow ? { slow: s.live.slow } : {}),
                ...(s.live && s.live.failed ? { failed: String(s.live.failed.code || s.live.failed.message) } : {}),
            },
            moves: { id: this.deps.movesId || null, list: (this.deps.moves || []).map((m) => ({ n: m.n, text: m.text })) },
            start: s.start, stop: s.stop,
            marks: s.marks.map((m) => ({ move: m.move, start: m.start, end: m.end, by: m.by, ...(m.endBy ? { endBy: m.endBy } : {}), ...(m.cut ? { cut: m.cut } : {}) })),
            marksClock: 'page ms (the VTuber page\'s timeOrigin + now; + clock.page.offsetMs for session ms); end null: the session ended first (cut says why)',
            index: { columns: INDEX_COLUMNS, times: 'ts_us the camera\'s own; in_hand_ms, capture_ms (- when none) session ms; wall_ms since 1970' },
        };
    }

    /** The window's encoder load over the session: its frames' longest wait against their frame time, on average and at worst. */
    loadOf(s) {
        const st = s.loadStat;
        if (!st) return null;
        return { reports: st.n, meanFrames: st.n ? Math.round((st.sum / st.n) * 100) / 100 : null, peakFrames: Math.round(st.peak * 100) / 100, inFlightPeak: st.inFlightPeak };
    }

    /** Now: running or not, each camera's frames, drops, frames a second, fit and bytes, and the disk. */
    status() {
        const s = this.s;
        if (!s) return this.last ? { ...this.last, running: false } : { running: false };
        return {
            running: !s.ending, why: s.ending ? s.why : undefined, id: s.id, dir: s.dir,
            seconds: s.start ? Math.round((Date.now() - Date.parse(s.start.wall)) / 100) / 10 : 0,
            cameras: s.cameras.map((c) => ({
                k: c.k, state: c.state, why: c.why, label: c.label, got: c.got, codec: c.codec, hardware: c.hw, frames: c.frames, kept: c.kept, fps: c.fps,
                dropped: { queue: dropOf(c, DROP.queue), encoder: dropOf(c, DROP.encoder), main: dropOf(c, DROP.main), stop: dropOf(c, DROP.stop) }, lost: c.lost,
                leftOut: { gaveWay: dropOf(c, DROP.gaveWay), still: dropOf(c, DROP.still) }, keptFps: c.keptFps, still: !!c.isStill, pace: c.pace || null,
                bytes: c.files ? c.files.bytes : 0, pending: c.files ? c.files.pending : 0, rowsLost: c.files ? c.files.rowsLost : 0, fitMs: c.fit.offsetMs, waitMs: Math.round(c.excess * 1000) / 1000,
            })),
            disk: this.diskNow(s), bad: s.bad, errors: s.errors || 0, orphans: s.orphans || 0,
            mode: s.mode, level: s.level || 0, giveWay: (() => {
                const steps = s.steps || [];
                return { level: s.level || 0, steps: steps.length, last: steps[steps.length - 1] || null, obs: s.obs ? { ...s.obs, last: undefined } : null, load: this.loadOf(s), off: !!this.giveWayOff };
            })(),
            encoders: s.encoders,
            front: s.front, marks: s.marks.length, open: (() => { const m = s.marks[s.marks.length - 1]; return m && m.end === null ? m.move : null; })(),
            live: s.live ? { frames: s.live.frames, lost: s.live.lost, bytes: s.live.bytes, failed: s.live.failed ? String(s.live.failed.code || s.live.failed.message) : null } : null,
        };
    }
}

module.exports = {
    CAPTURE_DIR, SESSION_KIND, SESSION_V, MAX_CAMERAS, BITRATE, MODE_BITRATE, CAP, MEASURE_AFTER_MS, PICKS_MAX, RATES_MAX, FLOOR_BYTES, PENDING_MAX, INDEX_COLUMNS, DROP, LOST_CODES, THUMB_MAX, MARKS_MAX, MODES,
    VtuberCapture, sessionId, sessionDir, cleanStart, cleanCardStart, fromPage, cleanRow, indexRow, parseIndex, makeFit, hourBytes, freeBytes, roomToStart, roomToGoOn,
    openCameraFiles, writeSessionJson, recoverSession, countCodes, hourFor, roomOf, usedBytes, cleanPrefs, prefsOut, okName,
};
