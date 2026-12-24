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
 * Version 2 (HANDOFF-vtuber step 5, VT-10) adds the arms and hands, per side `s` (l, r: the person's own left and right), as the camera sees
 * them leant as their chest is (x the picture's right, their left as they face it, y up along a leant chest, z toward the camera; VT-11: the
 * avatar faces the viewer and doesn't turn its body, so a person turned side-on has their arm drawn as the picture has it, while a turn under
 * 15-30° is taken off, as in their chest's terms; util/tracker/armFrame):
 *   as          the arm seen and away from its calibrated rest (read in their chest's terms), 0..1 (0: the avatar's own arm)
 *   usx usy usz the upper arm's direction, shoulder to elbow; fsx fsy fsz the forearm's, elbow to wrist (unit)
 *   ns          the hand seen, 0..1 (0: the avatar's own hand)
 *   hsx hsy hsz the hand's direction, wrist to the middle finger's knuckle; psx psy psz the palm's facing, out of the palm (unit)
 *   cs0 .. cs4  each finger curled, thumb to little finger, 0..1
 * A frame with neither arm nor hand seen leaves them out and is sent as version 1, so an overlay from before reads it as it always did.
 *   fl          (VT-25a) 1: no face in this frame, only an arm or hand: its face numbers are the last face's, held, and the overlay holds its face
 *               and eases it to its idle as with no frame at all, while the arms go on. Sent only when 1 (none: a face).
 *   ct ag       (VT-37) two times, whole ms, in either version, each left out when it isn't known. `ct`: when the camera's frame was made, since
 *               tracking began, on the sender's own clock, as near as can be told (the camera's own fixed delay isn't in it: nothing says what
 *               that is). `ag`: how old the frame was as it was sent, from the picture in the tracker's hand. An overlay from before
 *               drops both, and a frame from before has neither, so the version stays.
 * Nothing else: no text, no names, no URLs, no moves. obs-browser hands the page `{}` for anything that isn't an object, and its JSON keeps
 * no arrays of numbers, so the frame has none.
 *
 * <p>Viewers' input never reaches it, but anything on the page can dispatch the same event: a frame is read as untrusted numbers, each
 * clamped, the rest ignored. Pure: no DOM, no three.js (tools/tracker-unit.js drives it in Node).
 */

/** The window event a tracked frame comes in on (obs-browser's emit_event `event_name`). */
export const TRACK_EVENT = 'lbcbot-avatar-track';
/** The frame's version with arms and hands (one with neither is sent as 1, a face's alone): a frame of any other is ignored. */
export const TRACK_V = 2;
const VERSIONS = [1, 2];
/**
 * The least `a` a seen arm is sent with (one step of its decimals): an arm at its rest is still seen, so it's the avatar's own at once, never held
 * where it was last raised as a lost one is. The avatar takes an `a` this small as none.
 */
export const ARM_SEEN = 0.01;
/** The arm and hand keys of one side (`s`: 'l' or 'r', the person's own), and the sides. */
export const ARM_SIDES = Object.freeze(['l', 'r']);
const VEC = (k) => [`${k}x`, `${k}y`, `${k}z`];
export const armKeysOf = (s) => [`a${s}`, ...VEC(`u${s}`), ...VEC(`f${s}`), `n${s}`, ...VEC(`h${s}`), ...VEC(`p${s}`), `c${s}0`, `c${s}1`, `c${s}2`, `c${s}3`, `c${s}4`];
const ARM_KEYS = {};
for (const s of ARM_SIDES) {
    for (const k of armKeysOf(s)) ARM_KEYS[k] = /^[an]/.test(k) || /^c/.test(k) ? [0, 1, 2] : [-1, 1, 2];
}
/** Each number in a frame: [least, most, decimals it's sent with]. */
export const TRACK_KEYS = Object.freeze({
    hy: [-60, 60, 1], hp: [-45, 45, 1], hr: [-45, 45, 1],
    lx: [-1, 1, 2], ly: [-1, 1, 2], lz: [-1, 1, 2],
    ex: [-1, 1, 2], ey: [-1, 1, 2],
    bl: [0, 1, 2], br: [0, 1, 2],
    mo: [0, 1, 2], aa: [0, 1, 2], ih: [0, 1, 2], ou: [0, 1, 2], ee: [0, 1, 2], oh: [0, 1, 2],
    bu: [0, 1, 2], bd: [0, 1, 2],
    ha: [0, 1, 2], an: [0, 1, 2], sa: [0, 1, 2], re: [0, 1, 2], su: [0, 1, 2],
    fl: [0, 1, 0],
    ...ARM_KEYS,
    // (A week of tracking; ten seconds from hand to sent. Past either, it isn't a time.)
    ct: [0, 604800000, 0], ag: [0, 10000, 0],
});
/** The frame's two times (ms) are out of the avatar's numbers' way: one that isn't there, or can't be, is NO_TIME, never 0 (a time as good as any). */
export const NO_TIME = -1;
const TIME_KEYS = ['ct', 'ag'];
const KEYS = Object.keys(TRACK_KEYS).filter((k) => !TIME_KEYS.includes(k));
/** The frame's mood keys, by the VRM mood each is. */
export const TRACK_MOODS = Object.freeze({ happy: 'ha', angry: 'an', sad: 'sa', relaxed: 're', surprised: 'su' });

/** A frame of a face at rest: every number 0, its times not known. */
export const blankTrack = () => Object.fromEntries([...KEYS.map((k) => [k, 0]), ...TIME_KEYS.map((k) => [k, NO_TIME])]);

/** A frame's time `k`, or NO_TIME: a number in its range (never clamped into it: a wrong time is worse than none). */
const timeOf = (f, k) => {
    const n = f && own.call(f, k) ? f[k] : NO_TIME;
    return typeof n === 'number' && n >= TRACK_KEYS[k][0] && n <= TRACK_KEYS[k][1] ? n : NO_TIME;
};

const clampTo = (n, [lo, hi]) => (n < lo ? lo : n > hi ? hi : n);
const SUM_VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'], SUM_MOODS = ['ha', 'an', 'sa', 're', 'su'];
const fitSum = (o, keys) => {
    let s = 0;
    for (let i = 0; i < keys.length; i += 1) s += o[keys[i]];
    if (s > 1) for (let i = 0; i < keys.length; i += 1) o[keys[i]] /= s;
};
const own = Object.prototype.hasOwnProperty; // (a frame's own numbers only: nothing read through its prototype)
const isArmKey = (k) => own.call(ARM_KEYS, k);
/** Each side's directions as read: unit length, and one too short to be a direction (under half: junk, or sent as 0) unseen. */
const SIDE_VECS = ARM_SIDES.map((s) => ({ seen: [[`a${s}`, [`u${s}`, `f${s}`]], [`n${s}`, [`h${s}`, `p${s}`]]] }));
// (Reads for its unseen flags only; a side's numbers past them are kept as they came, clamped, so a held arm keeps what it last had.)
const unitOr = (o, k) => {
    const x = o[`${k}x`], y = o[`${k}y`], z = o[`${k}z`], len = Math.sqrt(x * x + y * y + z * z);
    if (len < 0.5) return false;
    o[`${k}x`] = x / len; o[`${k}y`] = y / len; o[`${k}z`] = z / len;
    return true;
};
const fitArms = (o) => {
    for (let i = 0; i < SIDE_VECS.length; i += 1) {
        for (const [flag, vecs] of SIDE_VECS[i].seen) {
            let ok = true;
            for (let j = 0; j < vecs.length; j += 1) ok = unitOr(o, vecs[j]) && ok;
            if (!ok) o[flag] = 0;
        }
    }
};

/**
 * A frame read from an event's `detail` into `out` (one object, filled again each frame): each number clamped to its range, one that isn't a
 * finite number read as 0 (a time: as NO_TIME), anything else in it ignored. Null (out untouched) for anything that isn't a version-1 frame: not a plain object, an
 * array, a string (never parsed), another version.
 */
export const readTrack = (detail, out) => {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail) || !own.call(detail, 'v') || !VERSIONS.includes(detail.v)) return null;
    const arms = detail.v >= 2;
    for (let i = 0; i < KEYS.length; i += 1) {
        const k = KEYS[i], n = own.call(detail, k) && (arms || !isArmKey(k)) ? detail[k] : 0;
        out[k] = typeof n === 'number' && Number.isFinite(n) ? clampTo(n, TRACK_KEYS[k]) : 0;
    }
    out.ct = timeOf(detail, 'ct'); out.ag = timeOf(detail, 'ag');
    // (As the tracker sends them: the five vowels share one mouth and the five moods one face, each set summing to 1 at most, so a frame can't
    // stack whole-face shapes the tracker never would.)
    fitSum(out, SUM_VOWELS); fitSum(out, SUM_MOODS);
    // (A version-1 frame has no arms: every one of their numbers read as 0, unseen. A direction is a direction: unit length, or unseen.)
    fitArms(out);
    return out;
};

