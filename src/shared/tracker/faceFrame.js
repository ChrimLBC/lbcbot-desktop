/**
 * The face tracker's maths (HANDOFF-vtuber step 4, VT-8): a camera's face, as MediaPipe's Face Landmarker reads it (its 52 ARKit blendshapes
 * and its facial transformation matrix), made into the small frame an overlay's avatar follows (util/avatar/trackFrame).
 *
 * <p>How, as VTuber apps do it:
 * - The head's turn from the matrix (Euler YXZ: yaw, then pitch, then roll), relative to one Calibrate: a neutral face looking at the
 *   screen (VSeeFace's and Warudo's Calibrate). Its lean from the matrix's place, relative to the same.
 * - Each blendshape relative to its own neutral, then through an input range (Warudo's per-blendshape "threshold and sensitivity": the
 *   input range read as 0..1), then folded into the VRM presets a model without "perfect sync" shapes has, as VSeeFace's and Warudo's
 *   VRM fallbacks do: eyeBlink to each eye's blink, eyeLook* to the gaze (eye bones or the look shapes), and the mouth's shape to the five
 *   vowels: open (jawOpen) for A, rounded (mouthFunnel, mouthPucker) for O and U, wide (mouthStretch, mouthSmile) for I and E, split by
 *   how open it is.
 * - No moods from the camera (VT-9), as VSeeFace leaves its expressions to hotkeys unless its expression detection is trained, and VTube Studio
 *   and Warudo play theirs from hotkeys: the desktop app's hotkeys set them. Talking moves the mouth's corners (MediaPipe's mouthSmile reads
 *   0.2 to 0.45 through plain speech on the recorded face), and a VRM's happy and relaxed shut its eyes (a VRoid's: ^ ^ and > <), so moods read
 *   from the mouth shut the avatar's eyes while the person's were open. Asked for (`moods: 'smile'`, off by default): a held, clear smile from the
 *   Calibrate's rest reads happy, and nothing else does.
 * - Every number then through a One Euro filter (Casiez, Roussel and Vogel, CHI 2012): smooth when still, quick when it moves.
 *
 * <p>Pure: no DOM, no MediaPipe (util/tracker/faceTracker runs it on a video). The tracker never enters the overlay's bundle: only
 * util/avatar/trackFrame does.
 */
import { packTrack } from '../avatar/trackFrame.js';

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x || 0);
const clampTo = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x || 0);
/** `x` through the input range [lo, hi], read as 0..1 (Warudo's threshold and sensitivity). */
export const remap = (x, lo, hi) => clamp01((x - lo) / (hi - lo));
const DEG = 180 / Math.PI;

// ---- The One Euro filter ----

/**
 * A One Euro filter (Casiez, Roussel and Vogel, CHI 2012): a low-pass whose cutoff rises with the speed, so a still value holds still and a
 * moving one doesn't lag. `minCutoff` (Hz) the jitter it takes out at rest, `beta` how fast the cutoff rises with speed (per unit/s),
 * `dCutoff` (Hz) the speed's own smoothing. A gap longer than `gapS` starts it again where the value is.
 * @returns (value, tSec) => the value filtered; `.reset()`
 */
