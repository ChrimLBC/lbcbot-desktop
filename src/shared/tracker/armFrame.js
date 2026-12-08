/**
 * The arms and hands of a tracked frame (HANDOFF-vtuber step 5, VT-10): MediaPipe's Pose Landmarker (33 points) and Hand Landmarker (21 per
 * hand) on one camera frame, made into trackFrame's version-2 arm keys, as VSeeFace's and Warudo's upper-body tracking read theirs: each arm's
 * upper arm and forearm, each hand's direction, its palm's facing and each finger's curl, as the camera sees them with only the chest's lean
 * (toward the camera or away) taken out (VT-11). Kalidokit and XR Animator turn the avatar's hips and spine with the person's and put the arms on
 * relative to them; ours faces the viewer and doesn't turn or lean its body, so what the body does is in the arms: a turn to the side or a tilt
 * as the camera sees it (side-on, an arm reached out to the picture's side is forward of their chest: sent in the chest's terms, as VT-10 did,
 * the avatar drew it at the camera, bent up), a lean as the chest has it (leaning in, which most people at a desk do, a hand to the face is
 * below the shoulders as the camera sees it, and the avatar's head doesn't come down to it). A turn about the camera's left-right axis never
 * moves an arm across the picture, so the lean costs a point nothing.
 *
 * <p>The person's own sides, as the face: the camera's frames aren't mirrored, so their left is the picture's right, +x (MediaPipe's world
 * axes: x to the picture's right, y down, z away from the camera; here y up and z toward the camera). Pose's 11/13/15 are their left shoulder,
 * elbow and wrist. A hand is the arm's whose pose wrist it's nearest in the picture, never by its handedness label (which is the picture's,
 * and turns over with a mirrored camera). The chest (x from their right shoulder to their left, y from the hips' middle to the shoulders', z out
 * of the chest) is what an arm's weight and its Calibrate rest are read in, so a resting arm is at rest however the person stands.
 *
 * <p>An arm is seen when its elbow and wrist are both visible and inside the picture (a webcam's usual view ends at the elbows: a hand in
 * front of the face is still a hand), as Pose is sure of them: its `visibility` and, where the model gives it, its `presence` past ARM_ON for
 * ARM_ON_FRAMES frames running to be seen, past the lower ARM_KEEP to stay seen (VT-15: Pose places an arm out of the picture all the same, a
 * guess at the picture's bottom edge whose `visibility` passed the old 0.5 in one frame of twelve on a head-and-shoulders reel: its elbow's
 * `presence` 0.28 and `visibility` 0.74 at the middle). An elbow is sure either way: Pose sure it's in the picture (`presence`) though it reads
 * it hidden (an arm across the body: `visibility` 0.5-0.7, `presence` 0.95), or sure it sees it (`visibility`) though it's unsure it's in the
 * picture (the elbow at the bottom edge with the hand at the face: `visibility` 0.94, `presence` 0.39, no surer than a guess's). Its `a` fades from 1 to ARM_SEEN as it comes within REST_AWAY_DEG of where a Calibrate found it resting
 * (hanging straight down until then), so a resting arm is the avatar's own; read from its filtered directions, so the tracker's noise near its
 * rest doesn't flicker it. Pure and allocation-free per frame: tools/tracker-unit.js drives
 * it in Node, faceTracker.js on a camera.
 */
import { oneEuro, remap } from './faceFrame.js';
import { ARM_SEEN, ARM_SIDES, armKeysOf, TRACK_HOLD_MS, TRACK_OUT_MS } from '../avatar/trackFrame.js';

/** Pose's points per side (the person's own: 11 is their left shoulder). */
const POSE = { l: { shoulder: 11, elbow: 13, wrist: 15, hip: 23 }, r: { shoulder: 12, elbow: 14, wrist: 16, hip: 24 } };
/** A point counts as visible from this (Pose's `visibility`, 0..1): the shoulders. */
export const SEEN_VIS = 0.5;
/**
 * An arm's elbow and wrist, each: Pose's `visibility` and `presence` (0..1; a model without `presence` is read on `visibility` alone) past one
 * of ARM_ON's pairs for ARM_ON_FRAMES camera frames running before it's seen, and while seen, kept till either falls under all of ARM_KEEP's
 * (hysteresis: an arm at the edge of Pose's sureness doesn't flicker between seen and held). Set on the reels (tools/tracker/fixtures.sh): no
 * guess on the face reel seen, the hand at the face and the arm across the body on the arms reel kept.
 */
const sureOf = (vis, pres) => Object.freeze({ vis, pres });
export const ARM_ON = Object.freeze({ elbow: Object.freeze([sureOf(0.5, 0.7), sureOf(0.65, 0.5), sureOf(0.85, 0.2)]), wrist: Object.freeze([sureOf(0.65, 0.5)]) }),
    ARM_KEEP = Object.freeze({ elbow: Object.freeze([sureOf(0.45, 0.5), sureOf(0.55, 0.3), sureOf(0.8, 0.15)]), wrist: Object.freeze([sureOf(0.45, 0.4)]) }),
    ARM_ON_FRAMES = 3;
/** …and ARM_EDGE (a share of the picture) clear of its edges to be seen; to stay seen, inside it and ARM_KEEP_EDGE clear of its bottom (where
 * the guesses sit; a hand pointing out to a side or the top is still a hand). */
export const ARM_EDGE = 0.03, ARM_KEEP_EDGE = 0.015;
/**
 * The most a sent upper arm or forearm turns in a second (degrees), as VSeeFace's and Warudo's arm tracking cap theirs: a fast wave's forearm
 * (±30° three times a second) turns 570°/s at most; Pose's one-frame misreads (an arm flipped 40-70° for a frame) are cut to a quarter.
 */
export const ARM_MOST_DEG_S = 720;
/** …over the time since the last camera frame, at most this (seconds): a camera that stalls doesn't let an arm jump. */
export const ARM_STEP_MOST_S = 0.1;
/** …and only for an arm the overlay still holds or is easing out (seconds: its TRACK_HOLD_MS then TRACK_OUT_MS): one lost longer comes back as read. */
export const ARM_HELD_S = (TRACK_HOLD_MS + TRACK_OUT_MS) / 1000;
/** An arm within REST_NEAR_DEG of its rest (its upper arm and forearm each) is at rest, `a` 0; past REST_AWAY_DEG, 1; eased between. */
export const REST_NEAR_DEG = 12, REST_AWAY_DEG = 30;
/**
 * A Calibrate takes an arm's rest only while it hangs (VT-25e): its upper arm within REST_HANG_DEG.u of straight down and its forearm within
 * REST_HANG_DEG.f, the chest's terms. One that isn't keeps the default rest (hanging); a saved one that isn't is ignored, never changed. His
 * Calibrate, pressed with the mouse, had his right hand on it as "rest" (80° / 145°). Set from his clips' records: an arm hanging in the picture
 * reads up to 45° / 111° (Pose's world brings a hanging forearm toward the camera), one lowered to the picture's edge 37° / 57°; forearms on
 * the lap (84°) are a rest, a forearm up or an upper arm forward (elbows on the desk) isn't.
 */