/**
 * A frame as it's sent: `v` and each number clamped and rounded to its decimals. A side whose arm and hand are both unseen is left out, and a
 * frame with neither side is version 1 (about 250 bytes of JSON; both arms and hands about 700).
 */
const SIDE_KEYS = ARM_SIDES.map(armKeysOf);
export const packTrack = (frame) => {
    const sides = SIDE_KEYS.filter((keys) => frame && (frame[keys[0]] > 0 || frame[keys[7]] > 0));
    const out = { v: sides.length ? TRACK_V : 1 };
    for (const k of KEYS) {
        if (isArmKey(k)) continue;
        const n = frame && typeof frame[k] === 'number' && Number.isFinite(frame[k]) ? clampTo(frame[k], TRACK_KEYS[k]) : 0, p = 10 ** TRACK_KEYS[k][2];
        // (`fl` only when there's no face: a face's frame is as it always was.)
        if (k === 'fl' && !(n > 0)) continue;
        out[k] = Math.round(n * p) / p || 0;
    }
    for (const keys of sides) {
        for (const k of keys) {
            const n = typeof frame[k] === 'number' && Number.isFinite(frame[k]) ? clampTo(frame[k], TRACK_KEYS[k]) : 0, p = 10 ** TRACK_KEYS[k][2];
            out[k] = Math.round(n * p) / p || 0;
        }
    }
    for (const k of TIME_KEYS) { const n = timeOf(frame, k); if (n !== NO_TIME) out[k] = Math.round(n); }
    return out;
};

