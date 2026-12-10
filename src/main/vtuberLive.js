'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream');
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
/**
 * How long a tick's flush may wait on the disk (a slow disk never holds up a tick: the flush is left to finish, the next tick skips its
 * own, and nothing is lost), and how long the close waits for the last bytes before the record is let go (a stuck disk never holds a Stop).
 */
const WAIT_MS = 5000;
const CLOSE_WAIT_MS = 20000;

async function openLiveRecord(dir, header, { fsp = fs.promises, level = 4, pendingMax = PENDING_MAX, waitMs = WAIT_MS, closeWaitMs = CLOSE_WAIT_MS } = {}) {
    const file = path.join(dir, LIVE_FILE);
    const handle = await fsp.open(file, 'wx', 0o600);
    const gz = zlib.createGzip({ level });
    const out = handle.createWriteStream();
    let failed = null, frames = 0, lost = 0, events = 0, names = null, closed = false, slow = 0, flushing = null;
    const fail = (e) => { if (!failed) failed = e || new Error('failed'); };
    // (Every way the pair ends, written out, failed or cut off, settles `done`: a write error destroys both, and nothing waits on an
    // event that already fired.)
    const done = new Promise((resolve) => pipeline(gz, out, (e) => { if (e) fail(e); resolve(); }));
    const settled = () => failed || closed;
    const within = (p, ms = waitMs) => new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), ms);
        p.then(() => { clearTimeout(t); resolve(true); });
    });
    const pending = () => gz.writableLength + out.writableLength;
    const line = (o) => gz.write(`${JSON.stringify(o)}\n`);
    line({
        kind: LIVE_KIND, v: LIVE_V, ...header,
        clock: 'a frame\'s session ms = pageOrigin + page + session.json clock.page.offsetMs (pageOrigin: this header\'s, the page\'s timeOrigin); main\'s `at` is main\'s own clock (ms), not the session\'s',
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
        /** Ticks whose flush the disk didn't finish within waitMs (left to finish; nothing lost). */
        get slow() { return slow; },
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
        /**
         * What's written so far, readable to the end (a sync flush); never waits past waitMs, nor on a record that failed. A flush the
         * disk is slow to finish is left running (counted in `slow`), and a flush while one runs returns at once: a slow disk only delays
         * what's readable after a crash, and the record goes on (only a write error ends it).
         */
        async flush() {
            if (settled()) return;
            if (!flushing) {
                flushing = Promise.race([new Promise((resolve) => gz.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve())), done])
                    .then(() => { flushing = null; });
            } else return;
            if (!(await within(flushing))) slow += 1;
        },
        /** Written out and closed; a record that failed (or a disk that won't finish within closeWaitMs) is let go, its file as far as it got. */
        async close(waitMs = closeWaitMs) {
            if (closed) { await within(done, waitMs); return; }
            closed = true;
            if (!failed) {
                gz.end();
                if (await within(done, waitMs)) return;
                fail(new Error('the disk stopped taking writes'));
            }
            gz.destroy();
            out.destroy();
            await within(done);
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

module.exports = { LIVE_FILE, LIVE_KIND, LIVE_V, PENDING_MAX, WAIT_MS, CLOSE_WAIT_MS, openLiveRecord, readLive };
