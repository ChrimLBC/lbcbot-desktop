/**
 * A frame's reading as main keeps it (HANDOFF-vtuber VT-25c; vtuberRecord.js says each field), shared by the VTuber page (renderer/vtuber.js)
 * and the offline reader (tools/capture-read.js, HANDOFF-vtuber-capture CAP-3), so a recording read afterwards is written exactly as the
 * live page writes it.
 */
import { armCalibrationOf, REST_NEAR_DEG, REST_AWAY_DEG } from '../shared/tracker/armFrame.js';
import { remap, faceBoxOf } from '../shared/tracker/faceFrame.js';
import { makeTrackClock } from '../shared/avatar/trackFrame.js';

export const POSE_POINTS = 33, HAND_POINTS = 21, HAND_LEN = HAND_POINTS * 6 + 2;
const HANG = { u: [0, -1, 0], f: [0, -1, 0] };
const smooth = (x) => x * x * (3 - 2 * x);
const angleDeg = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * (180 / Math.PI);
const orNone = (v) => (typeof v === 'number' ? v : -1);

/**
 * The camera's time of each frame on the page's clock (VT-37). A camera stamps its frames on a clock of its own; what that and the page's are
 * apart is the least gap between a frame's stamp and when it was in hand (makeTrackClock: the last 10 to 20 s' least, so neither a slow clock
 * over hours nor a sleep leaves it wrong). `read(cameraMs, inHand)` answers { ct, late }: `ct` when the frame was made, ms since `began` (a
 * performance.now()), and `late` how much of the way to in hand is this frame's own. The delay every frame of the camera has can't be told.
 *
 * <p>A stamp of 0, or none, says nothing: the frame's time is when it was in hand. So it is for one that goes back (a camera opened again),
 * which the fit starts over from. `again()`: another camera from here on; the times go on from the same start.
 */
export function cameraClock(began) {
    const fit = makeTrackClock();
    return {
        again: fit.again,
        read(cameraMs, inHand) {
            const late = cameraMs > 0 ? fit.late(cameraMs, inHand) : 0;
            return { ct: Math.max(0, inHand - late - began), late };
        },
    };
}

/** The middle one of `list` (0 for none). */
export const medianOf = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : 0);

/**
 * How far the avatar in OBS is behind the camera at the least, whole ms, or null while that isn't known: how late the camera's frames come to
 * hand (`lateMs`, cameraClock's), how old they are as main sends them (`agedMs`) and half of OBS's round trip (`medianMs`; OBS on another PC is in it).
 * Not in it, so "at least": the camera's own fixed delay, and the drawing in OBS.
 */
export const delayOf = (lateMs, timing) => (timing && typeof timing.agedMs === 'number' && typeof timing.medianMs === 'number'
    ? Math.floor(lateMs + timing.agedMs + timing.medianMs / 2) : null);

/**
 * What main keeps of a frame read (main's vtuberRecord.js says each field): its times, the tracker's state, each arm's rest before the gate,
 * and MediaPipe's reading (face, pose, hands) as typed arrays. `t` null: the read failed (only the times, and `err`). `n`: the frame's
 * number; `smile`: the smile mood on; `memo.namesSent`: the face's blendshape names last sent (the names go with a reading when they change).
 */
export function readingOf(t, vf, inHand, readMs, f, { n, smile, memo }) {
    const w = vf.displayWidth || vf.codedWidth, h = vf.displayHeight || vf.codedHeight;
    const st = new Int8Array(12);
    const rec = { n, t: Float64Array.of(inHand, vf.timestamp / 1000, Date.now(), readMs, w, h), st, g: new Float32Array(6).fill(NaN), fr: null, p: null, h: null };
    if (!t) { st[10] = 1; return rec; }
    const reads = t.reads || {}, seen = t.armsSeen ? t.armsSeen() : null;
    st[0] = t.face ? 1 : 0; st[1] = t.covered ? 1 : 0;
    st[2] = seen && seen.arms.l ? 1 : 0; st[3] = seen && seen.arms.r ? 1 : 0;
    st[4] = seen ? seen.hands.l : -1; st[5] = seen ? seen.hands.r : -1;
    st[6] = reads.arms ? 1 : 0; st[7] = reads.hands ? 1 : 0; st[8] = reads.gpu ? 1 : 0;
    st[9] = smile ? 1 : 0; st[11] = f ? 1 : 0;
    const raw = t.face ? t.raw : null;
    if (raw) {
        const names = Object.keys(raw.shapes), key = names.join(',');
        if (key !== memo.namesSent) { rec.names = names; memo.namesSent = key; }
        const k = names.length, fr = new Float32Array(k + 21).fill(NaN);
        names.forEach((name, i) => { fr[i] = raw.shapes[name]; });
        for (let i = 0; i < 16; i += 1) fr[k + i] = raw.matrix[i];
        if (typeof raw.lip === 'number') fr[k + 16] = raw.lip;
        const box = faceBoxOf(t.landmarks);
        if (box) fr.set(box, k + 17);
        rec.fr = fr;
    }
    const pose = t.pose, world = t.poseWorld;
    if (pose && pose.length === POSE_POINTS) {
        const p = new Float32Array(POSE_POINTS * 8).fill(NaN);
        for (let i = 0; i < POSE_POINTS; i += 1) {
            const q = pose[i];
            p[i * 5] = q.x; p[i * 5 + 1] = q.y; p[i * 5 + 2] = q.z; p[i * 5 + 3] = orNone(q.visibility); p[i * 5 + 4] = orNone(q.presence);
        }
        if (world && world.length === POSE_POINTS) {
            for (let i = 0; i < POSE_POINTS; i += 1) { const q = world[i], j = POSE_POINTS * 5 + i * 3; p[j] = q.x; p[j + 1] = q.y; p[j + 2] = q.z; }
            // Each arm's rest before the gate: its angles from hanging (the rest every arm has: Calibrate sets the face) and the weight they
            // make, unfloored.
            const now = armCalibrationOf(pose, world, w > 0 && h > 0 ? w / h : 1, { l: true, r: true });
            ['l', 'r'].forEach((side, s) => {
                const c = now[side];
                if (!c) return;
                const u = angleDeg(c.u, HANG.u), fa = angleDeg(c.f, HANG.f);
                rec.g[s * 3] = u; rec.g[s * 3 + 1] = fa; rec.g[s * 3 + 2] = smooth(remap(Math.max(u, fa), REST_NEAR_DEG, REST_AWAY_DEG));
            });
        }
        rec.p = p;
    }
    const hands = t.hands, hw = t.handsWorld, handed = t.handedness;
    if (hands && hands.length) {
        const k = Math.min(2, hands.length), hb = new Float32Array(HAND_LEN * k).fill(NaN);
        for (let j = 0; j < k; j += 1) {
            const o = j * HAND_LEN, img = hands[j], wd = hw && hw[j];
            for (let i = 0; i < HAND_POINTS && img && i < img.length; i += 1) { hb[o + i * 3] = img[i].x; hb[o + i * 3 + 1] = img[i].y; hb[o + i * 3 + 2] = img[i].z; }
            for (let i = 0; i < HAND_POINTS && wd && i < wd.length; i += 1) { const x = o + HAND_POINTS * 3 + i * 3; hb[x] = wd[i].x; hb[x + 1] = wd[i].y; hb[x + 2] = wd[i].z; }
            const c = handed && handed[j];
            hb[o + HAND_LEN - 2] = c && c[0] === 'Right' ? 1 : 0;
            hb[o + HAND_LEN - 1] = c ? c[1] : NaN;
        }
        rec.h = hb;
    }
    return rec;
}