export const REST_HANG_DEG = { u: 60, f: 120 };
/**
 * A hand behind the head (VT-19): its elbow seen up beside the head, at least BEHIND_UP shoulder widths above its shoulder in the picture, its
 * wrist hidden (under ARM_KEEP's to start, ARM_ON's to stay) within BEHIND_NEAR of the head's middle (the ears'), and no Hand Landmarker hand
 * there. Its forearm is sent to a wrist BEHIND_BACK_M (metres) behind the head's middle (behindForearm); the arm is seen while it holds, turning at most BEHIND_DEG_S into and out of the guess, and is read again the moment
 * the wrist is sure. Set on Chris's reel (12-07, both hands behind his head: elbows 0.47-0.71 widths up, wrists 0.26-0.49 from the ears'
 * middle at `visibility` 0.28-0.43, no hands found; arms crossed above the head, the nearest other: wrists `visibility` 0.63-0.96, hands found).
 */
export const BEHIND_UP = 0.45, BEHIND_NEAR = 0.5, BEHIND_BACK_M = 0.1, BEHIND_DEG_S = 240;
/**
 * The upper arm's direction across the picture is the picture's (VT-23b, Chris on his own camera, 12-07: "if i try to wave, it loses track of
 * where the arms are"): Pose's world elbow is placed wrong across the picture, most of all with the hands waving in front (his clip, the
 * marked elbows: its upper arm 35° off the picture's there, 11° elsewhere), where Pose's picture elbow is nearer the marks. So the world's
 * upper arm is turned about the camera's line until it points where the picture's does, from the shoulder to the elbow: how far it reaches
 * toward or away from the camera stays the world's. Eased in as the picture's upper arm is ELBOW_READ's from and to of the shoulders' width
 * long (pointed at the camera, its direction across the picture can't be read, and doesn't count for much).
 */
export const ELBOW_READ = Object.freeze([0.05, 0.15]);
/** A hand is an arm's when its wrist is within this of the pose's wrist in the picture: this share of the forearm's length there, at least HAND_MIN. */
export const HAND_REACH = 0.8, HAND_MIN = 0.08;
/**
 * Which hands are hands (VT-20, Chris on his own camera, 12-07: "really struggling to keep track of" the fingers). A hand whose palm (the longer
 * of its length, wrist to middle knuckle, and its width, index to little knuckle, so a palm seen end-on still has its size) is more than HAND_BIG
 * of the shoulders' width in the picture isn't one (his clip: palm length 0.27-0.42 of it, 5th to 95th percentile; a misread 1.04), that width
 * as it would be facing the camera (over the cosine of the chest's turn, at most HAND_TURN_MOST times it: side-on, the shoulders narrow in the
 * picture and the hands don't). Two whose
 * wrists and middle knuckles are each within HAND_SAME of a palm of each other are one hand found twice (his clip: 35 frames, the right hand
 * found twice and drawn on both arms): the first is kept, the other arm's hand held.
 */
export const HAND_BIG = 0.7, HAND_SAME = 0.5, HAND_TURN_MOST = 2.5;
/**
 * A hand keeps its arm (VT-20): of the pairings within reach, the one that keeps a hand within HAND_STEP of the picture's height a frame of where
 * its arm's hand was (up to HAND_GONE_FRAMES frames ago) wins unless the other is HAND_KEEP of a palm nearer Pose's wrists (hands together,
 * Pose's wrists swap places frame to frame: his clip, 90.1-90.6 s). A hand out of its arm's reach is never kept on it (his clip, 27.5 s: a
 * second hand found near his right went on as his left's while his left arm left the picture).
 */
export const HAND_STEP = 0.06, HAND_GONE_FRAMES = 3, HAND_KEEP = 0.5;
/**
 * A hand goes on with its forearm (VT-23b, Chris on his own camera, 12-07: "if i try to wave, it loses track of where the arms are because the
 * fingers go in front of the arms"): waving with his forearms crossed, Pose's wrists slid toward each other's hands and each hand went on the
 * other arm, its fingers pointing back at that arm's elbow (his clip, 26.0, 28.0 and 29.6 s: 115-139° between the elbow to the wrist and the wrist
 * to the middle knuckle in the picture, where a hand on its own arm is within 47° in 95 frames of 100). So a pairing pays HAND_FOLD shoulder
 * widths for each hand folded back on its arm like that (past HAND_FOLD_DEG's from, all past its to, eased), read only where the elbow is sure,
 * the forearm is at least HAND_FOLD_READ of the shoulders' width in the picture and the hand at least HAND_FOLD_READ of its palm, and leant on
 * less as the hand points along the camera's line (its world wrist to middle knuckle's share along it, HAND_FOLD_Z's from, none past its to,
 * eased): a fist punched at the camera has its knuckle anywhere about its wrist in the picture (his clip, 43-54 s: 0.75-0.96 along the line;
 * the waving hands 0.05-0.61). A hand that goes on with a forearm (within HAND_FOLD_DEG's from, read in full), its wrist along Pose's
 * forearm (within HAND_FORE_DEG from the elbow, that forearm at least half HAND_FOLD_READ long), is in that arm's reach to HAND_FORE shoulder
 * widths from its elbow, however short Pose has the forearm (28.0 s: Pose's wrist half way up the forearm); a hand within an arm's own reach
 * goes there first.
 */
export const HAND_FOLD = 1, HAND_FOLD_DEG = Object.freeze([100, 130]), HAND_FOLD_READ = 0.35, HAND_FOLD_Z = Object.freeze([0.5, 0.7]), HAND_FORE = 1.25, HAND_FORE_DEG = 30;
/**
 * Each finger's bend (the sum of its joints' bends, degrees) read as open and as curled: thumb, then index to little finger. The thumb's two
 * joints past its base bend less than a finger's three.
 */
export const CURL_DEG = [[25, 95], [40, 220], [40, 220], [40, 220], [40, 220]];
/**
 * A hand pointed at the camera (VT-23; Chris's clip at 87-88.4 s, a fist with the knuckles to the camera, its index read half open): Hand
 * Landmarker's world points flatten what's along the camera's line, and the index, the finger a fist curls least, reads straighter than it
 * is. So the index is read in the picture as well, by how far its tip reaches from the wrist over how far its knuckle does (CURL_REACH's open
 * and curled, the curl between), leaned on by how much the hand points at the camera (its wrist to middle knuckle's share along the camera's
 * line, CURL_FACE's from and to, eased), so nothing steps. The picture only ever curls it further, and no further than the hand's other
 * fingers read curled in the picture too: an open hand pointed at the camera had its index alone read short in the picture (86.2 s), its
 * other fingers long, where a fist's are all short. Set on his clip: the 87 s fist 0.86-0.98 along the camera's line, every other fist 0.13-0.28,
 * the points to 0.87; the index's reach in the fist 0.4-1.23, in the points 1.46 up. Its limit: a point at the camera with the knuckles on
 * (81.5 s) reads its index short in the picture as well, and the world points half curl it there too: read more curled than before.
 */
export const CURL_FACE = Object.freeze([0.8, 0.9]), CURL_REACH = Object.freeze([1.45, 1.05]);
/** The index knuckle's reach from the wrist in the picture over the palm's width there, from and to: shorter, too near end-on to read (VT-23's fist 0.28 up). */
export const CURL_KNUCKLE = Object.freeze([0.1, 0.2]);
/**
 * One finger out and the other three curled (past these curls) is a point, whichever finger Hand Landmarker gave it (VT-11): side-on and small,
 * a pointing hand's fingers are end-on to the camera, and it read the index curled and the little finger out. The index takes the open one's curl.
 */
