/**
 * A tracked face's frame, as an overlay's 3D avatar follows it (HANDOFF-vtuber step 4, VT-8): what the face tracker (util/tracker, run by the
 * desktop app) sends each camera frame, through OBS's browser source (obs-browser's `emit_event`, a window CustomEvent named TRACK_EVENT),
 * and how the avatar layers it over its own moves.
 *
 * <p>The frame is a flat object of numbers in the person's own terms (their left is their left), version `v` 1:
 *   hy hp hr    the head's turn in degrees: yaw (+ to their left), pitch (+ looking up), roll (+ the top of the head to their left)
 *   lx ly lz    the head's lean from where it was calibrated, -1..1 (1 = 10 cm): to their left, up, toward the camera
 *   ex ey       where the eyes look, -1..1: to their left, up
 *   bl br       each eye closed, 0..1: their left, their right
 *   mo          the mouth open, 0..1; aa ih ou ee oh  the five VRM vowels, 0..1
 *   bu bd       the brows raised, lowered, 0..1
 *   ha an sa re su   the five VRM moods (happy angry sad relaxed surprised), 0..1
 * Nothing else: no text, no names, no URLs, no moves. obs-browser hands the page `{}` for anything that isn't an object, and its JSON keeps
 * no arrays of numbers, so the frame has none.
 *
 * <p>Viewers' input never reaches it, but anything on the page can dispatch the same event: a frame is read as untrusted numbers, each
 * clamped, the rest ignored. Pure: no DOM, no three.js (tools/tracker-unit.js drives it in Node).
 */

/** The window event a tracked frame comes in on (obs-browser's emit_event `event_name`). */
export const TRACK_EVENT = 'lbcbot-avatar-track';
/** The frame's version: a frame of another is ignored. */
export const TRACK_V = 1;
/** Each number in a frame: [least, most, decimals it's sent with]. */
export const TRACK_KEYS = Object.freeze({
    hy: [-60, 60, 1], hp: [-45, 45, 1], hr: [-45, 45, 1],
    lx: [-1, 1, 2], ly: [-1, 1, 2], lz: [-1, 1, 2],
    ex: [-1, 1, 2], ey: [-1, 1, 2],
    bl: [0, 1, 2], br: [0, 1, 2],
    mo: [0, 1, 2], aa: [0, 1, 2], ih: [0, 1, 2], ou: [0, 1, 2], ee: [0, 1, 2], oh: [0, 1, 2],
    bu: [0, 1, 2], bd: [0, 1, 2],
    ha: [0, 1, 2], an: [0, 1, 2], sa: [0, 1, 2], re: [0, 1, 2], su: [0, 1, 2],
});
const KEYS = Object.keys(TRACK_KEYS);
/** The frame's mood keys, by the VRM mood each is. */
export const TRACK_MOODS = Object.freeze({ happy: 'ha', angry: 'an', sad: 'sa', relaxed: 're', surprised: 'su' });

/** A frame of a face at rest: every number 0. */
export const blankTrack = () => Object.fromEntries(KEYS.map((k) => [k, 0]));

const clampTo = (n, [lo, hi]) => (n < lo ? lo : n > hi ? hi : n);
const SUM_VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'], SUM_MOODS = ['ha', 'an', 'sa', 're', 'su'];
const fitSum = (o, keys) => {
    let s = 0;
    for (let i = 0; i < keys.length; i += 1) s += o[keys[i]];
    if (s > 1) for (let i = 0; i < keys.length; i += 1) o[keys[i]] /= s;
};
const own = Object.prototype.hasOwnProperty; // (a frame's own numbers only: nothing read through its prototype)

/**
 * A frame read from an event's `detail` into `out` (one object, filled again each frame): each number clamped to its range, one that isn't a
 * finite number read as 0, anything else in it ignored. Null (out untouched) for anything that isn't a version-1 frame: not a plain object, an
 * array, a string (never parsed), another version.
 */
export const readTrack = (detail, out) => {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail) || !own.call(detail, 'v') || detail.v !== TRACK_V) return null;
    for (let i = 0; i < KEYS.length; i += 1) {
        const k = KEYS[i], n = own.call(detail, k) ? detail[k] : 0;
        out[k] = typeof n === 'number' && Number.isFinite(n) ? clampTo(n, TRACK_KEYS[k]) : 0;
    }
    // (As the tracker sends them: the five vowels share one mouth and the five moods one face, each set summing to 1 at most, so a frame can't
    // stack whole-face shapes the tracker never would.)
    fitSum(out, SUM_VOWELS); fitSum(out, SUM_MOODS);
    return out;
};

/** A frame as it's sent: `v` and each number clamped and rounded to its decimals (about 250 bytes of JSON). */
export const packTrack = (frame) => {
    const out = { v: TRACK_V };
    for (const k of KEYS) {
        const n = frame && typeof frame[k] === 'number' && Number.isFinite(frame[k]) ? clampTo(frame[k], TRACK_KEYS[k]) : 0, p = 10 ** TRACK_KEYS[k][2];
        out[k] = Math.round(n * p) / p || 0;
    }
    return out;
};

// ---- The avatar's side: how long a face that's gone is held, how a move and the camera share the head, and the frame turned into its terms. ----

/** A face that's gone (no frame for this long) is held where it was, then eased back to the avatar's own idle over TRACK_OUT_MS. */
export const TRACK_HOLD_MS = 1000;
export const TRACK_OUT_MS = 800;
/** A face that's back eases in over this. */
export const TRACK_IN_MS = 200;

