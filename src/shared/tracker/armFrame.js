/**
 * The arms and hands of a tracked frame (HANDOFF-vtuber step 5, VT-10): MediaPipe's Pose Landmarker (33 points) and Hand Landmarker (21 per
 * hand) on one camera frame, made into trackFrame's version-2 arm keys, as VSeeFace's and Warudo's upper-body tracking read theirs: each arm's
 * upper arm and forearm, each hand's direction, its palm's facing and each finger's curl, in the person's chest's terms.
 *
 * <p>The person's own sides, as the face: the camera's frames aren't mirrored, so their left is the picture's right, +x (MediaPipe's world
 * axes: x to the picture's right, y down, z away from the camera; here y up and z toward the camera). Pose's 11/13/15 are their left shoulder,
 * elbow and wrist. A hand is the arm's whose pose wrist it's nearest in the picture, never by its handedness label (which is the picture's,
 * and turns over with a mirrored camera). The chest: x from their right shoulder to their left, y from the hips' middle to the shoulders',
 * z out of the chest, so a turn of the whole body isn't an arm's.
 *
 * <p>An arm is seen when its elbow and wrist are both visible and inside the picture (a webcam's usual view ends at the elbows: a hand in
 * front of the face is still a hand). Its `a` fades from 1 to ARM_SEEN as it comes within REST_AWAY_DEG of where a Calibrate found it resting
 * (hanging straight down until then), so a resting arm is the avatar's own; read from its filtered directions, so the tracker's noise near its
 * rest doesn't flicker it. Pure and allocation-free per frame: tools/tracker-unit.js drives
 * it in Node, faceTracker.js on a camera.
 */
import { oneEuro, remap } from './faceFrame.js';
import { ARM_SEEN, ARM_SIDES, armKeysOf } from '../avatar/trackFrame.js';

/** Pose's points per side (the person's own: 11 is their left shoulder). */
const POSE = { l: { shoulder: 11, elbow: 13, wrist: 15, hip: 23 }, r: { shoulder: 12, elbow: 14, wrist: 16, hip: 24 } };
/** A point counts as visible from this (Pose's `visibility`, 0..1). */
export const SEEN_VIS = 0.5;
/** An arm within REST_NEAR_DEG of its rest (its upper arm and forearm each) is at rest, `a` 0; past REST_AWAY_DEG, 1; eased between. */
export const REST_NEAR_DEG = 12, REST_AWAY_DEG = 30;
/** A hand is an arm's when its wrist is within this of the pose's wrist in the picture: this share of the forearm's length there, at least HAND_MIN. */
export const HAND_REACH = 0.8, HAND_MIN = 0.08;
/**
 * Each finger's bend (the sum of its joints' bends, degrees) read as open and as curled: thumb, then index to little finger. The thumb's two
 * joints past its base bend less than a finger's three.
 */
export const CURL_DEG = [[25, 95], [40, 220], [40, 220], [40, 220], [40, 220]];
/** Hand Landmarker's chains, thumb to little finger: [base, knuckle, middle joint, last joint, tip]; 0 is the wrist. */
const FINGERS = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [0, 9, 10, 11, 12], [0, 13, 14, 15, 16], [0, 17, 18, 19, 20]];
/** The arm keys' filters, One Euro [minCutoff Hz, beta]: the directions as the face's lean, the fingers quicker. */
export const ARM_FILTERS = { dir: [1.5, 1.0], curl: [2.5, 1.5] };

// Each side's keys, in armKeysOf's order: a, u xyz, f xyz, n, h xyz, p xyz, c0..c4 (built once: no string made per frame).
const K = {};
for (const s of ARM_SIDES) {
    const k = armKeysOf(s);
    K[s] = { a: k[0], u: k.slice(1, 4), f: k.slice(4, 7), n: k[7], h: k.slice(8, 11), p: k.slice(11, 14), c: k.slice(14, 19), arm: k.slice(1, 7), hand: k.slice(8, 19), all: k };
}
/** Where an arm and hand rest before anything's seen: hanging, the palm toward the leg (the left's toward their right, -x). */
const HANG = { u: [0, -1, 0], f: [0, -1, 0], h: [0, -1, 0], p: { l: [-1, 0, 0], r: [1, 0, 0] } };