export const LONE_OPEN = 0.3, LONE_SHUT = 0.6;
/**
 * Each finger's curl as sent (VT-20), the way VSeeFace's and Warudo's finger tracking steady theirs: the median of its last CURL_READS reads (one
 * frame's misread gone: his clip, the middle three fingers 0.7, 0.1, 0.6 with the hands together), filtered (ARM_FILTERS.curl), then held still
 * within a band that's CURL_BAND.still wide (thumb, fingers) once the filtered curl has kept within it of its own slow average (over CURL_SLOW_S)
 * for CURL_STILL_S, and CURL_BAND.move while it moves; the band eases between the two at CURL_BAND_S a second, so the curl never steps. What's
 * sent turns at most CURL_MOST_S (a curl, 0..1) a second: a fist made in an eighth of a second still closes.
 * Set on Chris's clip: holding, his fingers read 1.3-1.9° a frame apart at the median (his thumb 6°, 5th-95th), a curl of 0.01-0.03 (thumb 0.09).
 */
export const CURL_READS = 5, CURL_BAND = Object.freeze({ still: Object.freeze([0.09, 0.06, 0.06, 0.06, 0.06]), move: 0.02 }), CURL_SLOW_S = 0.3, CURL_STILL_S = 0.25,
    CURL_BAND_S = 0.5, CURL_MOST_S = 8;
/**
 * A finger out of the picture (any of its joints within FINGER_EDGE of the edge or past it: Hand Landmarker guesses at it, and on his clip read
 * hands leaving the bottom edge as fists) is held where it was, and after CURL_HIDE_S eased to CURL_RELAXED (thumb, fingers) at CURL_RELAX_S a
 * second; a hand found with it out starts it there. A hand lost for no longer than the overlay holds it (ARM_HELD_S) comes back from where it was.
 */
export const FINGER_EDGE = 0.01, CURL_HIDE_S = 0.5, CURL_RELAXED = Object.freeze([0.2, 0.3, 0.3, 0.3, 0.3]), CURL_RELAX_S = 0.6;
/** …only side-on (the chest turned TURN_NEAR_DEG or more: facing the camera, the fingers read as they are), and held till that finger or another
 * passes LONE_HOLD, so a hand near the thresholds doesn't flicker between a point and the hand as read. */
export const LONE_HOLD = 0.45;
/**
 * How much of the chest's turn stays in what's sent (VT-11): none to TURN_NEAR_DEG (the chest's own terms, as VT-10 sent), all past
 * TURN_AWAY_DEG (the camera's, leant as the chest is), eased between.
 * The avatar doesn't turn its body (Kalidokit and XR Animator turn the avatar's spine with the person's), so a person side-on has their arms
 * sent as the picture has them, or an arm reached across the picture is drawn at the camera; a small turn is taken off, as in VT-10, so arms
 * crossed or held in front of a chest a little turned or tilted stay in front of the avatar's.
 */
export const TURN_NEAR_DEG = 15, TURN_AWAY_DEG = 30;
/** Hand Landmarker's chains, thumb to little finger: [base, knuckle, middle joint, last joint, tip]; 0 is the wrist. */
const FINGERS = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [0, 9, 10, 11, 12], [0, 13, 14, 15, 16], [0, 17, 18, 19, 20]];
/** The arm keys' filters, One Euro [minCutoff Hz, beta]: the directions steadier than the face's lean (VT-15: 1.5, 1.0 had the drawn wrist shaking 0.84% of the height at p95 holding still; 1.0, 0.5 has 0.64%, and a wave keeps 95% of its swing), the fingers quicker. */
export const ARM_FILTERS = { dir: [1.0, 0.5], curl: [2.5, 1.5] };

/**
 * VT-25e (h11, Chris's call 12-07, "ship it so I can try"): an upper arm's or forearm's way filtered as a whole, handed over: at rest slow
 * (minCutoff Hz); once what's read is past enterDeg from what it sends, quick (moveCutoff Hz) till its turn speed (rad/s, filtered at
 * dCutoff Hz) has stayed under exitSp for exitS s. Unfed past gapS, it starts again as read. VT-25d's screening on his PC's clip 1 (drawn,
 * AvatarSample_A): lag 2.35 to 1.34 frames, steadiness at rest 1.79 to 2.52. ARM_FILTERS.vec null: the per-part One Euro (dir) as before.
 */
ARM_FILTERS.vec = { minCutoff: 0.5, enterDeg: 8, moveCutoff: 6, dCutoff: 4, exitSp: 1.5, exitS: 0.25 };
export const dirFilterOf = ({ minCutoff = 0.5, enterDeg = 8, moveCutoff = 6, dCutoff = 4, exitSp = 1.5, exitS = 0.25, gapS = 0.5 } = {}) => {
    const x = [0, 0, 0], vel = [0, 0, 0], enter = 2 * Math.sin((enterDeg * Math.PI) / 360);
    let on = false, last = 0, move = false, slowFor = 0;
    const al = (c, dt) => 1 / (1 + 1 / (2 * Math.PI * c * dt));
    const f = (v, t) => {
        if (!on || !(t - last <= gapS)) { x[0] = v[0]; x[1] = v[1]; x[2] = v[2]; vel.fill(0); last = t; on = true; move = false; slowFor = 0; return v; }
        const dt = t - last;
        if (dt > 0) {
            last = t;
            const ad = al(dCutoff, dt);
            for (let j = 0; j < 3; j += 1) vel[j] += ad * ((v[j] - x[j]) / dt - vel[j]);
            if (!move) {
                if (Math.hypot(v[0] - x[0], v[1] - x[1], v[2] - x[2]) > enter) { move = true; slowFor = 0; }
            } else {
                slowFor = Math.hypot(vel[0], vel[1], vel[2]) < exitSp ? slowFor + dt : 0;
                if (slowFor >= exitS) move = false;
            }
            const a = al(move ? moveCutoff : minCutoff, dt);
            for (let j = 0; j < 3; j += 1) x[j] += a * (v[j] - x[j]);
        }
        v[0] = x[0]; v[1] = x[1]; v[2] = x[2];
        return v;
    };
    f.reset = () => { on = false; move = false; slowFor = 0; };
    return f;
};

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
/** Whether Pose is sure of a point past one of `ths` ({ vis, pres } each): a point without the one or the other is read on what it has. */
const sure = (p, ths) => {
    if (!p) return false;
    for (let i = 0; i < ths.length; i += 1) {
        if ((p.visibility === undefined || p.visibility >= ths[i].vis) && (p.presence === undefined || p.presence >= ths[i].pres)) return true;
    }
    return false;
};
const inside = (p, m = 0) => !!p && p.x >= m && p.x <= 1 - m && p.y >= m && p.y <= 1 - m;
const smooth = (x) => x * x * (3 - 2 * x);
/** A seen arm's `a` from its upper arm `u` and forearm `f` (units, the chest's terms) and its rest (a Calibrate's side, or null: hanging). */
const weightOf = (u, f, rest, s) => {
    s.a[0] = rest ? rest.u[0] : 0; s.a[1] = rest ? rest.u[1] : -1; s.a[2] = rest ? rest.u[2] : 0;
    s.b[0] = rest ? rest.f[0] : 0; s.b[1] = rest ? rest.f[1] : -1; s.b[2] = rest ? rest.f[2] : 0;
    return Math.max(ARM_SEEN, smooth(remap(Math.max(angleDeg(u, s.a), angleDeg(f, s.b)), REST_NEAR_DEG, REST_AWAY_DEG)));
};

/** Whether a Calibrate's side ({ u, f }: units, the chest's terms) hangs: REST_HANG_DEG's note. */
export const restHangs = (r) => !!r && !!r.u && !!r.f && angleDeg(r.u, HANG.u) <= REST_HANG_DEG.u && angleDeg(r.f, HANG.f) <= REST_HANG_DEG.f;