/**
 * The camera's weight on the avatar (0..1) after `dtMs` more, from `w`: up toward 1 while frames come (the last `sinceMs` ago, within the hold),
 * down toward 0 once they've stopped for longer (none at all: Infinity). Linear; the avatar eases it (trackEase). A frame stamped after the
 * clock it's read on (a frame's draw goes by its start, requestAnimationFrame's time, and a frame can come in after that) is a frame coming.
 */
export const stepTrackWeight = (w, dtMs, sinceMs) => {
    const d = Math.max(0, dtMs || 0);
    if (sinceMs <= TRACK_HOLD_MS) return Math.min(1, w + d / TRACK_IN_MS);
    return Math.max(0, w - d / TRACK_OUT_MS);
};
/** The weight as it's put on: eased in and out (smoothstep), so neither end snaps. */
export const trackEase = (w) => { const x = w <= 0 ? 0 : w >= 1 ? 1 : w; return x * x * (3 - 2 * x); };

/** How far a move's own head may turn from rest before the camera gives it the head: all of it to 10°, none past 30° (VTS-style layers, faded). */
export const HEAD_FREE_DEG = 10;
export const HEAD_MOVE_DEG = 30;
/** The camera's share of the head while a move turns it `devDeg` from rest. */
export const headAllow = (devDeg) => {
    const d = Number(devDeg) || 0;
    if (d <= HEAD_FREE_DEG) return 1;
    if (d >= HEAD_MOVE_DEG) return 0;
    return 1 - (d - HEAD_FREE_DEG) / (HEAD_MOVE_DEG - HEAD_FREE_DEG);
};
/** The share eased toward `target` over `dt` s (time constant 0.12 s): a move that turns the head takes it, and gives it back, smoothly. */
export const ALLOW_TAU_S = 0.12;
export const easeAllow = (now, target, dt) => now + (target - now) * (1 - Math.exp(-Math.max(0, dt || 0) / ALLOW_TAU_S));

const RAD = Math.PI / 180;
/**
 * A frame in the avatar's own terms, into `out` (filled again each frame): it mirrors the person as a mirror would, their left its right,
 * unless its drawing is already flipped (`flipped`: the widget's mirror), so on screen it's always their reflection. Angles in radians.
 *   yaw pitch roll  + = it turns to its left, looks up, tips the top of its head to its left
 *   leanX leanY leanZ  + = to its left, up, toward the viewer (-1..1)
 *   eyeX eyeY  + = it looks to its left, up (-1..1); blinkL blinkR its own left and right eyes
 *   open, vowels { aa ih ou ee oh }, moods { happy angry sad relaxed surprised }, browUp, browDown: as sent
 */
export const toAvatar = (f, flipped, out) => {
    const s = flipped ? 1 : -1;
    out.yaw = s * f.hy * RAD; out.pitch = f.hp * RAD; out.roll = s * f.hr * RAD;
    out.leanX = s * f.lx; out.leanY = f.ly; out.leanZ = f.lz;
    out.eyeX = s * f.ex; out.eyeY = f.ey;
    out.blinkL = flipped ? f.bl : f.br; out.blinkR = flipped ? f.br : f.bl;
    out.open = f.mo;
    const v = out.vowels || (out.vowels = {}), m = out.moods || (out.moods = {});
    v.aa = f.aa; v.ih = f.ih; v.ou = f.ou; v.ee = f.ee; v.oh = f.oh;
    m.happy = f.ha; m.angry = f.an; m.sad = f.sa; m.relaxed = f.re; m.surprised = f.su;
    out.browUp = f.bu; out.browDown = f.bd;
    return out;
};

const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'];
const MOOD_NAMES = ['happy', 'angry', 'sad', 'relaxed', 'surprised'];
/**
 * The avatar's face this frame, into `out` (filled again each frame): its own (`own`, as body3d draws it untracked: { vowels, open, blink, mood,
 * moodWeight, speaking }) and the camera's (`av`, toAvatar's) layered at the camera's weight `w` (trackEase'd), as VTube Studio layers its
 * parameters: the camera owns the eyes, the blinks and the moods; a reaction's face (`own.mood`) takes the moods by its weight while it plays,
 * the camera's under it; the voice (`own.speaking`) owns the mouth while it speaks. `out`: { vowels, open, blinkL, blinkR, moods, eyeX, eyeY, looks
 * { lookUp lookDown lookLeft lookRight } }; the idle's own blink gives way as the camera comes in, and comes back as it goes.
 */
export const layerTrack = (own, av, w, out) => {
    const v = out.vowels || (out.vowels = {}), m = out.moods || (out.moods = {}), l = out.looks || (out.looks = {});
    const mouth = own.speaking ? 0 : w, ownV = own.vowels || {};
    for (let i = 0; i < VOWELS.length; i += 1) { const k = VOWELS[i], a = ownV[k] || 0; v[k] = a + ((av.vowels[k] || 0) - a) * mouth; }
    out.open = (own.open || 0) + ((av.open || 0) - (own.open || 0)) * mouth;
    const b = own.blink || 0;
    out.blinkL = b + ((av.blinkL || 0) - b) * w; out.blinkR = b + ((av.blinkR || 0) - b) * w;
    const act = own.mood ? Math.min(1, Math.max(0, own.moodWeight || 0)) : 0;
    for (let i = 0; i < MOOD_NAMES.length; i += 1) { const k = MOOD_NAMES[i]; m[k] = (av.moods[k] || 0) * w * (1 - act) + (k === own.mood ? act : 0); }
    out.eyeX = (av.eyeX || 0) * w; out.eyeY = (av.eyeY || 0) * w;
    l.lookLeft = Math.max(0, out.eyeX); l.lookRight = Math.max(0, -out.eyeX); l.lookUp = Math.max(0, out.eyeY); l.lookDown = Math.max(0, -out.eyeY);
    return out;
};
