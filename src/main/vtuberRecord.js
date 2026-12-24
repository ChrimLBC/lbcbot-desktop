'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

/**
 * The VTuber page's record of what it sends (HANDOFF-vtuber VT-25c, vt25b-design.md §7, "record what is sent"): the last two minutes of
 * frames, each as it went to OBS (or what became of it), with the MediaPipe reading it was made from and the tracker's state, kept in memory
 * while the page tracks and written only when asked ("Save the last 2 minutes", or its shortcut) as one gzipped JSON in the app's own data
 * folder. A live fault can then be replayed exactly as it was sent (the workspace's vtuber/vt25c-tools/record.mjs reads it back).
 *
 * <p>Numbers only: no picture, no camera's name, no account. It never leaves the computer: nothing here sends it anywhere, and the page
 * that asks for a save never names the path (main picks it). Stop lets it all go.
 *
 * <p>Each frame the page reads hands its reading over with the frame (renderer/vtuber.js's readingOf), typed arrays of fixed lengths,
 * checked here (cleanReading): anything else is dropped, so the ring's memory has a ceiling (RECORD_MAX frames of at most READING_MAX_BYTES).
 */

/** How far back a save reaches (seconds), and the most frames kept whatever their times (a camera at 60 a second the whole span). */
const RECORD_SECONDS = 120, RECORD_MAX = RECORD_SECONDS * 60;
/** The folder under the app's data folder the records go to. */
const RECORD_DIR = 'vtuber-records';
const RECORD_KIND = 'lbcbot-vtuber-record', RECORD_V = 1;
/** Frames written between yields to the event loop: a save mustn't hold up the frames going to OBS (main sends them). */
const WRITE_CHUNK = 60;

const POSE_POINTS = 33, HAND_POINTS = 21;
/** Pose: 33 × (x, y, z, visibility, presence) in the picture, then 33 × (x, y, z) in metres (MediaPipe's world points). */
const POSE_LEN = POSE_POINTS * 5 + POSE_POINTS * 3;
/** A hand: 21 × (x, y, z) in the picture, 21 × (x, y, z) world, then its handedness (0 Left, 1 Right, as Hand Landmarker reads the picture) and score. */
const HAND_LEN = HAND_POINTS * 6 + 2;
/** The face: its blendshapes (the names sent with the reading, in that order), its matrix (16, column-major), the lips' gap and its box (x0, x1, y0, y1). */
const FACE_TAIL = 16 + 1 + 4, FACE_MAX_SHAPES = 64;
/** The per-frame timing: [the page's clock when the camera's frame was in hand (ms), the camera's own time of it (ms), the wall clock once it was read (ms since 1970), the tracker's read (ms), the picture's width, height]. */
const TIME_KEYS = Object.freeze(['page', 'camera', 'wall', 'readMs', 'w', 'h']);
/** The tracker's state, one byte each. hand*: which of the reading's hands is that arm's (-1 none); gpu: the models on the GPU (else the CPU). */
const STATE_KEYS = Object.freeze(['face', 'covered', 'seenL', 'seenR', 'handL', 'handR', 'arms', 'hands', 'gpu', 'smile', 'err', 'made']);
/**
 * Each arm's rest (the person's own sides, l then r): the angle of its upper arm and forearm (degrees) from the calibrated rest, read from
 * this frame's points before the tracker's filter and its seen and rest gates, and the weight that makes before the gate floors it
 * (trackFrame's ARM_SEEN); NaN where Pose places no such arm. The weight sent after them is the frame's own `al`/`ar`.
 */
const GATE_KEYS = Object.freeze(['uDeg', 'fDeg', 'a']);
const READING_MAX_BYTES = 8 * TIME_KEYS.length + STATE_KEYS.length + 4 * GATE_KEYS.length * 2 + 4 * (FACE_MAX_SHAPES + FACE_TAIL) + 4 * POSE_LEN + 4 * HAND_LEN * 2;

// (Its own buffer, whole: a short view of a big buffer would keep the whole buffer in the ring.)
const isA = (v, Type) => (v instanceof Type || (ArrayBuffer.isView(v) && v.constructor && v.constructor.name === Type.name))
    && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength;

/**
 * A page's reading checked: { n, t, st, g, fr, p, h } with each typed array of its type and length, or null (then nothing is kept). `names`
 * (the face's blendshape names, sent with the first face of a run) is checked apart (cleanNames).
 */
