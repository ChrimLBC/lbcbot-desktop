'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { frameOut, STATE_KEYS, GATE_KEYS } = require('./vtuberRecord');

/**
 * A capture session's live record (HANDOFF-vtuber-capture CAP-2, capture-plan.md §2.1): every reading the VTuber page's tracker hands main
 * while the session runs, for its whole length (not the 120 s ring), as `live.jsonl.gz` in the session's folder (0600, opened `wx`).
 *
 * <p>One JSON object a line, gzipped and sync-flushed each second, so a crash or a full disk leaves every line up to the last flush readable
 * (readLive). The first line is the header (kind `lbcbot-capture-live` v1): the page's `timeOrigin`, so a frame's `page` (ms) plus it is the
 * session clock, the same clock as the capture window's index. Then each frame as vtuberRecord's frameOut writes it, and between them events
 * (`ev`: 'names' when the face's blendshape names change, 'start' and 'stop' of the tracker, 'settings').
 *
 * <p>Never blocks: past PENDING_MAX bytes not yet written, a frame is counted (`lost`) and not kept.
 */

const LIVE_FILE = 'live.jsonl.gz';
const LIVE_KIND = 'lbcbot-capture-live', LIVE_V = 1;
const PENDING_MAX = 16 * 1024 * 1024;

async function openLiveRecord(dir, header, { fsp = fs.promises, level = 4, pendingMax = PENDING_MAX } = {}) {
    const file = path.join(dir, LIVE_FILE);
    const handle = await fsp.open(file, 'wx', 0o600);
    const gz = zlib.createGzip({ level });
    const out = handle.createWriteStream();
    let failed = null, frames = 0, lost = 0, events = 0, names = null, closed = false;
    const fail = (e) => { if (!failed) failed = e; };
    gz.on('error', fail);
    out.on('error', fail);
    gz.pipe(out);
    const pending = () => gz.writableLength + out.writableLength;
    const line = (o) => gz.write(`${JSON.stringify(o)}\n`);
    line({
        kind: LIVE_KIND, v: LIVE_V, ...header,
        clock: 'a frame\'s session ms = pageOrigin + page; main\'s `at` is main\'s own clock (ms), not the session\'s',
        fields: {
            frame: 'n, at, page / camera / wall (ms) / readMs / w / h, result, frame (as sent; as made when not sent), state, gate, face, pose, hands (as the VTuber page\'s saved record writes them)',
            state: STATE_KEYS, gate: `{ l, r }: ${GATE_KEYS.join(', ')}`,
            event: '{ ev, at (main\'s clock), ... }',
        },
    });
    return {
        file,
        get frames() { return frames; },
        get lost() { return lost; },
        get events() { return events; },
        get failed() { return failed; },
        get bytes() { return out.bytesWritten; },
        /** A frame main kept (vtuber.js's), with the face's blendshape names in force. False when it wasn't kept. */
        add(entry, faceNames) {
            if (closed || failed) return false;
            if (pending() > pendingMax) { lost += 1; return false; }
            if (faceNames && faceNames !== names) { names = faceNames; line({ ev: 'names', at: entry.at, names }); events += 1; }
            line(frameOut(entry, names ? names.length : -1));
            frames += 1;
            return true;
        },
        event(kind, data, at) {
            if (closed || failed || pending() > pendingMax) return false;
            line({ ev: String(kind).slice(0, 40), at, ...(data && typeof data === 'object' ? data : {}) });
            events += 1;
            return true;
        },
        /** What's written so far, readable to the end (a sync flush). */
        flush() {
            if (closed || failed) return Promise.resolve();
            return new Promise((resolve) => gz.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve()));
        },
        async close() {
            if (closed) return;
            closed = true;
            await new Promise((resolve) => {
                out.once('close', resolve);
                out.once('error', resolve);
                gz.end();
            });
        },
    };
}

/** A live record's bytes read back: { header, frames, events }; a file cut short (a crash) reads up to its last whole line. */
function readLive(buf) {
    const text = zlib.gunzipSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8');
    const lines = text.split('\n');
    lines.pop();
    let header = null;
    const frames = [], events = [];
    for (const l of lines) {
        let o;
        try { o = JSON.parse(l); } catch { continue; }
        if (!header && o.kind === LIVE_KIND) header = o;
        else if (o.ev) events.push(o);
        else frames.push(o);
    }
    return { header, frames, events };
}

module.exports = { LIVE_FILE, LIVE_KIND, LIVE_V, PENDING_MAX, openLiveRecord, readLive };