const sideScratch = () => ({ seen: false, run: 0, hand: -1, lone: -1, behind: false, u: vec(), f: vec(), lx: 0, ly: 0, ago: Infinity, hid: 0 });
/** The scratch armsOf works in: made once per tracker. */
export const makeArmScratch = () => ({
    x: vec(), y: vec(), z: vec(), a: vec(), b: vec(), c: vec(), d: vec(),
    // (The camera's axes leant as the chest is: what's sent is in these. `turn`: the chest's turn, degrees, filtered over time `t` (seconds) where
    // a tracker gives one (makeArmFrames), else as read.)
    hx: vec(), hy: vec(), hz: vec(), turn: 0, t: null, turnF: oneEuro({ minCutoff: ARM_FILTERS.dir[0], beta: ARM_FILTERS.dir[1], dCutoff: 1 }),
    // (Per side: the arm's upper arm and forearm in the chest's terms, for its weight and a Calibrate.)
    // (`behind`: the hand's taken as behind the head, BEHIND_UP's note.)
    // (`lx`, `ly`: where its hand's wrist was in the picture `ago` frames ago (HAND_STEP's note); `hid`: its fingers out of the picture, a bit each.)
    side: { l: sideScratch(), r: sideScratch() },
    // (A hand's fold on a forearm as matchHands reads it: HAND_FOLD's note.)
    fold: { read: 0, deg: 0 },
    // (How many frames running an arm passes ARM_ON before it's seen: a tracker's ARM_ON_FRAMES (makeArmFrames); one for a Calibrate's one frame.)
    onFrames: 1,
});

/** A direction (camera terms, in `v`) into the chest's (s.x, s.y, s.z), unit, into `o` (`v` itself is fine). */
const toChest = (s, v, o) => { const x = dot(v, s.x), y = dot(v, s.y), z = dot(v, s.z); o[0] = x; o[1] = y; o[2] = z; unit(o); return o; };
/** …into the camera's leant as the chest is (s.hx, s.hy, s.hz): what's sent. */
const toSent = (s, v, o) => { const x = dot(v, s.hx), y = dot(v, s.hy), z = dot(v, s.hz); o[0] = x; o[1] = y; o[2] = z; unit(o); return o; };

/** The sent axes (s.hx s.hy s.hz) turned `k` (0..1) of the way to the chest's (s.x s.y s.z), about the axis of the one turn between them. */
const towardChest = (s, k) => {
    const x = s.x, y = s.y, z = s.z, hx = s.hx, hy = s.hy, hz = s.hz, n = s.a;
    // (R takes the chest's axes to the sent: R = hx xᵀ + hy yᵀ + hz zᵀ; its angle from its trace, its axis from its skew part.)
    const tr = hx[0] * x[0] + hy[0] * y[0] + hz[0] * z[0] + hx[1] * x[1] + hy[1] * y[1] + hz[1] * z[1] + hx[2] * x[2] + hy[2] * y[2] + hz[2] * z[2];
    n[0] = hx[2] * x[1] + hy[2] * y[1] + hz[2] * z[1] - (hx[1] * x[2] + hy[1] * y[2] + hz[1] * z[2]);
    n[1] = hx[0] * x[2] + hy[0] * y[2] + hz[0] * z[2] - (hx[2] * x[0] + hy[2] * y[0] + hz[2] * z[0]);
    n[2] = hx[1] * x[0] + hy[1] * y[0] + hz[1] * z[0] - (hx[0] * x[1] + hy[0] * y[1] + hz[0] * z[1]);
    const angle = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * (1 - k);
    const by = unit(n) && angle > 1e-6, c = Math.cos(angle), sn = Math.sin(angle);
    turnInto(x, hx, n, by, c, sn, s.b); turnInto(y, hy, n, by, c, sn, s.b); turnInto(z, hz, n, by, c, sn, s.b);
};
/** `v` turned about the unit `n` by the angle whose cosine and sine are c, sn (Rodrigues), into `o`; `v` as it is when `by` is false. */
const turnInto = (v, o, n, by, c, sn, t) => {
    if (!by) { o[0] = v[0]; o[1] = v[1]; o[2] = v[2]; return; }
    cross(n, v, t);
    const nv = dot(n, v) * (1 - c);
    for (let j = 0; j < 3; j += 1) o[j] = v[j] * c + t[j] * sn + n[j] * nv;
};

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
    if (!unit(s.y)) return false;
    // (Its lean toward the camera: its up as the camera sees it from the side; the camera's axes turned by it about their left-right. Side-on, a
    // lean is across the picture, and none of it is taken here.)
    const ly = Math.hypot(s.y[1], s.y[2]), sp = ly > 1e-6 ? s.y[2] / ly : 0, cp = ly > 1e-6 ? s.y[1] / ly : 1;
    s.hx[0] = 1; s.hx[1] = 0; s.hx[2] = 0;
    s.hy[0] = 0; s.hy[1] = cp; s.hy[2] = sp;
    s.hz[0] = 0; s.hz[1] = -sp; s.hz[2] = cp;
    // (A turn under TURN_AWAY_DEG: the axes sent part way back to the chest's own, all the way under TURN_NEAR_DEG, by the one turn between them.)
    // (The turn filtered where there's a clock: read raw, its jitter would move the arms by up to three times as much within the blend.)
    const read = Math.abs(Math.atan2(s.z[0], s.z[2]));
    s.turn = ((s.t === null ? read : s.turnF(read, s.t)) * 180) / Math.PI;
    if (s.turn < TURN_AWAY_DEG) towardChest(s, 1 - smooth(remap(s.turn, TURN_NEAR_DEG, TURN_AWAY_DEG)));
    return true;
};

/** The picture's distance between two points (`aspect`: its width over its height, so it's in heights). */
const imgDist = (p, q, aspect) => Math.hypot((p.x - q.x) * aspect, p.y - q.y);

/** A finger's curl as the picture has it (CURL_REACH's note): how far its tip reaches from the wrist over how far its knuckle does. */
const reachOf = (h, c, aspect) => {
    const knuckle = imgDist(h[0], h[FINGERS[c][1]], aspect);
    return knuckle > 1e-6 ? remap(imgDist(h[0], h[FINGERS[c][4]], aspect) / knuckle, CURL_REACH[0], CURL_REACH[1]) : 0;
};
/** The shoulders' width in the picture (heights), as it would be facing the camera (HAND_BIG's note). */
const shouldersOf = (img, aspect, s) => imgDist(img[11], img[12], aspect) * Math.min(HAND_TURN_MOST, 1 / Math.max(1e-6, Math.cos((s.turn * Math.PI) / 180)));
/** The upper arm `v` (camera terms) turned about the camera's line toward the picture's, shoulder `sh` to elbow `e` (ELBOW_READ's note). In place. */
const toPicture = (sh, e, aspect, sw, v) => {
    const px = (e.x - sh.x) * aspect, py = sh.y - e.y, pl = Math.hypot(px, py), q = Math.hypot(v[0], v[1]);
    const k = sw > 1e-6 ? smooth(remap(pl / sw, ELBOW_READ[0], ELBOW_READ[1])) : 0;
    if (!(k > 0) || !(q > 1e-9)) return v;
    // (Turned by k of the angle between them, so it turns as evenly as k grows.)
    const x = v[0] / q, y = v[1] / q, a = Math.atan2(x * py - y * px, x * px + y * py) * k, c = Math.cos(a), sn = Math.sin(a);
    v[0] = (x * c - y * sn) * q; v[1] = (x * sn + y * c) * q;
    return v;
};
const FORE_COS = Math.cos((HAND_FORE_DEG * Math.PI) / 180);
/** A hand's palm in the picture (heights): the longer of its length and its width (HAND_BIG's note). */
const palmOf = (h, aspect) => Math.max(imgDist(h[0], h[9], aspect), imgDist(h[5], h[17], aspect));