function cleanReading(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
    if (!Number.isInteger(r.n) || r.n < 0 || r.n > 1e9) return null;
    if (!isA(r.t, Float64Array) || r.t.length !== TIME_KEYS.length) return null;
    if (!isA(r.st, Int8Array) || r.st.length !== STATE_KEYS.length) return null;
    if (!isA(r.g, Float32Array) || r.g.length !== GATE_KEYS.length * 2) return null;
    const opt = (v, ok) => (v == null ? null : isA(v, Float32Array) && ok(v.length) ? v : undefined);
    const fr = opt(r.fr, (n) => n > FACE_TAIL && n <= FACE_TAIL + FACE_MAX_SHAPES);
    const p = opt(r.p, (n) => n === POSE_LEN);
    const h = opt(r.h, (n) => n === HAND_LEN || n === HAND_LEN * 2);
    if (fr === undefined || p === undefined || h === undefined) return null;
    return { n: r.n, t: r.t, st: r.st, g: r.g, fr, p, h };
}

/** The face's blendshape names, checked (at most FACE_MAX_SHAPES words of letters, digits and _), or null. */
function cleanNames(list) {
    if (!Array.isArray(list) || !list.length || list.length > FACE_MAX_SHAPES) return null;
    return list.every((s) => typeof s === 'string' && /^[A-Za-z0-9_]{1,48}$/.test(s)) ? list.slice() : null;
}

/**
 * The ring: the frames of the last `seconds` (by each entry's `at`, ms), at most `max`, oldest first. Events (a Start, a setting changed)
 * are kept beside them: those within the frames' span, and the last one before it (what was in force at its start).
 */
function makeRecordRing({ seconds = RECORD_SECONDS, max = RECORD_MAX } = {}) {
    let list = new Array(max), start = 0, count = 0, names = null, events = [];
    const at = (i) => list[(start + i) % max];
    const dropOldest = () => { list[start] = undefined; start = (start + 1) % max; count -= 1; };
    return {
        push(entry) {
            if (count === max) dropOldest();
            list[(start + count) % max] = entry;
            count += 1;
            while (count > 1 && entry.at - at(0).at > seconds * 1000) dropOldest();
            // (Events before the oldest frame: only the last is kept.)
            const from = at(0).at;
            let k = 0;
            while (k + 1 < events.length && events[k + 1].at <= from) k += 1;
            if (k) events = events.slice(k);
        },
        event(kind, data, when) { events.push({ at: when, kind, ...data }); if (events.length > 500) events = events.slice(-500); },
        get size() { return count; },
        get names() { return names; },
        set names(v) { names = v; },
        /** The frames now, oldest first (a copy of the list: the ring goes on filling while a save writes it). */
        entries() { const out = new Array(count); for (let i = 0; i < count; i += 1) out[i] = at(i); return out; },
        events() { return events.slice(); },
        clear() { list = new Array(max); start = 0; count = 0; names = null; events = []; },
    };
}

/* ---- Writing it ------------------------------------------------------------------------------------------------------------------- */

/** A float32 as the shortest decimal that reads back as the same float32 (9 digits always do); NaN and ±Infinity as null. */
const f32 = (x) => (Number.isFinite(x) ? +x.toPrecision(9) : null);
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const slice32 = (a, from, to) => { const o = new Array(to - from); for (let i = from; i < to; i += 1) o[i - from] = f32(a[i]); return o; };
const points = (a, from, n, each) => { const o = new Array(n); for (let i = 0; i < n; i += 1) o[i] = slice32(a, from + i * each, from + (i + 1) * each); return o; };

/** One frame as written: its times, what became of it, the frame (as sent, or as the tracker made it when not sent), the tracker's state and the reading. */
function frameOut(e, nNames) {
    const t = e.t, st = e.st, g = e.g;
    const state = {};
    STATE_KEYS.forEach((k, i) => { state[k] = st[i]; });
    const o = {
        n: e.n, at: r3(e.at), page: r3(t[0]), camera: r3(t[1]), wall: Math.round(t[2]), readMs: r3(t[3]), w: t[4], h: t[5],
        result: e.result, ...(e.rtt != null ? { rttMs: r3(e.rtt) } : {}), frame: e.frame || null, state,
        gate: { l: slice32(g, 0, 3), r: slice32(g, 3, 6) },
        face: null, pose: null, hands: null,
    };
    if (e.fr) {
        const k = e.fr.length - FACE_TAIL;
        if (nNames === k) o.face = { s: slice32(e.fr, 0, k), m: slice32(e.fr, k, k + 16), lip: f32(e.fr[k + 16]), box: slice32(e.fr, k + 17, k + 21) };
    }
    if (e.p) o.pose = { img: points(e.p, 0, POSE_POINTS, 5), world: points(e.p, POSE_POINTS * 5, POSE_POINTS, 3) };
    if (e.h) {
        o.hands = [];
        for (let j = 0; j + HAND_LEN <= e.h.length; j += HAND_LEN) {
            o.hands.push({ img: points(e.h, j, HAND_POINTS, 3), world: points(e.h, j + HAND_POINTS * 3, HAND_POINTS, 3),
                label: e.h[j + HAND_LEN - 2] >= 0.5 ? 'Right' : 'Left', score: f32(e.h[j + HAND_LEN - 1]) });
        }
    }
    return o;
}

