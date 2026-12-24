'use strict';

/**
 * A reader for Open Sound Control 1.0 packets (VT-36), as other trackers send them: plain messages, and bundles of messages with at most one
 * more bundle inside. Pure: a Buffer in, a list of `{ address, args }` out. It takes the types i, f, s, T, F and b; a message with any other
 * type is left out (its length is known in a bundle, so the rest is read).
 *
 * <p>What comes in is anybody's: a packet cut short, a length that points outside it, a text with no end, bundles nested deeper or more
 * messages than `most` gives back nothing at all. It never throws and never reads past the packet.
 */

/** The most messages one packet may hold: a whole body with its fingers and a face's 52 shapes is under 140. */
const PACKET_MOST = 250;
/** Bundles inside a bundle: one deep. */
const NEST_MOST = 1;
const BUNDLE = Buffer.from('#bundle\0', 'latin1');

/** A text at `at` (ended by a 0, filled up with 0s to 4 bytes): { text, next }, or null when it doesn't end inside `end`. */
function textAt(buf, at, end) {
    const stop = buf.indexOf(0, at);
    if (stop < 0 || stop >= end) return null;
    const next = at + (((stop - at) >> 2) + 1) * 4;
    return next > end ? null : { text: buf.toString('utf8', at, stop), next };
}

/** One message in [at, end): { address, args }; undefined for a type this doesn't take; null when it's malformed. */
function messageAt(buf, at, end) {
    const address = textAt(buf, at, end);
    if (!address || address.text[0] !== '/') return null;
    // (No type text at all: a sender from before they were asked for. Nothing to read by.)
    const types = address.next < end ? textAt(buf, address.next, end) : null;
    if (!types || types.text[0] !== ',') return null;
    const args = [];
    let p = types.next;
    for (let i = 1; i < types.text.length; i += 1) {
        const type = types.text[i];
        if (type === 'f' || type === 'i') {
            if (p + 4 > end) return null;
            args.push(type === 'f' ? buf.readFloatBE(p) : buf.readInt32BE(p));
            p += 4;
        } else if (type === 's') {
            const s = p < end ? textAt(buf, p, end) : null;
            if (!s) return null;
            args.push(s.text);
            p = s.next;
        } else if (type === 'T' || type === 'F') {
            args.push(type === 'T');
        } else if (type === 'b') {
            if (p + 4 > end) return null;
            const n = buf.readInt32BE(p);
            if (n < 0 || n > end - p - 4) return null;
            args.push(buf.subarray(p + 4, p + 4 + n));
            p += 4 + ((n + 3) >> 2) * 4;
            if (p > end) return null;
        } else {
            return undefined;
        }
    }
    return p === end ? { address: address.text, args } : null;
}

/**
 * The messages in a packet, in order: { messages, looked }. `messages` is empty when any of it is malformed or it holds more than `most`;
 * `looked` counts every message begun, so whoever limits the work can count the bad ones too.
 */
function readOsc(buf, most = PACKET_MOST) {
    const messages = [];
    let looked = 0;
    const read = (at, end, depth) => {
        // (Everything in OSC is a multiple of 4 bytes long.)
        if (end - at < 4 || (end - at) % 4) return false;
        if (end - at >= 8 && buf.compare(BUNDLE, 0, 8, at, at + 8) === 0) {
            if (depth > NEST_MOST || end - at < 16) return false;
            // (8 bytes of "#bundle", 8 of a time nobody sends anything useful in, then each part behind its length.)
            for (let p = at + 16; p < end;) {
                const n = buf.readInt32BE(p);
                if (n <= 0 || n > end - p - 4 || !read(p + 4, p + 4 + n, depth + 1)) return false;
                p += 4 + n;
            }
            return true;
        }
        if (looked >= most) return false;
        looked += 1;
        const m = messageAt(buf, at, end);
        if (m === null) return false;
        if (m) messages.push(m);
        return true;
    };
    const ok = Buffer.isBuffer(buf) && read(0, buf.length, 0);
    return { messages: ok ? messages : [], looked };
}

module.exports = { readOsc, PACKET_MOST };