/**
 * Which hand is which arm's, into s.side[s].hand (an index into `hands`, or -1): by how near each hand's wrist is to each pose wrist in the
 * picture, the pairing that's nearest overall, each within its arm's reach (HAND_REACH of the forearm there, at least HAND_MIN); a hand too big
 * for the shoulders, or found twice, isn't one (HAND_BIG's note), a hand keeps its arm (HAND_STEP's note) and goes on with its forearm
 * (HAND_FOLD's note; `world`: Hand Landmarker's world points, for how much each hand points at the camera).
 */
const matchHands = (img, hands, world, aspect, s) => {
    const L = s.side.l, R = s.side.r;
    L.hand = -1; R.hand = -1;
    const n = hands ? Math.min(2, hands.length) : 0;
    if (!n) return;
    const sw = shouldersOf(img, aspect, s);
    const ok = (i) => !!hands[i] && hands[i].length >= 21 && !(palmOf(hands[i], aspect) > HAND_BIG * sw);
    let a = ok(0) ? 0 : -1, b = n > 1 && ok(1) ? 1 : -1;
    if (a < 0) { a = b; b = -1; }
    if (a < 0) return;
    if (b >= 0) {
        const same = HAND_SAME * Math.min(palmOf(hands[a], aspect), palmOf(hands[b], aspect));
        if (imgDist(hands[a][0], hands[b][0], aspect) <= same && imgDist(hands[a][9], hands[b][9], aspect) <= same) b = -1;
    }
    const reach = (side) => Math.max(HAND_MIN, HAND_REACH * imgDist(img[POSE[side].elbow], img[POSE[side].wrist], aspect));
    const dist = (h, side) => imgDist(hands[h][0], img[POSE[side].wrist], aspect);
    // (How far hand h is from where side's hand was: -1 if it had none lately, Infinity past HAND_STEP a frame since.)
    const moved = (h, side) => {
        const st = s.side[side];
        if (!(st.ago <= HAND_GONE_FRAMES)) return -1;
        const d = Math.hypot((hands[h][0].x - st.lx) * aspect, hands[h][0].y - st.ly);
        return d <= HAND_STEP * (st.ago + 1) ? d : Infinity;
    };
    // (How far a pairing moves the hands from where they were: Infinity if it isn't a hand going on, or there were none.)
    const goesOn = (hl, hr) => {
        const ml = hl < 0 ? -1 : moved(hl, 'l'), mr = hr < 0 ? -1 : moved(hr, 'r');
        return ml < 0 && mr < 0 ? Infinity : Math.max(0, ml) + Math.max(0, mr);
    };
    // (How much hand h's direction in the picture can be read, 0..1 (HAND_FOLD_Z's note), and how far it's folded back on side's forearm there
    // (degrees), into fr: false where it can't be read at all.)
    const fr = s.fold;
    const folded = (h, side) => {
        const e = img[POSE[side].elbow], w = hands[h][0], k = hands[h][9], hw = world && world[h];
        if (!hw || hw.length < 21 || !inside(e, ARM_EDGE) || !sure(e, ARM_KEEP.elbow)) return false;
        const zx = hw[9].x - hw[0].x, zy = hw[9].y - hw[0].y, zz = hw[9].z - hw[0].z, zl = Math.hypot(zx, zy, zz);
        fr.read = zl > 1e-9 ? smooth(remap(Math.abs(zz) / zl, HAND_FOLD_Z[1], HAND_FOLD_Z[0])) : 0;
        const fx = (w.x - e.x) * aspect, fy = w.y - e.y, hx = (k.x - w.x) * aspect, hy = k.y - w.y, fl = Math.hypot(fx, fy), hl = Math.hypot(hx, hy);
        if (!(fr.read > 0) || !(fl >= HAND_FOLD_READ * sw) || !(hl >= HAND_FOLD_READ * palmOf(hands[h], aspect))) return false;
        fr.deg = Math.acos(Math.max(-1, Math.min(1, (fx * hx + fy * hy) / (fl * hl)))) * (180 / Math.PI);
        return true;
    };
    const fold = (h, side) => (folded(h, side) ? HAND_FOLD * sw * fr.read * smooth(remap(fr.deg, HAND_FOLD_DEG[0], HAND_FOLD_DEG[1])) : 0);
    const fits = (h, side) => dist(h, side) <= reach(side);
    // (Hand h on along side's forearm, past its reach: HAND_FOLD's note.)
    const along = (h, side) => {
        const e = img[POSE[side].elbow], pw = img[POSE[side].wrist], w = hands[h][0];
        const px = (pw.x - e.x) * aspect, py = pw.y - e.y, pl = Math.hypot(px, py), qx = (w.x - e.x) * aspect, qy = w.y - e.y, ql = Math.hypot(qx, qy);
        if (!(pl >= 0.5 * HAND_FOLD_READ * sw) || !(ql > 1e-9) || !(ql <= HAND_FORE * sw)) return false;
        if (!((px * qx + py * qy) / (pl * ql) >= FORE_COS)) return false;
        return folded(h, side) && fr.read === 1 && fr.deg <= HAND_FOLD_DEG[0];
    };
    if (b < 0) {
        // (The nearer wrist's, the one it was on unless the other's is HAND_KEEP of a palm nearer; or the other's where the nearer can't take it.)
        const gl = goesOn(a, -1), gr = goesOn(-1, a), m = HAND_KEEP * palmOf(hands[a], aspect);
        const dl = dist(a, 'l') + fold(a, 'l') - (gl < gr ? m : 0), dr = dist(a, 'r') + fold(a, 'r') - (gr < gl ? m : 0);
        const first = dl <= dr ? 'l' : 'r', second = first === 'l' ? 'r' : 'l';
        if (fits(a, first)) s.side[first].hand = a; else if (fits(a, second)) s.side[second].hand = a;
        else if (along(a, first)) s.side[first].hand = a; else if (along(a, second)) s.side[second].hand = a;
        return;
    }
    const m = HAND_KEEP * Math.min(palmOf(hands[a], aspect), palmOf(hands[b], aspect)), gab = goesOn(a, b), gba = goesOn(b, a);
    const ab = dist(a, 'l') + dist(b, 'r') + fold(a, 'l') + fold(b, 'r') - (gab < gba ? m : 0), ba = dist(a, 'r') + dist(b, 'l') + fold(a, 'r') + fold(b, 'l') - (gba < gab ? m : 0);
    const [hl, hr] = ab <= ba ? [a, b] : [b, a];
    if (fits(hl, 'l') || along(hl, 'l')) L.hand = hl;
    if (fits(hr, 'r') || along(hr, 'r')) R.hand = hr;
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

const clampTo = (x, most) => (x > most ? most : x < -most ? -most : x);
/**
 * Each side's fingers as sent (CURL_BAND's and FINGER_EDGE's notes), per finger: `o` sent, `band` its still band now, `slow` the filtered curl's
 * slow average, `quiet` how long (seconds) it's kept within the still band of that, `hid` how long it's been out of the picture, `reads` its
 * last CURL_READS reads (`mn` how many; `sort` their median's scratch), `t` when the hand was last seen (seconds), or null.
 */
const makeFingers = () => ({ o: new Float64Array(5), band: new Float64Array(5), slow: new Float64Array(5), quiet: new Float64Array(5), hid: new Float64Array(5),
    reads: new Float64Array(5 * CURL_READS), mn: new Uint8Array(5), sort: new Float64Array(CURL_READS), t: null });
/** Finger c's curl to send from its read `x0` (`out`: it's out of the picture; `fresh`: the hand's new or back after ARM_HELD_S; `dt` seconds
 * since the last frame; `filt` its One Euro). */
const fingerCurl = (F, c, x0, out, fresh, dt, t, filt) => {
    if (out) {
        F.mn[c] = 0;
        if (fresh) { F.o[c] = CURL_RELAXED[c]; F.hid[c] = CURL_HIDE_S; F.band[c] = CURL_BAND.move; F.quiet[c] = 0; return F.o[c]; }
        F.hid[c] += dt;
        if (F.hid[c] > CURL_HIDE_S) F.o[c] += clampTo(CURL_RELAXED[c] - F.o[c], CURL_RELAX_S * dt);
        return F.o[c];
    }
    F.hid[c] = 0;
    // (The median of its last CURL_READS reads, or of as many as it has.)
    const R = F.reads, at = c * CURL_READS;
    if (fresh) F.mn[c] = 0; // (a hand new or back after a long loss: none of its old reads)
    for (let j = CURL_READS - 1; j > 0; j -= 1) R[at + j] = R[at + j - 1];
    R[at] = x0;
    if (F.mn[c] < CURL_READS) F.mn[c] += 1;
    const n = F.mn[c], q = F.sort;
    for (let j = 0; j < n; j += 1) { const v = R[at + j]; let k = j; while (k > 0 && q[k - 1] > v) { q[k] = q[k - 1]; k -= 1; } q[k] = v; }
    const m = n % 2 ? q[n >> 1] : (q[(n >> 1) - 1] + q[n >> 1]) / 2;
    const x = Math.max(0, Math.min(1, filt(m, t)));
    if (fresh) { F.o[c] = x; F.slow[c] = x; F.band[c] = CURL_BAND.move; F.quiet[c] = 0; return x; }
    F.slow[c] += (x - F.slow[c]) * Math.min(1, dt / CURL_SLOW_S);
    F.quiet[c] = Math.abs(x - F.slow[c]) > CURL_BAND.still[c] ? 0 : F.quiet[c] + dt;
    const bd = F.band[c];
    let goal = F.o[c];
    if (x > goal + bd) goal = x - bd; else if (x < goal - bd) goal = x + bd;
    F.band[c] += clampTo((F.quiet[c] >= CURL_STILL_S ? CURL_BAND.still[c] : CURL_BAND.move) - bd, CURL_BAND_S * dt);
    F.o[c] += clampTo(goal - F.o[c], CURL_MOST_S * dt);
    return F.o[c];
};

const put = (out, keys, v) => { out[keys[0]] = v[0]; out[keys[1]] = v[1]; out[keys[2]] = v[2]; };
/** `v` (a unit) turned back toward the unit at `from`'s `keys` so it's no more than `most` radians from it, in their plane. In place; `t` scratch. */
const limitTurn = (from, keys, v, most, t) => {
    t[0] = from[keys[0]]; t[1] = from[keys[1]]; t[2] = from[keys[2]];
    const c = Math.max(-1, Math.min(1, dot(t, v))), angle = Math.acos(c);
    if (!(angle > most)) return v;
    // (Along the great circle from t to v: t cos(most) + w sin(most), w the unit square to t toward v; opposite, any square way.)
    for (let j = 0; j < 3; j += 1) v[j] -= c * t[j];
    if (!unit(v)) { v[0] = -t[1]; v[1] = t[0]; v[2] = 0; if (!unit(v)) { v[0] = 0; v[1] = -t[2]; v[2] = t[1]; unit(v); } }
    const cm = Math.cos(most), sm = Math.sin(most);
    for (let j = 0; j < 3; j += 1) v[j] = t[j] * cm + v[j] * sm;
    unit(v);
    return v;
};

/** Whether side P's hand is behind the head (BEHIND_UP's note; `was`: it was last frame, read on the looser bounds), from Pose's image points. */
const behindHead = (img, P, aspect, was) => {
    const e = img[P.elbow], w = img[P.wrist], sh = img[P.shoulder], ea = img[7], eb = img[8];
    if (!w || !sh || !ea || !eb || !inside(e, ARM_EDGE) || !sure(e, was ? ARM_KEEP.elbow : ARM_ON.elbow) || sure(w, was ? ARM_ON.wrist : ARM_KEEP.wrist)) return false;
    const sw = imgDist(img[11], img[12], aspect);
    if (!(sw > 1e-3)) return false;
    const near = Math.hypot((w.x - (ea.x + eb.x) / 2) * aspect, w.y - (ea.y + eb.y) / 2) / sw;
    return (sh.y - e.y) / sw >= BEHIND_UP * (was ? 0.85 : 1) && near <= BEHIND_NEAR * (was ? 1.25 : 1);
};

/**
 * Side P's forearm to a hand behind the head (camera terms, into s.d): to the wrist where the picture shows it beside the ears' middle (Pose's
 * world places a hidden wrist above the elbow where the picture has it below), BEHIND_BACK_M behind them.
 */
const behindForearm = (img, world, P, aspect, s) => {
    const ea = img[7], eb = img[8], w = img[P.wrist], A = world[11], B = world[12];
    // (Metres per picture height, at the shoulders.)
    const k = Math.hypot(A.x - B.x, A.y - B.y, A.z - B.z) / imgDist(img[11], img[12], aspect);
    between(world[P.elbow], world[7], s.a); between(world[P.elbow], world[8], s.b);
    s.d[0] = (s.a[0] + s.b[0]) / 2 + (w.x - (ea.x + eb.x) / 2) * aspect * k;
    s.d[1] = (s.a[1] + s.b[1]) / 2 - (w.y - (ea.y + eb.y) / 2) * k;
    s.d[2] = (s.a[2] + s.b[2]) / 2 - BEHIND_BACK_M;
    return s.d;
};

/**
 * One frame's arms and hands, unfiltered, into `out` (every arm key written; an unseen side's directions left as they were, its flags 0).
 * `pose`: Pose's image points (33: x, y 0..1 across the picture, visibility) and world points (33, metres, MediaPipe's axes), or nulls;
 * `hands`/`handsWorld`: Hand Landmarker's image and world points (arrays of 21 each); `cal`: readArmCalibration's, or null (the arms rest
 * hanging); `aspect`: the picture's width over its height. Returns out.
 */
export const armsOf = (img, world, hands, handsWorld, cal, aspect, out, s) => {
    const chest = !!(img && world && img.length >= 25 && world.length >= 25) && chestOf(img, world, s);
    if (chest) matchHands(img, hands, handsWorld, aspect || 1, s);
    else { s.side.l.hand = -1; s.side.r.hand = -1; }
    for (let i = 0; i < ARM_SIDES.length; i += 1) {
        const st = s.side[ARM_SIDES[i]], hi = st.hand >= 0 ? hands[st.hand] : null;
        st.hid = 0;
        if (!hi) { st.ago += 1; continue; }
        st.lx = hi[0].x; st.ly = hi[0].y; st.ago = 0;
        for (let c = 0; c < 5; c += 1) for (let j = 1; j < 5; j += 1) if (!inside(hi[FINGERS[c][j]], FINGER_EDGE)) { st.hid |= 1 << c; break; }
    }
    for (let i = 0; i < ARM_SIDES.length; i += 1) {
        const side = ARM_SIDES[i], P = POSE[side], k = K[side], st = s.side[side];
        // The arm: seen when its elbow and wrist are inside the picture and Pose is sure of them (ARM_ON's note).
        const e = img && img[P.elbow], w = img && img[P.wrist];
        const on = chest && inside(e, ARM_EDGE) && inside(w, ARM_EDGE) && sure(e, ARM_ON.elbow) && sure(w, ARM_ON.wrist);
        st.run = on ? st.run + 1 : 0;
        // (A hand behind the head keeps its arm seen; leaving that, the arm's seen at once if its wrist is now sure: BEHIND_UP's note.)
        const was = st.behind;
        st.behind = chest && st.hand < 0 && behindHead(img, P, aspect || 1, was);
        if (st.behind) st.seen = true;
        else if (was) st.seen = on;
        else st.seen = st.seen ? chest && inside(e) && inside(w) && e.y <= 1 - ARM_KEEP_EDGE && w.y <= 1 - ARM_KEEP_EDGE && sure(e, ARM_KEEP.elbow) && sure(w, ARM_KEEP.wrist) : st.run >= s.onFrames;
        if (st.seen) {
            // (Sent as the camera sees them, leant as the chest is; weighed against the rest in the chest's own terms.)
            between(world[P.shoulder], world[P.elbow], s.c);
            toPicture(img[P.shoulder], e, aspect || 1, shouldersOf(img, aspect || 1, s), s.c);
            if (st.behind) behindForearm(img, world, P, aspect || 1, s); else between(world[P.elbow], world[P.wrist], s.d);
            toChest(s, s.c, st.u); toChest(s, s.d, st.f);
            put(out, k.u, toSent(s, s.c, s.c)); put(out, k.f, toSent(s, s.d, s.d));
            out[k.a] = weightOf(st.u, st.f, cal && cal[side], s);
        } else out[k.a] = 0;
        // The hand: its direction (wrist to the middle finger's knuckle), its palm's facing and each finger's curl, from its world points (Hand
        // Landmarker's are the camera's axes about the hand's middle).
        const h = chest && st.hand >= 0 ? handsWorld && handsWorld[st.hand] : null;
        if (h && h.length >= 21) {
            between(h[0], h[9], s.c);
            // (How much it points at the camera: CURL_FACE's note.)
            const along = unit(s.c), face = along ? smooth(remap(Math.abs(s.c[2]), CURL_FACE[0], CURL_FACE[1])) : 0;
            if (along) put(out, k.h, toSent(s, s.c, s.c));
            // (Out of the palm: for their right hand, wrist→index × wrist→little finger; their left's is its mirror.)
            between(h[0], h[5], s.a); between(h[0], h[17], s.b);
            if (side === 'r') cross(s.a, s.b, s.c); else cross(s.b, s.a, s.c);
            if (unit(s.c)) put(out, k.p, toSent(s, s.c, s.c));
            for (let c = 0; c < 5; c += 1) out[k.c[c]] = remap(bendOf(h, FINGERS[c], s), CURL_DEG[c][0], CURL_DEG[c][1]);
            // (One finger out, side-on: the index; LONE_HOLD's note.)
            if (st.lone > 1) {
                let keep = s.turn >= TURN_NEAR_DEG && out[k.c[st.lone]] < LONE_HOLD;
                for (let c = 1; c < 5; c += 1) if (c !== st.lone && out[k.c[c]] < LONE_HOLD) keep = false;
                if (!keep) st.lone = -1;
            }
            if (st.lone < 0 && s.turn >= TURN_NEAR_DEG) {
                let open = -1, shut = 0;
                for (let c = 1; c < 5; c += 1) { if (out[k.c[c]] < LONE_OPEN) open = open < 0 ? c : 5; else if (out[k.c[c]] > LONE_SHUT) shut += 1; }
                if (open > 1 && open < 5 && shut === 3) st.lone = open;
            }
            if (st.lone > 1) {
                const x = out[k.c[1]]; out[k.c[1]] = out[k.c[st.lone]]; out[k.c[st.lone]] = x;
                const hi = (st.hid >> 1) & 1, hl = (st.hid >> st.lone) & 1;
                st.hid = (st.hid & ~((1 << 1) | (1 << st.lone))) | (hl << 1) | (hi << st.lone);
            } else if (face > 0 && !(st.hid & 0b11110) && inside(hands[st.hand][0], FINGER_EDGE)) {
                // (Pointed at the camera, the index as the picture has it too, CURL_FACE's note; not where a lone finger was swapped, nor with a
                // finger or the wrist out of the picture, and faded where its knuckle is too near the wrist in the picture to read.)
                const pic = hands[st.hand], a = aspect || 1;
                const seen = smooth(remap(imgDist(pic[0], pic[5], a) / Math.max(1e-6, imgDist(pic[5], pic[17], a)), CURL_KNUCKLE[0], CURL_KNUCKLE[1]));
                let others = 0;
                for (let c = 2; c < 5; c += 1) others = Math.max(others, reachOf(pic, c, a));
                out[k.c[1]] += Math.max(0, Math.min(reachOf(pic, 1, a), others) - out[k.c[1]]) * face * seen;
            }
            out[k.n] = 1;
        } else { out[k.n] = 0; st.lone = -1; }
    }
    return out;
};

/**
 * A Calibrate's arms: where each seen arm rests now (its upper arm and forearm, the chest's terms), JSON-safe; an unseen one rests hanging.
 * `seen` ({ l, r }, or null): the sides a tracker sees now, read on ARM_KEEP as its frames are (an arm it follows isn't dropped for one
 * frame short of ARM_ON); the others on ARM_ON.
 */
export const armCalibrationOf = (img, world, aspect, seen = null) => {
    const s = makeArmScratch(), o = {};
    if (seen) { s.side.l.seen = !!seen.l; s.side.r.seen = !!seen.r; }
    armsOf(img, world, null, null, null, aspect, o, s);
    const restOf = (side) => (s.side[side].seen ? { u: Array.from(s.side[side].u), f: Array.from(s.side[side].f) } : null);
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
 * worldLandmarks }, the first person's) or null, hands HandLandmarkerResult-shaped or null. A side unseen keeps its filters (a One Euro starts
 * again by itself after half a second unfed: an arm lost for a frame or two comes back from where it was, not in one jump to the raw read), and
 * what it sends turns no faster than ARM_MOST_DEG_S.
 */