const pad = (n, k = 2) => String(n).padStart(k, '0');
/** vtuber-YYYYMMDD-HHMMSS.json.gz, in the computer's own time. */
const recordName = (d) => `vtuber-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json.gz`;

/**
 * Write a record: `dir` (main's, never the page's), `header` (what the file says about itself), `entries` (the ring's), `names` (the face's
 * blendshape names), `events`. A new file each time (an existing one is never written over). Returns { file, bytes, frames, seconds }.
 * (`sink`: the file's stream from its handle; a test's can fail.)
 */
async function writeRecord({
    dir, header, entries, names = null, events = [], now = new Date(), yieldNow = () => new Promise((r) => setImmediate(r)), sink = (handle) => handle.createWriteStream(),
}) {
    await fs.promises.mkdir(dir, { recursive: true });
    const base = recordName(now);
    let file = path.join(dir, base), handle = null;
    for (let k = 2; !handle; k += 1) {
        try {
            handle = await fs.promises.open(file, 'wx', 0o600);
        } catch (e) {
            if (!e || e.code !== 'EEXIST' || k > 99) throw e;
            file = path.join(dir, base.replace(/\.json\.gz$/, `-${k}.json.gz`));
        }
    }
    const seconds = entries.length > 1 ? r3((entries[entries.length - 1].at - entries[0].at) / 1000) : 0;
    const results = {};
    for (const e of entries) results[e.result] = (results[e.result] || 0) + 1;
    const head = {
        kind: RECORD_KIND, v: RECORD_V, ...header,
        span: { frames: entries.length, seconds, first: entries.length ? entries[0].n : null, last: entries.length ? entries[entries.length - 1].n : null },
        results, names, events,
        fields: {
            frame: 'n (the preview\'s counter), at (main\'s clock, ms), page / camera / wall (ms) / readMs / w / h (TIME_KEYS), result, rttMs (OBS\'s answer), frame (as sent; as made when not sent)',
            state: STATE_KEYS, gate: `{ l, r }: ${GATE_KEYS.join(', ')} (the person's own sides)`,
            face: 's (names order), m (16, column-major), lip, box [x0, x1, y0, y1]',
            pose: 'img [x, y, z, visibility, presence] x33, world [x, y, z] x33 (MediaPipe\'s, the camera\'s unmirrored picture)',
            hands: 'img [x, y, z] x21, world [x, y, z] x21, label (the picture\'s), score',
        },
    };
    const nNames = names ? names.length : -1;
    // (One pipeline from the text to the file: a failed write (a full disk) ends it with the error, the part written removed.)
    async function* text() {
        yield `${JSON.stringify(head).slice(0, -1)},"frames":[`;
        for (let i = 0; i < entries.length; i += WRITE_CHUNK) {
            const part = [];
            for (let j = i; j < Math.min(entries.length, i + WRITE_CHUNK); j += 1) part.push(JSON.stringify(frameOut(entries[j], nNames)));
            yield (i ? ',' : '') + part.join(',');
            await yieldNow();
        }
        yield ']}';
    }
    try {
        await pipeline(Readable.from(text()), zlib.createGzip({ level: 6 }), sink(handle));
    } catch (e) {
        await handle.close().catch(() => {});
        await fs.promises.rm(file, { force: true }).catch(() => {});
        throw e;
    }
    const { size } = await fs.promises.stat(file);
    return { file, bytes: size, frames: entries.length, seconds };
}

module.exports = {
    RECORD_SECONDS, RECORD_MAX, RECORD_DIR, RECORD_KIND, RECORD_V, POSE_LEN, HAND_LEN, FACE_TAIL, FACE_MAX_SHAPES, TIME_KEYS, STATE_KEYS, GATE_KEYS,
    READING_MAX_BYTES, cleanReading, cleanNames, makeRecordRing, writeRecord, recordName, frameOut,
};