export const oneEuro = ({ minCutoff = 1, beta = 0, dCutoff = 1, gapS = 0.5 } = {}) => {
    let x = null, dx = 0, last = null;
    const alpha = (cutoff, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
    const f = (value, t) => {
        if (x === null || last === null || !(t - last <= gapS)) { x = value; dx = 0; last = t; return x; }
        const dt = t - last;
        if (!(dt > 0)) return x;
        last = t;
        dx += alpha(dCutoff, dt) * ((value - x) / dt - dx);
        x += alpha(minCutoff + beta * Math.abs(dx), dt) * (value - x);
        return x;
    };
    f.reset = () => { x = null; dx = 0; last = null; };
    return f;
};

// ---- The head, from the matrix ----

/** 3×3 rotation (row-major, 9) of a 4×4 column-major matrix, its scale divided out. */
export const rotationOf = (m, out = new Array(9)) => {
    const sx = Math.hypot(m[0], m[1], m[2]) || 1, sy = Math.hypot(m[4], m[5], m[6]) || 1, sz = Math.hypot(m[8], m[9], m[10]) || 1;
    out[0] = m[0] / sx; out[1] = m[4] / sy; out[2] = m[8] / sz;
    out[3] = m[1] / sx; out[4] = m[5] / sy; out[5] = m[9] / sz;
    out[6] = m[2] / sx; out[7] = m[6] / sy; out[8] = m[10] / sz;
    return out;
};
/** bᵀ · a for 3×3 row-major rotations: `a` relative to `b`, in `b`'s own axes. */
export const relativeTo = (a, b, out = new Array(9)) => {
    // (bᵀ·a: a in b's own axes, as a bone's turn is read from its bind pose. A head's turn from its rest: with the camera off to the side, a nod
    // stays a nod, about the head's own axis.)
    for (let r = 0; r < 3; r += 1) for (let c = 0; c < 3; c += 1) out[r * 3 + c] = b[r] * a[c] + b[3 + r] * a[3 + c] + b[6 + r] * a[6 + c];
    return out;
};
/**
 * The head's turn in degrees, in the person's own terms, from a rotation in the camera's axes (MediaPipe's: x to the picture's right, which is
 * the person's left; y up; z toward the camera), as Euler YXZ: `hy` + turned to their left, `hp` + looking up, `hr` + the top of the head
 * to their left.
 */
export const turnOf = (R, out = {}) => {
    out.hy = Math.atan2(R[2], R[8]) * DEG;
    out.hp = -Math.asin(clampTo(-R[5], -1, 1)) * DEG;
    out.hr = -Math.atan2(R[3], R[4]) * DEG;
    return out;
};
/** A column-major 4×4 from a turn in the person's terms (degrees) and a place (cm): the inverse of turnOf, for checks and calibration. */
export const matrixOf = ({ hy = 0, hp = 0, hr = 0 } = {}, [tx, ty, tz] = [0, 0, -50]) => {
    const y = hy / DEG, x = -hp / DEG, z = -hr / DEG;
    const cy = Math.cos(y), sy = Math.sin(y), cx = Math.cos(x), sx = Math.sin(x), cz = Math.cos(z), sz = Math.sin(z);
    // R = Ry · Rx · Rz (row-major)
    const R = [cy * cz + sy * sx * sz, -cy * sz + sy * sx * cz, sy * cx,
        cx * sz, cx * cz, -sx,
        -sy * cz + cy * sx * sz, sy * sz + cy * sx * cz, cy * cx];
    return [R[0], R[3], R[6], 0, R[1], R[4], R[7], 0, R[2], R[5], R[8], 0, tx, ty, tz, 1];
};

// ---- The face, from the blendshapes ----

/** The 52 ARKit blendshapes MediaPipe names (its categoryName), the ones this reads. */
export const SHAPES = ['_neutral', 'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight', 'cheekPuff', 'cheekSquintLeft',
    'cheekSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft',
    'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight', 'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight', 'jawForward', 'jawLeft',
    'jawOpen', 'jawRight', 'mouthClose', 'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft', 'mouthFrownRight', 'mouthFunnel', 'mouthLeft',
    'mouthLowerDownLeft', 'mouthLowerDownRight', 'mouthPressLeft', 'mouthPressRight', 'mouthPucker', 'mouthRight', 'mouthRollLower', 'mouthRollUpper',
    'mouthShrugLower', 'mouthShrugUpper', 'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight', 'mouthUpperUpLeft',
    'mouthUpperUpRight', 'noseSneerLeft', 'noseSneerRight'];
/** The gaze's shapes: not taken relative to their neutral one by one (the gaze is, as a whole). */
const GAZE = new Set(['eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight']);
/** How far the eyes' shapes go for a full look (their scores at the eye's corner, about): a gaze of 1. */
const GAZE_FULL = 0.6;

/**
 * An eye's blink score (from its rest) read as open up to BLINK_OPEN and shut from BLINK_SHUT, less BLINK_DOWN of a look down: fitted on the
 * recorded face (tools/tracker-check.js), where each of its blinks (14 in 25 s) reads shut and nothing else does.
 */
export const BLINK_OPEN = 0.15, BLINK_SHUT = 0.45, BLINK_DOWN = 0.1;
/**
 * The mouth's opening (VT-15): jawOpen less mouthClose, each from the Calibrate's rest, read as shut to MOUTH_SHUT and open all the way at
 * the person's widest, then through MOUTH_CURVE (a power under 1, an ease-out) so the openings of plain talk show, as VTube Studio's mouth
 * calibration reads a mouth between its owner's shut and widest. The widest is learned as they talk: MOUTH_WIDEST at first, then the widest
 * held MOUTH_WIDEST_FRAMES frames running (a syllable's peak, not one frame's noise), never past MOUTH_WIDEST_MOST (a yawn doesn't shrink
 * talk to nothing). Before (VT-8) it was 0.04..0.5 straight: talk (0.05 to 0.2 on most faces) read 0.02 to 0.35, its corners then read as
 * `ih` (barely open on a VRoid), and the avatar's mouth only opened for a mouth opened wide.
 */
export const MOUTH_SHUT = 0.015, MOUTH_WIDEST = 0.3, MOUTH_WIDEST_MOST = 0.6, MOUTH_CURVE = 0.6, MOUTH_WIDEST_FRAMES = 3;
/** How open the avatar's mouth is (0..1) for an opening `gap` (jawOpen less mouthClose, from rest) and the person's `widest`. */
export const mouthOpenOf = (gap, widest = MOUTH_WIDEST) => Math.pow(mouthShareOf(gap, widest), MOUTH_CURVE);
/** …before the curve: how far from shut to their widest it is (what the vowels' mix reads, as the person's mouth is). */
export const mouthShareOf = (gap, widest = MOUTH_WIDEST) => remap(gap, MOUTH_SHUT, Math.max(MOUTH_SHUT + 0.05, widest));
/**
 * The lips' own gap (VT-15): the inner lips' middle (Face Landmarker's 13 to 14) over the face's height (10 to 152), read as shut to LIP_SHUT and
 * open all the way at the person's widest (LIP_WIDEST at first, learned as MOUTH_WIDEST is, never past LIP_WIDEST_MOST). MediaPipe's jawOpen
 * reads a mouth opened by the jaw; much of plain talk opens the lips with the jaw near still, and it read those as shut (the reel's second face
 * at 7.3 to 7.9 s: the lips 0.06 to 0.08 apart, jawOpen under 0.01). The mouth is as open as the more open of the two. Shut lips' inner points
 * meet, but some rest parted: a Calibrate takes the gap at rest (up to LIP_REST_MOST) and reads shut to LIP_REST_ABOVE past it.
 */
export const LIP_SHUT = 0.02, LIP_WIDEST = 0.15, LIP_WIDEST_MOST = 0.35, LIP_REST_MOST = 0.04, LIP_REST_ABOVE = 0.01;
/** The lips' gap from Face Landmarker's points (x, y 0..1 across the picture; `aspect` its width over its height), or null. */
export const lipGapOf = (lm, aspect = 1) => {
    if (!lm || lm.length < 153) return null;
    const d = (a, b) => Math.hypot((lm[a].x - lm[b].x) * aspect, lm[a].y - lm[b].y), h = d(10, 152);
    return h > 1e-6 && Number.isFinite(h) ? d(13, 14) / h : null;
};
/** How far each vowel's shape opens a mouth: util/avatar/speak3d's OPENNESS (the overlay's own; tools/tracker-unit.js keeps them the same). */
export const VOWEL_OPEN = { aa: 1, ih: 0.45, ou: 0.5, ee: 0.55, oh: 0.8 };
/** A shape relative to its neutral one: what's left of its range above where it rests, 0..1. */
const fromRest = (v, rest) => (rest > 0 && rest < 0.95 ? clamp01((v - rest) / (1 - rest)) : clamp01(v));
const avg = (a, b) => (a + b) / 2;

/**
 * One face in the person's own terms (unfiltered, uncalibrated where `cal` is null) from MediaPipe's `shapes` (name → score) and `matrix`
 * (4×4 column-major, cm), into `out`. `cal`: a Calibrate's (calibrationOf).
 */
export const faceOf = (shapes, matrix, cal, out = {}, scratch = {}) => {
    const s = (name) => {
        const v = shapes[name] || 0;
        return cal && !GAZE.has(name) ? fromRest(v, cal.shapes[name] || 0) : clamp01(v);
    };
    // The head.
    const R = rotationOf(matrix, scratch.R || (scratch.R = new Array(9)));
    turnOf(cal ? relativeTo(R, cal.rot, scratch.rel || (scratch.rel = new Array(9))) : R, out);
    // The lean: from where it rested, in the head's axes at rest when calibrated, as its turn is (a lean to the side stays one, not toward the camera).
    const t0 = cal ? cal.t : [0, 0, 0], r0 = cal ? cal.rot : null;
    const dx = matrix[12] - t0[0], dy = matrix[13] - t0[1], dz = matrix[14] - t0[2];
    const lx = r0 ? r0[0] * dx + r0[3] * dy + r0[6] * dz : dx, ly = r0 ? r0[1] * dx + r0[4] * dy + r0[7] * dz : dy, lz = r0 ? r0[2] * dx + r0[5] * dy + r0[8] * dz : dz;
    out.lx = clampTo(lx / 10, -1, 1); out.ly = clampTo(ly / 10, -1, 1); out.lz = clampTo(lz / 10, -1, 1);
    // The gaze (the subject's own left eye is "Left"; out = toward its own side): + to their left, + up.
    const gx = avg((shapes.eyeLookOutLeft || 0) - (shapes.eyeLookInLeft || 0), (shapes.eyeLookInRight || 0) - (shapes.eyeLookOutRight || 0)) / GAZE_FULL;
    const gy = avg((shapes.eyeLookUpLeft || 0) - (shapes.eyeLookDownLeft || 0), (shapes.eyeLookUpRight || 0) - (shapes.eyeLookDownRight || 0)) / GAZE_FULL;
    out.ex = clampTo(gx - (cal ? cal.ex : 0), -1, 1); out.ey = clampTo(gy - (cal ? cal.ey : 0), -1, 1);
    // The blinks: shut by under half the lid's score (MediaPipe's scores for a full blink peak about 0.5 above an open eye's); looking down
    // lowers the lids too, so a little of that is taken off first (a little only: MediaPipe reads a blink as a look down as well).
    const down = Math.max(0, -out.ey);
    out.bl = remap(s('eyeBlinkLeft') - BLINK_DOWN * down, BLINK_OPEN, BLINK_SHUT);
    out.br = remap(s('eyeBlinkRight') - BLINK_DOWN * down, BLINK_OPEN, BLINK_SHUT);
    // The mouth: how open (MOUTH_SHUT's note: `scratch.widest`, the person's widest, is makeFaceFrames'), how rounded, how wide.
    // (`scratch.lip`: the lips' gap, LIP_SHUT's note, or null where there are no points.)
    const jaw = s('jawOpen'), gap = Math.max(0, jaw - s('mouthClose')), lip = typeof scratch.lip === 'number' ? scratch.lip : null;
    const lipShut = Math.max(LIP_SHUT, cal && cal.lip > 0 ? cal.lip + LIP_REST_ABOVE : 0);
    const lipShare = lip === null ? 0 : remap(lip, lipShut, Math.max(lipShut + 0.03, scratch.widestLip || LIP_WIDEST));
    const share = Math.max(mouthShareOf(gap, scratch.widest || MOUTH_WIDEST), lipShare), open = Math.pow(share, MOUTH_CURVE);
    out.gap = gap; out.lip = lip === null ? 0 : lip;
    const funnel = remap(s('mouthFunnel'), 0.08, 0.45), pucker = remap(s('mouthPucker'), 0.12, 0.6), round = Math.max(funnel, pucker);
    const smile = avg(s('mouthSmileLeft'), s('mouthSmileRight')), stretch = avg(s('mouthStretchLeft'), s('mouthStretchRight'));
    const wide = remap(Math.max(stretch, smile * 0.7), 0.08, 0.45) * (1 - round);
    out.mo = open;
    // (Which shape, from the mouth as it is (`share`, no curve): wide with a little jaw is I, wide and open E.)
    let aa = share * (1 - round) * (1 - 0.6 * wide), oh = funnel * clamp01(0.3 + share), ou = pucker * (1 - 0.5 * funnel) * (1 - 0.5 * share);
    let ih = wide * clamp01(jaw / 0.12) * (1 - share), ee = wide * share;
    // (The strongest kept, the rest by how near they come to it: two at once at most, as a mouth makes one sound at a time.)
    const most = Math.max(aa, ih, ou, ee, oh);
    if (most > 0) { aa *= aa / most; ih *= ih / most; ou *= ou / most; ee *= ee / most; oh *= oh / most; }
    const total = aa + ih + ou + ee + oh;
    if (total > 1) { aa /= total; ih /= total; ou /= total; ee /= total; oh /= total; }
    // (Then as open as the person's: the shapes' own opening (VOWEL_OPEN's) brought to `open`, together still no more than 1. A VRM's mouth is
    // only its vowels: without this, a mouth a little open and wide at the corners was a faint `ih`, and the avatar's barely moved.)
    const shown = aa * VOWEL_OPEN.aa + ih * VOWEL_OPEN.ih + ou * VOWEL_OPEN.ou + ee * VOWEL_OPEN.ee + oh * VOWEL_OPEN.oh, sum = aa + ih + ou + ee + oh;
    if (shown > 1e-6) { const k = Math.min(open / shown, 1 / sum); aa *= k; ih *= k; ou *= k; ee *= k; oh *= k; }
    out.aa = aa; out.ih = ih; out.ou = ou; out.ee = ee; out.oh = oh;
    // The brows.
    const up = avg(s('browInnerUp'), avg(s('browOuterUpLeft'), s('browOuterUpRight'))), down2 = avg(s('browDownLeft'), s('browDownRight'));
    out.bu = remap(up, 0.1, 0.6); out.bd = remap(down2, 0.1, 0.5);
    // The smile, from its rest: what `moods: 'smile'` reads (makeFaceFrames), held. No mood is read from one face: they're set by hand.
    out.smile = smile;
    out.ha = 0; out.an = 0; out.sa = 0; out.re = 0; out.su = 0;
    return out;
};

/**
 * A Calibrate: the face now taken as neutral (looking at the screen): its turn, its place, its gaze, each shape's rest and the lips' gap at rest
 * (`lip`, lipGapOf's, or null: none). JSON-safe, saved per machine.
 */
export const calibrationOf = (shapes, matrix, lip = null) => {
    const R = rotationOf(matrix);
    const raw = faceOf(shapes, matrix, null);
    const rest = {};
    for (const n of SHAPES) if (!GAZE.has(n) && shapes[n] > 0) rest[n] = Math.min(0.9, shapes[n]);
    const lipRest = typeof lip === 'number' && Number.isFinite(lip) ? clampTo(lip, 0, LIP_REST_MOST) : 0;
    return { v: 1, rot: R, t: [matrix[12], matrix[13], matrix[14]], ex: raw.ex, ey: raw.ey, shapes: rest, lip: lipRest };
};
/** A saved Calibrate read back, or null: numbers only, each in range. */
export const readCalibration = (c) => {
    if (!c || typeof c !== 'object' || c.v !== 1 || !Array.isArray(c.rot) || c.rot.length !== 9 || !Array.isArray(c.t) || c.t.length !== 3) return null;
    const num = (x, lo, hi) => (typeof x === 'number' && Number.isFinite(x) ? clampTo(x, lo, hi) : 0);
    const shapes = {};
    for (const n of SHAPES) if (c.shapes && typeof c.shapes[n] === 'number') shapes[n] = num(c.shapes[n], 0, 0.9);
    return { v: 1, rot: c.rot.map((x) => num(x, -1, 1)), t: c.t.map((x) => num(x, -500, 500)), ex: num(c.ex, -1, 1), ey: num(c.ey, -1, 1), shapes, lip: num(c.lip, 0, LIP_REST_MOST) };
};

// ---- The frames ----

/** Each number's One Euro filter: [minCutoff Hz, beta]. The head's in degrees; the blinks and the mouth quick. */
export const FILTERS = {
    hy: [1.2, 0.05], hp: [1.2, 0.05], hr: [1.2, 0.05],
    lx: [1.0, 0.5], ly: [1.0, 0.5], lz: [1.0, 0.5],
    ex: [2.0, 0.6], ey: [2.0, 0.6],
    bl: [5.0, 3.0], br: [5.0, 3.0],
    mo: [3.0, 1.5], aa: [3.0, 1.5], ih: [3.0, 1.5], ou: [3.0, 1.5], ee: [3.0, 1.5], oh: [3.0, 1.5],
    bu: [2.0, 1.0], bd: [2.0, 1.0],
    ha: [1.5, 1.0], an: [1.5, 1.0], sa: [1.5, 1.0], re: [1.5, 1.0], su: [1.5, 1.0],
};

/**
 * `moods: 'smile'`: a smile (from the Calibrate's rest) past SMILE_ON held SMILE_HOLD_S reads happy, until it's been under SMILE_OFF for
 * SMILE_LET_GO_S. Fitted on the recorded face: its held smiles (0.7 to 0.9) read, its plain talk (0.2 to 0.45, a flicker past 0.6 for a syllable)
 * never does. A smile while talking (the corners past 0.6 throughout) still reads happy: it's a smile.
 */
export const SMILE_ON = 0.6, SMILE_OFF = 0.4, SMILE_HOLD_S = 0.5, SMILE_LET_GO_S = 0.15;
/** The camera's moods: none (the default: they're set by hotkeys), or 'smile' (a held, clear smile reads happy). */
export const MOOD_MODES = ['none', 'smile'];

/**
 * The least a mood is sent at, after its filter: under it, none. A VRM's own face can say a mood stops its blinks or its mouth at any weight
 * (VRM 1.0's overrideBlink "block", as VRoid's smile does: its eyes are already shut), so the filter's tail after a smile (a few hundredths
 * for a second) would hold the blinks; this is VTube Studio's dead zone on an input.
 */
export const MOOD_FLOOR = 0.05;
const MOOD_KEYS = ['ha', 'an', 'sa', 're', 'su'];

/**
 * The tracker's frames: each face it reads (`shapes`, `matrix`, at `tSec`) made into a frame to send (packTrack's: version 1, clamped, rounded),
 * calibrated by the last Calibrate and filtered. `calibrate(shapes, matrix)` takes this face as neutral (and returns it, to save);
 * `setCalibration(saved)` uses a saved one; `lost()` forgets the filters' state (the next face starts where it is). `moods`: MOOD_MODES'
 * (`setMoods` changes it): the frame's moods are 0 unless a held smile reads happy.
 */
export const makeFaceFrames = ({ filter = true, moods = 'none' } = {}) => {
    let cal = null, mode = MOOD_MODES.includes(moods) ? moods : 'none', heldS = 0, lowS = 0, happy = false, lastT = null, was = 'low';
    const f = {}, raw = {}, scratch = { widest: MOUTH_WIDEST, widestLip: LIP_WIDEST, lip: null };
    for (const [k, [minCutoff, beta]] of Object.entries(FILTERS)) f[k] = oneEuro({ minCutoff, beta, dCutoff: 1 });
    // (The last gaps of the jaw and the lips, for the person's widest: MOUTH_WIDEST's note. Kept through a face lost: it's the same person; a
    // Calibrate starts them again, so a yawn learned as the widest is let go.)
    const gaps = new Float64Array(MOUTH_WIDEST_FRAMES), lips = new Float64Array(MOUTH_WIDEST_FRAMES);
    let gapAt = 0;
    // (The smile's state and the moods' filters: a mood let go is gone at once, not faded over the next frames.)
    const letGo = () => { heldS = 0; lowS = 0; happy = false; lastT = null; was = 'low'; for (const k of MOOD_KEYS) if (f[k]) f[k].reset(); };
    const forgetWidest = () => { scratch.widest = MOUTH_WIDEST; scratch.widestLip = LIP_WIDEST; gaps.fill(0); lips.fill(0); };
    return {
        /** `lip`: the lips' gap (lipGapOf), or null. */
        frame(shapes, matrix, tSec, lip = null) {
            scratch.lip = typeof lip === 'number' && Number.isFinite(lip) ? lip : null;
            faceOf(shapes, matrix, cal, raw, scratch);
            gaps[gapAt] = raw.gap; lips[gapAt] = raw.lip; gapAt = (gapAt + 1) % MOUTH_WIDEST_FRAMES;
            let held = Infinity, heldLip = Infinity;
            for (let i = 0; i < MOUTH_WIDEST_FRAMES; i += 1) { held = Math.min(held, gaps[i]); heldLip = Math.min(heldLip, lips[i]); }
            if (held > scratch.widest) scratch.widest = Math.min(MOUTH_WIDEST_MOST, held);
            if (heldLip > scratch.widestLip) scratch.widestLip = Math.min(LIP_WIDEST_MOST, heldLip);
            if (mode === 'smile') {
                // (Held: the time from the first frame past SMILE_ON, each frame's gap counted up to 0.2 s. A frame dipping under it, still past
                // SMILE_OFF, takes its gap back rather than starting again: one frame of a camera's noise doesn't. Let go likewise: under SMILE_OFF
                // from its first frame there for SMILE_LET_GO_S.)
                const dt = lastT === null ? 0 : clampTo(tSec - lastT, 0, 0.2), now = raw.smile >= SMILE_ON ? 'on' : raw.smile >= SMILE_OFF ? 'band' : 'low';
                // (A frame's gap counts once the smile was past the line, or back from a dip into the band: not on its way up through it.)
                if (now === 'on') heldS += was === 'on' || (was === 'band' && heldS > 0) ? dt : 0;
                else if (now === 'band') heldS = Math.max(0, heldS - dt);
                else heldS = 0;
                lowS = now === 'low' && was === 'low' ? lowS + dt : 0;
                was = now;
                if (heldS >= SMILE_HOLD_S - 1e-9) happy = true;
                if (lowS >= SMILE_LET_GO_S - 1e-9) { happy = false; heldS = 0; }
                raw.ha = happy ? 1 : 0;
            }
            lastT = tSec;
            if (filter) for (const k of Object.keys(FILTERS)) raw[k] = f[k](raw[k], tSec);
            for (let i = 0; i < MOOD_KEYS.length; i += 1) if (raw[MOOD_KEYS[i]] < MOOD_FLOOR) raw[MOOD_KEYS[i]] = 0;
            return packTrack(raw);
        },
        /** `lip`: the lips' gap now (lipGapOf), the last frame's by default. */
        calibrate(shapes, matrix, lip = scratch.lip) { cal = calibrationOf(shapes, matrix, lip); letGo(); forgetWidest(); return cal; },
        setCalibration(saved) { cal = readCalibration(saved); letGo(); forgetWidest(); return !!cal; },
        get calibrated() { return !!cal; },
        setMoods(m) { mode = MOOD_MODES.includes(m) ? m : 'none'; letGo(); return mode; },
        get moods() { return mode; },
        lost() { for (const k of Object.keys(f)) f[k].reset(); letGo(); },
        /** The person's widest opening as learned so far (MOUTH_WIDEST's note): for checks. */
        get widest() { return scratch.widest; },
        get widestLip() { return scratch.widestLip; },
    };
};

/**
 * A hand over the face (VT-25a): the face model reads a covered face badly (on Chris's clip the head read 5° a frame at the 95th percentile and
 * 15° at worst while a hand was over it, 1.4° and 2.4° with nothing over it), so while it's covered the head turns at most COVER_TURN_DEG_S, its
 * lean at most COVER_LEAN_S, and its brows, mouth, moods and gaze at most COVER_SHAPE_S (each a second's worth); its blinks go as read, so a
 * blink still shows. Once it's clear, or the face is back after it was lost (held meanwhile: makeFaceSteady's `lost`), it catches up no faster
 * than CATCH_*: a face read again never snaps to where it is now.
 */
export const COVER_TURN_DEG_S = 40, COVER_LEAN_S = 0.6, COVER_SHAPE_S = 2;
export const CATCH_TURN_DEG_S = 120, CATCH_LEAN_S = 3, CATCH_SHAPE_S = 8;
const HEAD_KEYS = ['hy', 'hp', 'hr'], LEAN_KEYS = ['lx', 'ly', 'lz'], SHAPE_KEYS = ['bu', 'bd', 'mo', 'aa', 'ih', 'ou', 'ee', 'oh', 'ha', 'an', 'sa', 're', 'su', 'ex', 'ey'];
const BLINK_KEYS = ['bl', 'br'], STEADY_KEYS = [...HEAD_KEYS, ...LEAN_KEYS, ...SHAPE_KEYS, ...BLINK_KEYS];
/** The most a frame counts for, seconds: a frame after a stall turns no further than this would. */
const STEADY_STEP_MOST_S = 0.1;
/** A face gone longer than this, seconds, is taken afresh when it's back, not caught up to: an overlay has eased to its idle by then (its hold,
 * 1 s, and its ease out, 0.8 s), and catching up from the old face would turn the head to it first. */
export const STEADY_FORGET_S = 1.8;

/**
 * The face as it's sent, steadied (COVER_TURN_DEG_S's note): `step(frame, tSec, covered)` limits the frame's face numbers in place, from the
 * last sent, while `covered` (a hand over the face) or catching up; `held(tSec)` the last sent face (a copy, or null: none yet), what a frame with
 * no face in it carries, sent at tSec (so the next face turns from it no faster than a frame's time allows); `lost()` once the face is gone: the next one catches up from what was held (unless gone past STEADY_FORGET_S); `forget()`: the
 * next one taken afresh (a camera opened again). Pure.
 */
export const makeFaceSteady = () => {
    const last = {};
    // (lastT: the last face sent, held or not, for a step's time; faceT: the last face seen, for how long it's been gone.)
    let has = false, lastT = null, faceT = null, catching = false;
    const toward = (frame, keys, most) => {
        for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i], d = frame[k] - last[k];
            if (d > most) frame[k] = last[k] + most; else if (d < -most) frame[k] = last[k] - most;
        }
    };
    return {
        step(frame, tSec, covered) {
            // (The clock carries on across a lost face: a face lost every other frame still catches up, a frame's time at a time.)
            const dt = lastT === null ? 0 : clampTo(tSec - lastT, 0, STEADY_STEP_MOST_S), gone = faceT === null ? 0 : tSec - faceT;
            lastT = tSec; faceT = tSec;
            if (gone > STEADY_FORGET_S) catching = false;
            if (has && gone <= STEADY_FORGET_S && (covered || catching)) {
                const turn = (covered ? COVER_TURN_DEG_S : CATCH_TURN_DEG_S) * dt, lean = (covered ? COVER_LEAN_S : CATCH_LEAN_S) * dt;
                const shape = (covered ? COVER_SHAPE_S : CATCH_SHAPE_S) * dt;
                // (The head as one turn: its three angles scaled back together, so it keeps the way it's turning.)
                const dy = frame.hy - last.hy, dp = frame.hp - last.hp, dr = frame.hr - last.hr, d = Math.sqrt(dy * dy + dp * dp + dr * dr);
                let far = d > turn + 1e-9;
                if (far) { const s = turn / d; frame.hy = last.hy + dy * s; frame.hp = last.hp + dp * s; frame.hr = last.hr + dr * s; }
                for (let i = 0; i < LEAN_KEYS.length; i += 1) far = far || Math.abs(frame[LEAN_KEYS[i]] - last[LEAN_KEYS[i]]) > lean + 1e-9;
                toward(frame, LEAN_KEYS, lean);
                for (let i = 0; i < SHAPE_KEYS.length; i += 1) far = far || Math.abs(frame[SHAPE_KEYS[i]] - last[SHAPE_KEYS[i]]) > shape + 1e-9;
                toward(frame, SHAPE_KEYS, shape);
                // (The eyes' blinks go as read while covered; catching up, they catch up too, at about a blink's own pace.)
                if (catching && !covered) toward(frame, BLINK_KEYS, shape);
                // (Covered, it catches up once clear.)
                if (covered) catching = true; else if (!far) catching = false;
            } else catching = false;
            for (let i = 0; i < STEADY_KEYS.length; i += 1) last[STEADY_KEYS[i]] = Number(frame[STEADY_KEYS[i]]) || 0;
            has = true;
            return frame;
        },
        held(tSec) { if (!has) return null; if (tSec != null) lastT = tSec; const o = {}; for (let i = 0; i < STEADY_KEYS.length; i += 1) o[STEADY_KEYS[i]] = last[STEADY_KEYS[i]]; return o; },
        lost() { if (has) catching = true; },
        forget() { has = false; catching = false; lastT = null; faceT = null; },
    };
};