export const makeArmFrames = ({ filter = true } = {}) => {
    const s = makeArmScratch(), raw = {};
    s.onFrames = ARM_ON_FRAMES;
    // (The last frame's time, seconds: what's sent turns at most ARM_MOST_DEG_S over the time since, at most ARM_STEP_MOST_S of it; an arm
    // back after a frame or two lost was held where it was on the overlay meanwhile, so it turns from there no faster than a frame's worth.)
    let lastT = null;
    let cal = null;
    // (Which sides the last Calibrate, or the saved one given, had not hanging: left resting hanging, REST_HANG_DEG's note.)
    const notHanging = { l: false, r: false };
    const hangingOnly = (c) => {
        for (const side of ARM_SIDES) {
            notHanging[side] = !!(c && c[side]) && !restHangs(c[side]);
            if (notHanging[side]) c[side] = null;
        }
        return c;
    };
    // (When each side was last seen, seconds: one lost longer than ARM_HELD_S comes back as read, not turned from where it was lost (the
    // overlay has eased it to rest meanwhile, and its filters have started again).)
    const seenT = { l: null, r: null };
    // (Whether each side's hand was behind the head last frame.)
    const wasBehind = { l: false, r: false };
    // (Each side's fingers: makeFingers' note.)
    const fin = { l: makeFingers(), r: makeFingers() };
    const f = {};
    // (Each arm's upper arm and forearm in the chest's own terms, filtered, for its weight against its rest alone.)
    const fw = {};
    for (const side of ARM_SIDES) {
        const k = K[side];
        fw[side] = [0, 1, 2, 3, 4, 5].map(() => oneEuro({ minCutoff: ARM_FILTERS.dir[0], beta: ARM_FILTERS.dir[1], dCutoff: 1 }));
        for (const q of [...k.u, ...k.f, ...k.h, ...k.p]) f[q] = oneEuro({ minCutoff: ARM_FILTERS.dir[0], beta: ARM_FILTERS.dir[1], dCutoff: 1 });
        for (const q of k.c) f[q] = oneEuro({ minCutoff: ARM_FILTERS.curl[0], beta: ARM_FILTERS.curl[1], dCutoff: 1 });
        put(raw, k.u, HANG.u); put(raw, k.f, HANG.f); put(raw, k.h, HANG.h); put(raw, k.p, HANG.p[side]);
        for (const q of k.c) raw[q] = 0;
        raw[k.a] = 0; raw[k.n] = 0;
    }
    const fv = ARM_FILTERS.vec ? { l: { u: dirFilterOf(ARM_FILTERS.vec), f: dirFilterOf(ARM_FILTERS.vec) }, r: { u: dirFilterOf(ARM_FILTERS.vec), f: dirFilterOf(ARM_FILTERS.vec) } } : null;
    const held = { ...raw }; // (what an unseen side keeps sending: its last, filtered)
    // (`most`: the most it may turn from what was last sent, radians, or none.)
    const filterVec = (keys, t, most, vf) => {
        if (vf) { for (let j = 0; j < 3; j += 1) s.a[j] = raw[keys[j]]; vf(s.a, t); } else for (let j = 0; j < 3; j += 1) s.a[j] = f[keys[j]](raw[keys[j]], t);
        unit(s.a);
        if (most > 0) limitTurn(held, keys, s.a, most, s.b);
        for (let j = 0; j < 3; j += 1) held[keys[j]] = s.a[j];
    };
    const resetKeys = (keys) => { for (let j = 0; j < keys.length; j += 1) if (f[keys[j]]) f[keys[j]].reset(); };
    const copy = (keys) => { for (let j = 0; j < keys.length; j += 1) held[keys[j]] = raw[keys[j]]; };
    const arms = {
        frame(pose, hands, tSec, aspect, out) {
            const img = pose && pose.landmarks && pose.landmarks[0], world = pose && pose.worldLandmarks && pose.worldLandmarks[0];
            s.t = filter ? tSec : null;
            armsOf(img || null, world || null, hands && hands.landmarks, hands && hands.worldLandmarks, cal, aspect, raw, s);
            for (let i = 0; i < ARM_SIDES.length; i += 1) {
                const k = K[ARM_SIDES[i]];
                if (s.side[ARM_SIDES[i]].seen) {
                    if (filter) {
                        const back = seenT[ARM_SIDES[i]], fresh = back === null || tSec - back > ARM_HELD_S;
                        // (Into, while and out of a hand behind the head, slower: BEHIND_UP's note.)
                        const st = s.side[ARM_SIDES[i]], turn = st.behind || wasBehind[ARM_SIDES[i]] ? BEHIND_DEG_S : ARM_MOST_DEG_S;
                        wasBehind[ARM_SIDES[i]] = st.behind;
                        const dt = lastT === null || fresh ? 0 : tSec - lastT, most = dt > 0 ? ((turn * Math.PI) / 180) * Math.min(dt, ARM_STEP_MOST_S) : 0;
                        seenT[ARM_SIDES[i]] = tSec;
                        filterVec(k.u, tSec, most, fv && fv[ARM_SIDES[i]].u); filterVec(k.f, tSec, most, fv && fv[ARM_SIDES[i]].f);
                        // (Its `a` from the arm filtered, not the raw points: noise of a few degrees near its rest moves a raw one a lot; in the
                        // chest's own terms, as its rest is, filtered there (VT-11: a chest's turn into what's sent isn't taken for a move).)
                        const w = fw[ARM_SIDES[i]];
                        for (let j = 0; j < 3; j += 1) { s.c[j] = w[j](st.u[j], tSec); s.d[j] = w[3 + j](st.f[j], tSec); }
                        unit(s.c); unit(s.d);
                        raw[k.a] = weightOf(s.c, s.d, cal && cal[ARM_SIDES[i]], s);
                    } else copy(k.arm);
                }
                if (raw[k.n] > 0) {
                    if (filter) {
                        // (A hand lost no longer than the overlay holds it goes on from where it was, its filters too (a One Euro starts again
                        // by itself after half a second unfed); one lost longer, or new, starts again as read.)
                        const F = fin[ARM_SIDES[i]], fresh = F.t === null || tSec - F.t > ARM_HELD_S, hid = s.side[ARM_SIDES[i]].hid;
                        const dt = fresh || lastT === null ? 0 : Math.min(Math.max(0, tSec - lastT), ARM_STEP_MOST_S);
                        if (fresh) resetKeys(k.hand);
                        F.t = tSec;
                        filterVec(k.h, tSec); filterVec(k.p, tSec);
                        for (let c = 0; c < 5; c += 1) held[k.c[c]] = fingerCurl(F, c, raw[k.c[c]], (hid >> c) & 1, fresh, dt, tSec, f[k.c[c]]);
                    } else copy(k.hand);
                }
                held[k.a] = raw[k.a]; held[k.n] = raw[k.n];
                for (let j = 0; j < k.all.length; j += 1) out[k.all[j]] = held[k.all[j]];
            }
            lastT = filter ? tSec : null;
            return out;
        },
        /** The arms now taken as resting (returned to save), from a Pose result: an arm seen not hanging rests hanging (none saved). */
        calibrate(pose, aspect) {
            const img = pose && pose.landmarks && pose.landmarks[0], world = pose && pose.worldLandmarks && pose.worldLandmarks[0];
            cal = hangingOnly(img && world ? armCalibrationOf(img, world, aspect, { l: s.side.l.seen, r: s.side.r.seen }) : { v: 1, l: null, r: null });
            return cal;
        },
        /** A saved Calibrate used (read afresh: the saved object isn't changed), a side not hanging ignored. */
        setCalibration(saved) { cal = hangingOnly(readArmCalibration(saved)); return !!cal; },
        get calibrated() { return !!(cal && (cal.l || cal.r)); },
        /** { l, r }: the sides the last Calibrate, or the saved one given, had not hanging (each resting hanging instead). */
        notHanging() { return { l: notHanging.l, r: notHanging.r }; },
        /** Which sides were seen in the last frame: { l, r } arms and { l, r } hands (for a preview). */
        seen() { return { arms: { l: s.side.l.seen, r: s.side.r.seen }, hands: { l: s.side.l.hand, r: s.side.r.hand } }; },
        lost() {
            for (const q of Object.keys(f)) f[q].reset();
            if (fv) for (const side of ARM_SIDES) { fv[side].u.reset(); fv[side].f.reset(); }
            for (const side of ARM_SIDES) { for (const g of fw[side]) g.reset(); s.side[side].seen = false; s.side[side].run = 0; s.side[side].behind = false; s.side[side].ago = Infinity; wasBehind[side] = false; }
            lastT = null; seenT.l = null; seenT.r = null; fin.l.t = null; fin.r.t = null;
            s.turnF.reset();
        },
    };
    return arms;
};
