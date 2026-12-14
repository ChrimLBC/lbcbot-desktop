'use strict';

/**
 * The offline reader's plain parts (HANDOFF-vtuber-capture CAP-3, capture-plan.md §2.0), in Node so the tests reach them: the reader's id,
 * each index row's session time, the output folder, the readings' file format, and the joint comparison the bitrate check uses.
 * tools/capture-read.js (hidden Electron) does the decoding and the tracking.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** The reader's own version: a change to what it writes or how it reads is a new number, so a new id and a new folder. */
const READER_V = 1;
const READ_KIND = 'lbcbot-capture-read';
const MODEL_FILES = Object.freeze({ face: 'face_landmarker.task', pose: 'pose_landmarker_lite.task', hands: 'hand_landmarker.task' });

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * The reader's id: the tracker build (the frontend commit its sources came from, MediaPipe's version, the models' bytes) and its settings
 * (the delegate, the filter, what it reads). Two runs with the same id read the same way; a later reader gets a new folder.
 */
function readerId({ source, mediapipe, modelsSha, delegate = 'GPU', filter = true, reads = 'face+pose+hands' }) {
    const what = sha256(`${READER_V}|${source}|${mediapipe}|${modelsSha}|${delegate}|${filter}|${reads}`).slice(0, 8);
    return `r${READER_V}-fe${String(source).slice(0, 8)}-mp${mediapipe}-${String(delegate).toLowerCase()}${filter ? '' : '-raw'}-${what}`;
}

/** The three models' bytes hashed together (a model swapped is a new reader). */
function modelsShaOf(dir) {
    return sha256(Object.values(MODEL_FILES).map((f) => sha256(fs.readFileSync(path.join(dir, f)))).join('|'));
}

/**
 * Each index row's session time (ms): the camera's own time (ts, µs) plus the least (inHand - ts) over its run, the frame that waited least
 * (main's makeFit, over the whole session, so it uses the future). A camera time that goes back (the camera reopened) starts a new run.
 * Returns an array beside `rows`: { session, wait } (wait: how long that frame waited past the fit, ms), or null for a row with no time.
 */
function sessionTimes(rows) {
    const out = new Array(rows.length).fill(null);
    let from = 0;
    const close = (to) => {
        let off = Infinity;
        for (let i = from; i < to; i += 1) { const r = rows[i]; if (Number.isFinite(r.inHand) && Number.isFinite(r.ts)) off = Math.min(off, r.inHand - r.ts / 1000); }
        if (Number.isFinite(off)) {
            for (let i = from; i < to; i += 1) {
                const r = rows[i];
                if (Number.isFinite(r.inHand) && Number.isFinite(r.ts)) { const s = r.ts / 1000 + off; out[i] = { session: s, wait: r.inHand - s }; }
            }
        }
        from = to;
    };
    for (let i = 1; i < rows.length; i += 1) if (rows[i].ts < rows[i - 1].ts) close(i);
    close(rows.length);
    return out;
}

/**
 * The reader's folder in a session: `<session>/read/<id>/`, made here (0700) and never one that's there already, so a reader never writes
 * over another's readings. Returns its path.
 */
function makeReadDir(sessionDir, id) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) throw new Error('not a reader id');
    const root = path.join(sessionDir, 'read');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { mode: 0o700 }); // (EEXIST: read already by this reader)
    return dir;
}

/** The readings file's first line: what the file is, how it was read, and what each frame's fields mean. */
function readHeader({ id, reader, session, camera }) {
    return {
        kind: READ_KIND, v: READER_V, reader: { id, ...reader }, session, camera,
        clock: 'page = at = the frame\'s session ms (its index row\'s camera time + the camera\'s least wait, as main\'s fit; the camera\'s own'
            + ' constant delay is still in it, which sync measures); camera = the row\'s ts / 1000; wall = the row\'s wall; inHand = the row\'s'
            + ' in-hand (session ms); row = the row\'s n',
        fields: 'each frame as vtuberRecord.js frameOut writes it (the live record\'s and the v1 record\'s format), plus row, inHand; result'
            + ' "read"; face names in "names" events before the frames they apply to',
    };
}

/** How far before a part's first row its reading starts (s), so the tracker has settled there (MediaPipe's video mode tracks frame to frame). */
const WARM_S = 2;

/**
 * A camera's rows in `n` parts of about equal frames, each starting at a keyframe: [{ from, to, warm }] (row indices; `warm`: the keyframe
 * at least warmS before `from` where its reading starts, or `from` for the first part).
 */
function splitRows(rows, n, warmS = WARM_S) {
    const keys = [];
    rows.forEach((r, i) => { if (r.key && !r.dropped && r.size > 0) keys.push(i); });
    const cuts = [0];
    for (let j = 1; j < n; j += 1) {
        const want = Math.round((rows.length * j) / n);
        const k = keys.find((i) => i >= want);
        if (k != null && k > cuts[cuts.length - 1]) cuts.push(k);
    }
    return cuts.map((from, j) => {
        const to = j + 1 < cuts.length ? cuts[j + 1] : rows.length;
        let warm = from;
        if (j > 0) {
            const tsFrom = rows[from].ts;
            const before = keys.filter((i) => i < from && tsFrom - rows[i].ts >= warmS * 1e6);
            warm = before.length ? before[before.length - 1] : 0;
        }
        return { from, to, warm };
    });
}