/** How much a face's box is grown each side (a share of its width, height) for a hand over it. */
export const COVER_GROW = 0.1;
/** The least of a hand's points (Hand Landmarker's 21) inside the grown box for it to be over the face; of Pose's hand points (15-22), seen. */
export const COVER_POINTS = 3, COVER_POSE_POINTS = 2;
/** A face's points' box, [left, right, top, bottom] (0..1 across the picture), into `out`, or null: none. */
export const faceBoxOf = (lm, out = [0, 0, 0, 0]) => {
    if (!lm || !lm.length) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < lm.length; i += 1) { const p = lm[i]; if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
    out[0] = x0; out[1] = x1; out[2] = y0; out[3] = y1;
    return out;
};
/** Whether a hand is over the face's box `box` (faceBoxOf's): `hands` Hand Landmarker's hands (each 21 points), else `pose` Pose's 33 (its hand points, seen). */
export const coveredBy = (box, hands, pose) => {
    if (!box) return false;
    const gx = (box[1] - box[0]) * COVER_GROW, gy = (box[3] - box[2]) * COVER_GROW;
    const inBox = (p) => p && p.x >= box[0] - gx && p.x <= box[1] + gx && p.y >= box[2] - gy && p.y <= box[3] + gy;
    if (hands && hands.length) {
        for (let h = 0; h < hands.length; h += 1) {
            let n = 0;
            for (let i = 0; i < hands[h].length; i += 1) if (inBox(hands[h][i]) && (n += 1) >= COVER_POINTS) return true;
        }
        return false;
    }
    if (!pose) return false;
    let n = 0;
    for (let i = 15; i <= 22 && i < pose.length; i += 1) if ((pose[i].visibility == null || pose[i].visibility >= 0.5) && inBox(pose[i]) && (n += 1) >= COVER_POSE_POINTS) return true;
    return false;
};