// ---- How late a frame is, with no clock shared (VT-37). ----

/** The quickest frame is the quickest of about the last this long (ms). */
export const CLOCK_SPAN_MS = 20000;
/** A frame this much later than the quickest (ms) can't be told from a clock that jumped (a computer that slept, a tracker started again): it's read as one, so 0 late. */
export const CLOCK_JUMP_MS = 1000;

/**
 * How much later than the quickest each frame came (ms, 0 the quickest), from its own time and when it came in, on two clocks that needn't agree:
 * one less the other is what the clocks are apart plus the way here, so the least of it is the quickest way, and what a frame has over that is
 * its own. What every frame takes alike can't be told. `late(t, at)`: `t` the frame's time on its sender's clock, `at` when it came in on this
 * one (both ms); 0 for a frame with no time (NO_TIME). `again()`: another clock from here on (a camera changed).
 *
 * <p>The least is that of the last 10 to 20 s (CLOCK_SPAN_MS, in two halves), not of all time: two computers' clocks run apart by a few ms a
 * minute at worst, and against a least from hours ago every frame would read later and later. A frame's time going back, or one later than
 * CLOCK_JUMP_MS, starts over from that frame; a clock that jumped the other way is the new least at once.
 */
export const makeTrackClock = () => {
    let least = Infinity, before = Infinity, halfAt = -Infinity, lastT = -Infinity, lastAt = -Infinity;
    const again = () => { least = Infinity; before = Infinity; halfAt = -Infinity; lastT = -Infinity; lastAt = -Infinity; };
    return {
        again,
        late(t, at) {
            if (!(t >= 0) || !Number.isFinite(t) || !Number.isFinite(at)) return 0;
            const apart = at - t;
            if (t < lastT || apart - Math.min(least, before) > CLOCK_JUMP_MS) again();
            if (at - halfAt >= CLOCK_SPAN_MS / 2) {
                // (Nothing for that long: what came before is as old as a least of hours ago.)
                before = at - lastAt >= CLOCK_SPAN_MS / 2 ? Infinity : least;
                least = apart; halfAt = at;
            } else if (apart < least) least = apart;
            lastT = t; lastAt = at;
            return apart - Math.min(least, before);
        },
    };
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

const vecTo = (f, k, sx, o) => { o.x = sx * f[`${k}x`]; o.y = f[`${k}y`]; o.z = f[`${k}z`]; return o; };
const sideOut = () => ({ upper: { x: 0, y: 0, z: 0 }, fore: { x: 0, y: 0, z: 0 }, hand: { x: 0, y: 0, z: 0 }, palm: { x: 0, y: 0, z: 0 }, curl: [0, 0, 0, 0, 0] });
/**
 * A frame's arms and hands in the avatar's own terms, into `out` ({ l, r }: its own left and right, filled again each frame), mirrored as
 * toAvatar mirrors the face: unless its drawing is already flipped, the person's left arm is its right, each direction's x turned over (x + to
 * its left, y up, z toward the viewer: put on in its chest's terms, which face the viewer). Each side: { upper, fore, hand, palm } unit directions and
 * curl [thumb .. little finger]; how much of each to use (the arm's and the hand's weights) is the caller's, from when each was last seen.
 */
export const toAvatarArms = (f, flipped, out) => {
    const sx = flipped ? 1 : -1;
    for (let i = 0; i < 2; i += 1) {
        const from = ARM_SIDES[i], to = flipped ? from : ARM_SIDES[1 - i];
        const o = out[to] || (out[to] = sideOut());
        vecTo(f, `u${from}`, sx, o.upper); vecTo(f, `f${from}`, sx, o.fore); vecTo(f, `h${from}`, sx, o.hand); vecTo(f, `p${from}`, sx, o.palm);
        for (let c = 0; c < 5; c += 1) o.curl[c] = f[`c${from}${c}`];
    }
    return out;
};