/**
 * The bitrate check's --at: a camera's rows (written frames, in order) from the last keyframe at or before `atS` seconds of session time
 * after its first one (the index's in-hand ms), so a window can start anywhere in a long session and still decode from its first frame.
 * null: no keyframe at or before that time, a time past the camera's last frame, or `atS` isn't a number 0 or more.
 */
function rowsFrom(rows, atS) {
    if (!rows.length || !(atS >= 0)) return null;
    const t = rows[0].inHand + atS * 1000;
    if (t > rows[rows.length - 1].inHand) return null;
    let at = -1;
    for (let i = 0; i < rows.length && rows[i].inHand <= t; i += 1) if (rows[i].key) at = i;
    return at < 0 ? null : rows.slice(at);
}

/* ---- Joints compared (the bitrate check, risk 5) ------------------------------------------------------------------------------------ */

/** The pose points compared: the head, the arms and the hips (25-32, the legs, are off the picture at a desk). */
const POSE_COMPARED = 25;
const VIS_MIN = 0.5;

/**
 * A reading's joints in pixels for the comparison: pose (x, y, visibility) ×33 and each hand's 21 (x, y) by the label Hand Landmarker gave
 * (Left, Right), from a reading as readingOf builds it (p: pose, h: hands).
 */
function jointsOf(rec, w, h) {
    const out = { pose: null, hands: {} };
    if (rec.p) {
        const p = new Float32Array(33 * 3);
        for (let i = 0; i < 33; i += 1) { p[i * 3] = rec.p[i * 5] * w; p[i * 3 + 1] = rec.p[i * 5 + 1] * h; p[i * 3 + 2] = rec.p[i * 5 + 3]; }
        out.pose = p;
    }
    if (rec.h) {
        const L = 21 * 6 + 2;
        for (let j = 0; j + L <= rec.h.length; j += L) {
            const label = rec.h[j + L - 2] >= 0.5 ? 'Right' : 'Left';
            if (out.hands[label]) continue; // (two of one label: the first)
            const a = new Float32Array(42);
            for (let i = 0; i < 21; i += 1) { a[i * 2] = rec.h[j + i * 3] * w; a[i * 2 + 1] = rec.h[j + i * 3 + 1] * h; }
            out.hands[label] = a;
        }
    }
    return out;
}

/** The same from MediaPipe's own results (PoseLandmarker.detect, HandLandmarker.detect), each hand by its handedness label. */
function jointsOfResults(P, H, w, h) {
    const out = { pose: null, hands: {} };
    const lm = P && P.landmarks && P.landmarks[0];
    if (lm) {
        const p = new Float32Array(33 * 3);
        lm.forEach((q, i) => { p[i * 3] = q.x * w; p[i * 3 + 1] = q.y * h; p[i * 3 + 2] = q.visibility == null ? 1 : q.visibility; });
        out.pose = p;
    }
    ((H && H.landmarks) || []).forEach((hl, j) => {
        const c = H.handedness && H.handedness[j] && H.handedness[j][0];
        const label = c && c.categoryName === 'Right' ? 'Right' : 'Left';
        if (out.hands[label]) return;
        const a = new Float32Array(42);
        hl.forEach((q, i) => { a[i * 2] = q.x * w; a[i * 2 + 1] = q.y * h; });
        out.hands[label] = a;
    });
    return out;
}

/** The distances (px) between two frames' joints: each pose point both see (visibility ≥ VIS_MIN in both), each hand point both have. */
function jointDistances(a, b, into = []) {
    if (a.pose && b.pose) {
        for (let i = 0; i < POSE_COMPARED; i += 1) {
            if (!(a.pose[i * 3 + 2] >= VIS_MIN && b.pose[i * 3 + 2] >= VIS_MIN)) continue;
            into.push(Math.hypot(a.pose[i * 3] - b.pose[i * 3], a.pose[i * 3 + 1] - b.pose[i * 3 + 1]));
        }
    }
    for (const label of ['Left', 'Right']) {
        const x = a.hands[label], y = b.hands[label];
        if (!x || !y) continue;
        for (let i = 0; i < 21; i += 1) into.push(Math.hypot(x[i * 2] - y[i * 2], x[i * 2 + 1] - y[i * 2 + 1]));
    }
    return into;
}

/** The q-th quantile of a list (nearest rank), or null when empty. */
function quantile(list, q) {
    if (!list.length) return null;
    const s = Float64Array.from(list).sort();
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
}

/** The bitrate check's pick: the lowest bitrate whose p50 ≤ 0.3 px and p99 ≤ 2 px on every source, or null when none passes. */
const BITRATE_LINE = Object.freeze({ p50: 0.3, p99: 2 });
function pickBitrate(results, line = BITRATE_LINE) {
    const byRate = new Map();
    for (const r of results) {
        const ok = r.p50 != null && r.p99 != null && r.p50 <= line.p50 && r.p99 <= line.p99;
        byRate.set(r.bitrate, (byRate.has(r.bitrate) ? byRate.get(r.bitrate) : true) && ok);
    }
    const passing = [...byRate].filter(([, ok]) => ok).map(([b]) => b).sort((x, y) => x - y);
    return passing.length ? passing[0] : null;
}

module.exports = {
    READER_V, READ_KIND, MODEL_FILES, POSE_COMPARED, VIS_MIN, BITRATE_LINE, WARM_S,
    readerId, splitRows, rowsFrom, modelsShaOf, sessionTimes, makeReadDir, readHeader, jointsOf, jointsOfResults, jointDistances, quantile, pickBitrate,
};