const vec = () => new Float64Array(3);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a) => { const l = Math.sqrt(dot(a, a)); if (!(l > 1e-9) || !Number.isFinite(l)) return false; a[0] /= l; a[1] /= l; a[2] /= l; return true; };
const cross = (a, b, o) => { const x = a[1] * b[2] - a[2] * b[1], y = a[2] * b[0] - a[0] * b[2], z = a[0] * b[1] - a[1] * b[0]; o[0] = x; o[1] = y; o[2] = z; return o; };
/** b - a, both MediaPipe world points (x right, y down, z away), in the camera's terms here (x right, y up, z toward the camera). */
const between = (a, b, o) => { o[0] = b.x - a.x; o[1] = -(b.y - a.y); o[2] = -(b.z - a.z); return o; };
const angleDeg = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * (180 / Math.PI);
const visible = (p) => !!p && (p.visibility === undefined || p.visibility >= SEEN_VIS);
const inside = (p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
const smooth = (x) => x * x * (3 - 2 * x);
/** A seen arm's `a` from its upper arm `u` and forearm `f` (units, the chest's terms) and its rest (a Calibrate's side, or null: hanging). */
const weightOf = (u, f, rest, s) => {
    s.a[0] = rest ? rest.u[0] : 0; s.a[1] = rest ? rest.u[1] : -1; s.a[2] = rest ? rest.u[2] : 0;
    s.b[0] = rest ? rest.f[0] : 0; s.b[1] = rest ? rest.f[1] : -1; s.b[2] = rest ? rest.f[2] : 0;
    return Math.max(ARM_SEEN, smooth(remap(Math.max(angleDeg(u, s.a), angleDeg(f, s.b)), REST_NEAR_DEG, REST_AWAY_DEG)));
};

/** The scratch armsOf works in: made once per tracker. */
export const makeArmScratch = () => ({
    x: vec(), y: vec(), z: vec(), a: vec(), b: vec(), c: vec(), d: vec(),
    side: { l: { seen: false, hand: -1 }, r: { seen: false, hand: -1 } },
});

/** A direction (camera terms, in `v`) into the chest's (s.x, s.y, s.z), unit, into `o`. */
const toChest = (s, v, o) => { const x = dot(v, s.x), y = dot(v, s.y), z = dot(v, s.z); o[0] = x; o[1] = y; o[2] = z; unit(o); return o; };

/**
 * The chest's axes from Pose's world points into s.x s.y s.z (camera terms); false when the shoulders aren't both seen.
 */
const chestOf = (img, world, s) => {
    if (!visible(img[11]) || !visible(img[12])) return false;
    between(world[12], world[11], s.x); // right shoulder → left: their left
    // (up: the hips' middle to the shoulders'; the hips are often below a webcam's picture, but Pose places them all the same)
    s.a[0] = (world[11].x + world[12].x - world[23].x - world[24].x) / 2;
    s.a[1] = -(world[11].y + world[12].y - world[23].y - world[24].y) / 2;
    s.a[2] = -(world[11].z + world[12].z - world[23].z - world[24].z) / 2;
    if (!unit(s.x) || !unit(s.a)) return false;
    cross(s.x, s.a, s.z);
    if (!unit(s.z)) return false;
    cross(s.z, s.x, s.y);
    return unit(s.y);
};

/** The picture's distance between two points (`aspect`: its width over its height, so it's in heights). */
const imgDist = (p, q, aspect) => Math.hypot((p.x - q.x) * aspect, p.y - q.y);

/**
 * Which hand is which arm's, into s.side[s].hand (an index into `hands`, or -1): by how near each hand's wrist is to each pose wrist in the
 * picture, the pairing that's nearest overall, each within its arm's reach (HAND_REACH of the forearm there, at least HAND_MIN).
 */
const matchHands = (img, hands, aspect, s) => {
    s.side.l.hand = -1; s.side.r.hand = -1;
    const n = hands ? Math.min(2, hands.length) : 0;
    if (!n) return;
    const reach = (side) => Math.max(HAND_MIN, HAND_REACH * imgDist(img[POSE[side].elbow], img[POSE[side].wrist], aspect));
    const dist = (h, side) => (hands[h] && hands[h][0] ? imgDist(hands[h][0], img[POSE[side].wrist], aspect) : Infinity);
    const rl = reach('l'), rr = reach('r');
    if (n === 1) {
        // (The nearer wrist's, or the other's where the nearer can't reach it.)
        const dl = dist(0, 'l'), dr = dist(0, 'r');
        const order = dl <= dr ? [['l', dl, rl], ['r', dr, rr]] : [['r', dr, rr], ['l', dl, rl]];
        const fit = order.find(([, d, r]) => d <= r);
        if (fit) s.side[fit[0]].hand = 0;
        return;
    }
    const a = dist(0, 'l') + dist(1, 'r'), b = dist(0, 'r') + dist(1, 'l');
    const [hl, hr] = a <= b ? [0, 1] : [1, 0];
    if (dist(hl, 'l') <= rl) s.side.l.hand = hl;
    if (dist(hr, 'r') <= rr) s.side.r.hand = hr;
};

/** One finger's bend: the sum of the angles at its knuckle, middle and last joints (degrees), from the hand's world points. */
const bendOf = (w, chain, s) => {
    let sum = 0;
    between(w[chain[0]], w[chain[1]], s.a);
    for (let j = 1; j < 4; j += 1) {
        between(w[chain[j]], w[chain[j + 1]], s.b);
        if (unit(s.a) && unit(s.b)) sum += angleDeg(s.a, s.b);
        s.a[0] = s.b[0]; s.a[1] = s.b[1]; s.a[2] = s.b[2];
    }
    return sum;
};

const put = (out, keys, v) => { out[keys[0]] = v[0]; out[keys[1]] = v[1]; out[keys[2]] = v[2]; };

/**
 * One frame's arms and hands, unfiltered, into `out` (every arm key written; an unseen side's directions left as they were, its flags 0).
 * `pose`: Pose's image points (33: x, y 0..1 across the picture, visibility) and world points (33, metres, MediaPipe's axes), or nulls;
 * `hands`/`handsWorld`: Hand Landmarker's image and world points (arrays of 21 each); `cal`: readArmCalibration's, or null (the arms rest
 * hanging); `aspect`: the picture's width over its height. Returns out.
 */
export const armsOf = (img, world, hands, handsWorld, cal, aspect, out, s) => {
    const chest = !!(img && world && img.length >= 25 && world.length >= 25) && chestOf(img, world, s);
    if (chest) matchHands(img, hands, aspect || 1, s);
    else { s.side.l.hand = -1; s.side.r.hand = -1; }
    for (let i = 0; i < ARM_SIDES.length; i += 1) {
        const side = ARM_SIDES[i], P = POSE[side], k = K[side], st = s.side[side];
        // The arm: seen when its elbow and wrist are visible and inside the picture.
        st.seen = chest && visible(img[P.elbow]) && visible(img[P.wrist]) && inside(img[P.elbow]) && inside(img[P.wrist]);
        if (st.seen) {
            toChest(s, between(world[P.shoulder], world[P.elbow], s.c), s.c);
            toChest(s, between(world[P.elbow], world[P.wrist], s.d), s.d);
            put(out, k.u, s.c); put(out, k.f, s.d);
            out[k.a] = weightOf(s.c, s.d, cal && cal[side], s);
        } else out[k.a] = 0;
        // The hand: its direction (wrist to the middle finger's knuckle), its palm's facing and each finger's curl, from its world points.
        const h = chest && st.hand >= 0 ? handsWorld && handsWorld[st.hand] : null;
        if (h && h.length >= 21) {
            toChest(s, between(h[0], h[9], s.c), s.c);
            put(out, k.h, s.c);
            // (Out of the palm: for their right hand, wrist→index × wrist→little finger; their left's is its mirror.)
            between(h[0], h[5], s.a); between(h[0], h[17], s.b);
            if (side === 'r') cross(s.a, s.b, s.c); else cross(s.b, s.a, s.c);
            if (unit(s.c)) { toChest(s, s.c, s.d); put(out, k.p, s.d); }
            for (let c = 0; c < 5; c += 1) out[k.c[c]] = remap(bendOf(h, FINGERS[c], s), CURL_DEG[c][0], CURL_DEG[c][1]);
            out[k.n] = 1;
        } else out[k.n] = 0;
    }
    return out;
};

/** A Calibrate's arms: where each seen arm rests now (its upper arm and forearm, the chest's terms), JSON-safe; an unseen one rests hanging. */
export const armCalibrationOf = (img, world, aspect) => {
    const s = makeArmScratch(), o = {};
    armsOf(img, world, null, null, null, aspect, o, s);
    const restOf = (side) => (s.side[side].seen ? { u: K[side].u.map((q) => o[q]), f: K[side].f.map((q) => o[q]) } : null);
    return { v: 1, l: restOf('l'), r: restOf('r') };
};
/** A saved arms' Calibrate read back, or null: numbers only, each direction unit or the arm resting hanging. */
export const readArmCalibration = (c) => {
    if (!c || typeof c !== 'object' || c.v !== 1) return null;
    const dir = (d) => {
        if (!Array.isArray(d) || d.length !== 3 || !d.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
        const v = Float64Array.from(d);
        return unit(v) ? Array.from(v) : null;
    };
    const side = (r) => { const u = r && dir(r.u), f = r && dir(r.f); return u && f ? { u, f } : null; };
    return { v: 1, l: side(c.l), r: side(c.r) };
};

/**
 * The tracker's arms: each frame's Pose and Hand Landmarker results made into the arm keys of `out` (the face's frame before it's packed),
 * calibrated by the last Calibrate and filtered. `frame(pose, hands, tSec, aspect, out)`: pose is PoseLandmarkerResult-shaped ({ landmarks,
 * worldLandmarks }, the first person's) or null, hands HandLandmarkerResult-shaped or null. A side unseen starts its filters again.
 */
export const makeArmFrames = ({ filter = true } = {}) => {
    const s = makeArmScratch(), raw = {};
    let cal = null;
    const f = {};
    for (const side of ARM_SIDES) {
        const k = K[side];
        for (const q of [...k.u, ...k.f, ...k.h, ...k.p]) f[q] = oneEuro({ minCutoff: ARM_FILTERS.dir[0], beta: ARM_FILTERS.dir[1], dCutoff: 1 });
        for (const q of k.c) f[q] = oneEuro({ minCutoff: ARM_FILTERS.curl[0], beta: ARM_FILTERS.curl[1], dCutoff: 1 });
        put(raw, k.u, HANG.u); put(raw, k.f, HANG.f); put(raw, k.h, HANG.h); put(raw, k.p, HANG.p[side]);
        for (const q of k.c) raw[q] = 0;
        raw[k.a] = 0; raw[k.n] = 0;
    }
    const held = { ...raw }; // (what an unseen side keeps sending: its last, filtered)
    const filterVec = (keys, t) => {
        for (let j = 0; j < 3; j += 1) s.a[j] = f[keys[j]](raw[keys[j]], t);
        unit(s.a);
        for (let j = 0; j < 3; j += 1) held[keys[j]] = s.a[j];
    };
    const resetKeys = (keys) => { for (let j = 0; j < keys.length; j += 1) if (f[keys[j]]) f[keys[j]].reset(); };
    const copy = (keys) => { for (let j = 0; j < keys.length; j += 1) held[keys[j]] = raw[keys[j]]; };
    const arms = {
        frame(pose, hands, tSec, aspect, out) {
            const img = pose && pose.landmarks && pose.landmarks[0], world = pose && pose.worldLandmarks && pose.worldLandmarks[0];
            armsOf(img || null, world || null, hands && hands.landmarks, hands && hands.worldLandmarks, cal, aspect, raw, s);
            for (let i = 0; i < ARM_SIDES.length; i += 1) {
                const k = K[ARM_SIDES[i]];
                if (s.side[ARM_SIDES[i]].seen) {
                    if (filter) {
                        filterVec(k.u, tSec); filterVec(k.f, tSec);
                        // (Its `a` from where it's drawn, not the raw points: noise of a few degrees near its rest moves a raw one a lot.)
                        for (let j = 0; j < 3; j += 1) { s.c[j] = held[k.u[j]]; s.d[j] = held[k.f[j]]; }
                        raw[k.a] = weightOf(s.c, s.d, cal && cal[ARM_SIDES[i]], s);
                    } else copy(k.arm);
                } else resetKeys(k.arm);
                if (raw[k.n] > 0) {
                    if (filter) {
                        filterVec(k.h, tSec); filterVec(k.p, tSec);
                        for (let c = 0; c < 5; c += 1) held[k.c[c]] = Math.max(0, Math.min(1, f[k.c[c]](raw[k.c[c]], tSec)));
                    } else copy(k.hand);
                } else resetKeys(k.hand);
                held[k.a] = raw[k.a]; held[k.n] = raw[k.n];
                for (let j = 0; j < k.all.length; j += 1) out[k.all[j]] = held[k.all[j]];
            }
            return out;
        },
        /** The arms now taken as resting (returned to save), from a Pose result. */
        calibrate(pose, aspect) {
            const img = pose && pose.landmarks && pose.landmarks[0], world = pose && pose.worldLandmarks && pose.worldLandmarks[0];
            cal = img && world ? armCalibrationOf(img, world, aspect) : { v: 1, l: null, r: null };
            return cal;
        },
        setCalibration(saved) { cal = readArmCalibration(saved); return !!cal; },
        get calibrated() { return !!(cal && (cal.l || cal.r)); },
        /** Which sides were seen in the last frame: { l, r } arms and { l, r } hands (for a preview). */
        seen() { return { arms: { l: s.side.l.seen, r: s.side.r.seen }, hands: { l: s.side.l.hand, r: s.side.r.hand } }; },
        lost() { for (const q of Object.keys(f)) f[q].reset(); },
    };
    return arms;
};
