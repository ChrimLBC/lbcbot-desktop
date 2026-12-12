'use strict';

/**
 * The capture window's per-camera queue (HANDOFF-vtuber-capture CAP-1, capture-plan.md §2.1 "Never blocks"), apart from the window so a
 * Node test can drive it (test/vtuberCapture.test.js). Loaded by vtuberCapture.html as a plain script (window.vtuberCaptureQueue) and by
 * Node with require.
 *
 * <p>Every frame the camera hands over gets one row, in the order the frames came: a frame given to the encoder waits for its chunk, a
 * frame dropped goes out at once or, when frames before it are still in the encoder, right after them. At most `cap` frames are in the
 * encoder: past that a frame is dropped and counted, so the camera's pump never waits.
 */
(function (root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.vtuberCaptureQueue = api;
}(typeof self !== 'undefined' ? self : this, () => {
    /**
     * Why a row has no picture: 0 kept; 1 the encoder's queue was full; 2 the encoder gave nothing for it; 3 main's write queue was full;
     * 4 the session was stopping; 5 the recording gave way to the stream (CAP-R: the PC was behind); 6 the camera was still (stream mode's
     * motion gate keeps one frame a second). 5 and 6 are left out on purpose, not lost.
     */
    const DROP = Object.freeze({ kept: 0, queue: 1, encoder: 2, main: 3, stop: 4, gaveWay: 5, still: 6 });
    /** The codes that are frames lost (the rest: kept, or left out on purpose). */
    const LOST_CODES = Object.freeze([1, 2, 3, 4]);
    const QUEUE_CAP = 8;

    /** `emit(row, data)`: a row leaves, with its chunk's bytes (an ArrayBuffer) or null when dropped. */
    function makeCamQueue({ cap = QUEUE_CAP, emit }) {
        const fifo = [];
        let inFlight = 0, orphans = 0;
        const out = (m, data) => emit(m, data);
        const drain = () => { while (fifo.length && fifo[0].dropped) out(fifo.shift(), null); };
        return {
            get inFlight() { return inFlight; },
            get waiting() { return fifo.length; },
            get orphans() { return orphans; },
            /** A frame in hand: true when it may go to the encoder (its row waits for its chunk); false when dropped (queue full). */
            offer(meta) {
                if (inFlight >= cap) { this.drop(meta, DROP.queue); return false; }
                meta.dropped = DROP.kept;
                fifo.push(meta);
                inFlight += 1;
                return true;
            },
            /** A frame that won't be encoded: its row now, or after the frames before it that are still in the encoder. */
            drop(meta, code) {
                meta.dropped = code;
                if (!fifo.length) out(meta, null); else fifo.push(meta);
            },
            /** The encoder's chunk for the frame of camera time `ts`: frames before it that never came out are the encoder's drops. */
            chunk(ts, key, data) {
                const i = fifo.findIndex((m) => !m.dropped && m.ts === ts);
                if (i < 0) { orphans += 1; return false; }
                for (let j = 0; j < i; j += 1) {
                    const m = fifo.shift();
                    if (!m.dropped) { m.dropped = DROP.encoder; inFlight -= 1; }
                    out(m, null);
                }
                const m = fifo.shift();
                inFlight -= 1;
                m.key = !!key;
                out(m, data);
                drain();
                return true;
            },
            /** Everything still waiting goes out as dropped (`code`): an encoder's error, or a stop once the encoder is flushed. */
            flush(code) {
                while (fifo.length) {
                    const m = fifo.shift();
                    if (!m.dropped) { m.dropped = code; inFlight -= 1; }
                    out(m, null);
                }
            },
        };
    }

    /**
     * The H.264 High codec string for a mode: the lowest level whose limits hold it (macroblocks a frame and a second). 4.0 holds 1080p30,
     * 4.2 1080p60, 5.1 4K30, 5.2 4K60.
     */
    function codecFor(width, height, fps) {
        const mbs = Math.ceil(width / 16) * Math.ceil(height / 16), rate = mbs * Math.max(1, fps);
        const levels = [[0x1f, 3600, 108000], [0x28, 8192, 245760], [0x2a, 8704, 522240], [0x32, 22080, 589824], [0x33, 36864, 983040], [0x34, 36864, 2073600]];
        const hit = levels.find(([, f, r]) => mbs <= f && rate <= r) || levels[levels.length - 1];
        return `avc1.6400${hit[0].toString(16).padStart(2, '0')}`;
    }

    /**
     * A stand-in frame's barcode: 64 bits, as 64 cells across the top of the picture (1 black, 0 white). Bytes 0-4: the frame's own time
     * (µs on the capture window's clock, little-endian, 40 bits); 5-6: the stand-in's frame count (low 16 bits); 7: the other seven XORed.
     */
    function barcodeBytes(timeUs, count) {
        const b = new Array(8).fill(0);
        let t = Math.round(timeUs);
        for (let i = 0; i < 5; i += 1) { b[i] = t % 256; t = Math.floor(t / 256); }
        b[5] = count & 0xff;
        b[6] = (count >> 8) & 0xff;
        b[7] = b.slice(0, 7).reduce((a, x) => a ^ x, 0);
        return b;
    }
    /** The barcode's bytes read back: { timeUs, count } or null when its check byte doesn't match. */
    function barcodeRead(b) {
        if (!b || b.length !== 8 || b.slice(0, 7).reduce((a, x) => a ^ x, 0) !== b[7]) return null;
        let t = 0;
        for (let i = 4; i >= 0; i -= 1) t = t * 256 + b[i];
        return { timeUs: t, count: b[5] | (b[6] << 8) };
    }
    const BARCODE = Object.freeze({ cells: 64, cellPx: 30, heightPx: 48 });

    return { DROP, LOST_CODES, QUEUE_CAP, makeCamQueue, codecFor, barcodeBytes, barcodeRead, BARCODE };
}));
