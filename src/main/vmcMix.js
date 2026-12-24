'use strict';

/**
 * The webcam and another tracker in one frame (VT-36): for the face, the head and the arms, whichever the person chose. Pure: each part carries
 * when it last came, so what's sent now follows from the parts and the time.
 *
 * <p>The newest of each part goes out while it's at most FRESH_MS old. A face or a head that stops coming goes back to rest over OUT_MS and comes
 * back in over IN_MS: never the other source's in its place, or the avatar would jump between the two. An arm that stops coming is left out,
 * and the overlay holds it and rests it, as it does for a hand out of the camera's sight. With no face and no head coming the frame says so (`fl`), and with
 * nothing coming there's no frame: the overlay eases to the avatar's own idle by itself.
 */

const FRESH_MS = 300, OUT_MS = 800, IN_MS = 200;
const HEAD_KEYS = ['hy', 'hp', 'hr', 'lx', 'ly', 'lz'];
const FACE_KEYS = ['ex', 'ey', 'bl', 'br', 'mo', 'aa', 'ih', 'ou', 'ee', 'oh', 'bu', 'bd', 'ha', 'an', 'sa', 're', 'su'];
/** What the frame's parts are chosen by: both arms go by one choice. */
const CHOICES = ['face', 'head', 'hands'];

const makePart = () => ({ v: null, at: -Infinity, since: -Infinity, from: 0 });
/** A source's parts: the face, the head and each arm. */
const makeParts = () => ({ face: makePart(), head: makePart(), l: makePart(), r: makePart() });

const fresh = (part, now) => part.v !== null && now - part.at <= FRESH_MS;

/** How much of a part shows now, 0..1. */
function weightOf(part, now) {
    if (!part.v) return 0;
    const until = Math.min(now, part.at + FRESH_MS), full = Math.min(1, part.from + (until - part.since) / IN_MS);
    return now <= until ? full : Math.max(0, full * (1 - (now - until) / OUT_MS));
}

/** A part has come. */
function see(part, v, now) {
    if (!fresh(part, now)) { part.from = weightOf(part, now); part.since = now; }
    part.v = v; part.at = now;
}

/** The frame now from the two sources' parts (makeParts') and `choice`, each of CHOICES 'webcam' or 'other'; null when nothing is coming. */
function mix(webcam, other, choice, now) {
    const from = (what) => (choice[what] === 'other' ? other : webcam);
    const face = from('face').face, head = from('head').head, arms = from('hands');
    const out = { v: 2 };
    let any = false;
    for (const s of ['l', 'r']) if (fresh(arms[s], now)) { Object.assign(out, arms[s].v); any = true; }
    const someone = fresh(face, now) || fresh(head, now);
    if (!someone && !any) return null;
    for (const [part, keys] of [[head, HEAD_KEYS], [face, FACE_KEYS]]) {
        const w = weightOf(part, now);
        for (const k of keys) out[k] = w ? (part.v[k] || 0) * w : 0;
    }
    if (!someone) out.fl = 1;
    return out;
}

module.exports = { mix, makeParts, see, weightOf, CHOICES, HEAD_KEYS, FACE_KEYS, FRESH_MS, OUT_MS, IN_MS };
