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

/** `STEP_MS`: the most easing one frame does, however long since the last. */
const FRESH_MS = 300, OUT_MS = 800, IN_MS = 200, STEP_MS = 100;
/** The overlay with no face coming: held for a second, then out over 0.8 (trackFrame's TRACK_HOLD_MS and TRACK_OUT_MS). */
const RESTED_MS = 1800;
const HEAD_KEYS = ['hy', 'hp', 'hr', 'lx', 'ly', 'lz'];
const FACE_KEYS = ['ex', 'ey', 'bl', 'br', 'mo', 'aa', 'ih', 'ou', 'ee', 'oh', 'bu', 'bd', 'ha', 'an', 'sa', 're', 'su'];
/** What the frame's parts are chosen by: both arms go by one choice. */
const CHOICES = ['face', 'head', 'hands'];

const makePart = () => ({ v: null, at: -Infinity });
/** A source's parts: the face, the head and each arm. */
const makeParts = () => ({ face: makePart(), head: makePart(), l: makePart(), r: makePart() });
/** The face and the head as the last frame with either sent them: the values, how much of them (0..1), and when that was; null: none yet. */
const makeShown = () => ({ face: { v: null, w: 0 }, head: { v: null, w: 0 }, at: null });

const fresh = (part, now) => part.v !== null && now - part.at <= FRESH_MS;

/** A part has come. */
function see(part, v, now) { part.v = v; part.at = now; }

/**
 * The frame now from the two sources' parts (makeParts') and `choice`, each of CHOICES 'webcam' or 'other'; null when nothing is coming. `shown`
 * (makeShown's, kept from frame to frame): the easing goes on from what the overlay was last sent, never from what it wasn't. While no face and no head
 * comes it holds the last by itself and eases it out, so on their return they're sent as they were left; after RESTED_MS it's at rest, and all starts over.
 */
function mix(webcam, other, choice, now, shown = makeShown()) {
    const from = (what) => (choice[what] === 'other' ? other : webcam);
    const parts = { head: from('head').head, face: from('face').face }, arms = from('hands');
    const out = { v: 2 };
    let any = false;
    for (const s of ['l', 'r']) if (fresh(arms[s], now)) { Object.assign(out, arms[s].v); any = true; }
    const someone = fresh(parts.face, now) || fresh(parts.head, now);
    if (!someone && !any) return null;
    if (someone) {
        const rested = shown.at === null || now - shown.at > RESTED_MS, ms = rested ? 0 : Math.min(STEP_MS, now - shown.at);
        for (const k of ['head', 'face']) {
            const s = shown[k], here = fresh(parts[k], now);
            if (here) s.v = parts[k].v;
            if (rested) s.w = here ? 1 : 0; else s.w = here ? Math.min(1, s.w + ms / IN_MS) : Math.max(0, s.w - ms / OUT_MS);
        }
        shown.at = now;
    } else {
        out.fl = 1;
    }
    for (const [{ v, w }, keys] of [[shown.head, HEAD_KEYS], [shown.face, FACE_KEYS]]) for (const k of keys) out[k] = v ? (v[k] || 0) * w : 0;
    return out;
}

module.exports = { mix, makeParts, makeShown, see, CHOICES, HEAD_KEYS, FACE_KEYS, FRESH_MS, OUT_MS, IN_MS };
