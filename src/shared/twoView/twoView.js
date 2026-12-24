/**
 * A second camera, about 45° to one side, for how far each arm is from the body (VT-35). The front camera reads everything as it always has; its
 * own depth of an elbow or a wrist is a guess. Where the side camera sees that joint too, the two sight lines pass nearest at its real depth, and
 * only that depth is put into the front's 3D points: sideways, up, the shoulders, the head and the hands stay the front's. With no side reading
 * worth using, the front's reading is handed back as it is, the same object.
 *
 *   const two = makeTwoView({ front, side });   each a camera of the set-up (calib.js's terms: R, t from the world to the camera, x right, y down,
 *                                               z forward, metres; K or f, cx, cy; k1, k2; w, h of its picture)
 *   two.side(landmarks, tMs)                    the side camera's reading as it comes in, stamped with its picture's time
 *   pose = two.front(pose, tMs)                 the front's ({ landmarks, worldLandmarks }, one person's 33 each) → the same with the depth put right.
 *                                               The answer's kept objects are filled again each call. Never waits for the side camera.
 *
 * Which reading to trust is the work: a side view misses or misplaces an elbow in most frames, a wrist in a third, and mixes up left and right. So what's
 * known of an arm isn't one place but how likely each place is: a small grid, the elbow's depth past its shoulder by the wrist's past its elbow.
 *   - From picture to picture it spreads by how far a joint can have gone, goes along with the front's own depth while the joint moves, and fades
 *     to the front's guess when nothing new comes.
 *   - The bones' lengths against the front's picture make some places likelier.
 *   - A side reading's crossings do too, taken at the moment of the side's picture (between two of the front's) and brought to the front's by how
 *     the front's own depth has changed since. A side reading over 120 ms old isn't used. One that's off, or whose lines miss, counts as a misread,
 *     and a misread is likely one still in the next reading.
 *   - Left and right: each side reading is tried both ways round, and the likelier way is taken; with no clear winner neither is.
 *   - A joint's weight comes in and goes out over 0.2 s, so nothing jumps as the side view comes and goes.
 *   - A side view that hardly ever fits (another person, a moved camera) or that's the front's own picture isn't used at all.
 *
 * Plain maths from the textbook (two lines' nearest points, a histogram filter over a grid), nothing allocated a frame.
 */

/** The settings: metres, ms. Settled on half the made-up scenes (handoffs/vtuber/results-vt35.md). */
export const SETTINGS = Object.freeze({
    sure: 0.5, // (a point's visibility and presence, to count as seen)
    miss: 0.02, missMost: 0.08, // (how far apart two lines on one joint usually pass, and at most)
    depth: 0.025, length: 0.035, guess: 0.15, // (how far off a crossing's depth, a bone's length and the front's own depth usually are)
    wrong: 0.03, wrongL: 0.5, // (how likely a wrong crossing, or a wrong length, would land just there, against a right one)
    badE: 0.4, badW: 0.25, lasts: 100, onNear: 0.03, // (the share of an elbow's and a wrist's crossings that are plain wrong, and how long one stays wrong, ms; two wrists this near in the side's picture, m, are read as one)
    usual: 0.05, learn: 3, // (how much of a joint's miss can be the two views' own difference, and how fast that's learned, s)
    own: 1, from: 0.5, // (how much of the front's own change of depth is taken as the arm's, and from about which pace in the picture, m/s)
    speed: 0.3, along: 0.1, // (how fast a joint may go in depth beside that, m/s, and how much its pace in the front's picture adds)
    back: 600, // (how fast what's known fades to the front's guess with nothing new, ms)
    margin: 1.5, stick: 0.5, // (how clear left or right must be, and how much the last way round counts)
    old: 120, ease: 200, hold: 300, // (a side reading too old to use, a weight's way in or out, how long a lost wrist's held, ms)
    near: 4, body: 250, turn: 400, // (the steps of the grid either side of its likeliest place that count towards the depth; how fast the shoulders' depth and pace are followed, and the one's against the other, ms)
    keep: 400, mass: 0.5, // (how long an arm's depth is kept with no crossing of its own that fits, ms; how much of what's known must be in one place)
    alike: 0.03, // (joints this near the front's own places on average, as a share of the picture, are the front's own picture)
    fits: 0.22, // (the share of the side's joints that must fit, over about a second; half as much again to come on)
});

const J = [11, 12, 13, 14, 15, 16]; // (left, right: shoulders, elbows, wrists; a joint's other side is index ^ 1)
const N = 8, Q = 4;
// Where an arm can be: its elbow's depth past its shoulder (NE steps) by its wrist's past its elbow (NF), B metres a step.
const B = 0.02, NE = 37, NF = 33, NH = NE + NF - 1, CE = (NE - 1) / 2, CF = (NF - 1) / 2, CH = CE + CF, KR = 6;
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const smooth = (x) => x * x * (3 - 2 * x);
/** How likely something `r2` (its distance in its usual errors, squared) off is, against spot on: long-tailed, as misreads are. */
const like = (r2) => { const q = 1 + r2 / 8; return 1 / (q * q * q * q); };

/** A camera's lens as used here: a point of its picture (0..1) → where it's on the plane 1 m out, the lens's bend taken out. */
const lensOf = (c) => ({ w: c.w, h: c.h, f: c.f || c.K.fx, cx: c.cx != null ? c.cx : c.K ? c.K.cx : (c.w - 1) / 2, cy: c.cy != null ? c.cy : c.K ? c.K.cy : (c.h - 1) / 2, k1: c.k1 || (c.K && c.K.k1) || 0, k2: c.k2 || (c.K && c.K.k2) || 0 });
const unbend = (L, p, X, Y, at) => {
    const xd = (p.x * L.w - 0.5 - L.cx) / L.f, yd = (p.y * L.h - 0.5 - L.cy) / L.f;
    let x = xd, y = yd;
    if (L.k1 || L.k2) for (let i = 0; i < 8; i += 1) { const r2 = x * x + y * y, s = 1 + L.k1 * r2 + L.k2 * r2 * r2; x = xd / s; y = yd / s; }
    X[at] = x; Y[at] = y;
};

export const makeTwoView = ({ front, side }, set) => {
    const S = { ...SETTINGS, ...set }, lens = [lensOf(front), lensOf(side)];
    // The side camera in the front's own axes: its centre (C), and how a way in its axes lies in the front's (M).
    const M = new Float64Array(9), C = new Float64Array(3);
    for (let i = 0; i < 3; i += 1) {
        for (let j = 0; j < 3; j += 1) M[i * 3 + j] = front.R[i * 3] * side.R[j * 3] + front.R[i * 3 + 1] * side.R[j * 3 + 1] + front.R[i * 3 + 2] * side.R[j * 3 + 2];
    }
    for (let i = 0; i < 3; i += 1) C[i] = front.t[i] - (M[i * 3] * side.t[0] + M[i * 3 + 1] * side.t[1] + M[i * 3 + 2] * side.t[2]);

    // The front's last readings (a ring), and the side's still to be used.
    const ht = new Float64Array(N).fill(-Infinity), hx = new Float64Array(N * 6), hy = new Float64Array(N * 6), hd = new Float64Array(N * 6), hs = new Uint8Array(N * 6);
    const pt = new Float64Array(Q).fill(NaN), px = new Float64Array(Q * 6), py = new Float64Array(Q * 6), ps = new Uint8Array(Q * 6);
    let head = -1, tail = 0;
    // The front's points at the side's moment: on the plane 1 m out, its own depth past the shoulders' line, seen; each joint's crossing for the
    // reading as it is (0-5) and turned about (6-11): the depth along the front's line, by how much the lines miss, how far that is from what's usual for this joint, whether there's one.
    const fx = new Float64Array(6), fy = new Float64Array(6), fd = new Float64Array(6), fs = new Uint8Array(6);
    const cz = new Float64Array(12), cm = new Float64Array(12), cs = new Float64Array(12), usual = new Float64Array(6), ck = new Uint8Array(12);
    // The body: the shoulders' depths at this picture (shZ), at the side reading being used (shT), and as last read (shS, at shAt) with how fast the two go together (shV, m/s) and one against the other (shW); their width and the arms' bones' lengths as learned, the front's 3D units to a metre.
    const shZ = new Float64Array(2), shS = new Float64Array(2), shT = new Float64Array(2), bone = new Float64Array(3);
    let shV = 0, shW = 0, shOn = false, shAt = -Infinity, units = 0, wayWas = 0, fits = 0, shMiss = 0, same = 10, wasAt = -Infinity, stuck = 0;
    // What's known of each arm: how likely each place on its grid is, its depth now (elbow past shoulder, wrist past elbow), when a
    // crossing last put it right; and each joint's weight.
    const P = [new Float64Array(NE * NF), new Float64Array(NE * NF)], T = new Float64Array(NE * NF), kern = new Float64Array(2 * KR + 1), le = new Float64Array(NE), lh = new Float64Array(NH), me = new Float64Array(NE), mh = new Float64Array(NH), gE = new Float64Array(NE), gF = new Float64Array(NF);
    const known = [false, false], est = new Float64Array(4), at = new Float64Array(4).fill(-Infinity), mass = new Float64Array(4), w = new Float64Array(4), share = new Float64Array(4), pace = new Float64Array(4), times = new Float64Array(6), own = new Float64Array(4), moved = new Float64Array(4), then = new Float64Array(4), bad = new Float64Array(4), odds = new Float64Array(4);
    const lastSeen = new Float64Array(2).fill(-Infinity), meet = new Float64Array(2).fill(-Infinity), held = new Uint8Array(2), vis = new Float64Array(2), pres = new Float64Array(2);
    const lastX = new Float64Array(6).fill(NaN), lastY = new Float64Array(6).fill(NaN);
    let gridAt = -Infinity, good = false;
    // What's handed back: the front's own points but for the four joints'.
    const mine = J.slice(2).map(() => ({ x: 0, y: 0, z: 0 })), mineL = J.slice(4).map(() => ({ x: 0, y: 0, z: 0, visibility: 0, presence: 0 })), out = { landmarks: new Array(33), worldLandmarks: new Array(33) };
    const read = { weight: w, fits: 0, same: false, moved: false, turned: false, used: 0, left: 0 };

    const seen = (p) => !!p && (p.visibility === undefined || p.visibility >= S.sure) && (p.presence === undefined || p.presence >= S.sure);
    /** The shoulders' line's depth at `x` (both in the same units), from the left (x0, z0) and the right (x1, z1); going over to level as they come one behind the other (from 55° of turn to 73°). */
    let fade = 1; // (one for both lines, the shoulders' and the front's own: they turn a little apart, and one gone level before the other is a jump)
    const fullOf = (dx, dz) => smooth(clamp((Math.abs(dx) / (Math.abs(dz) + 1e-6) - 0.3) / 0.4, 0, 1));
    const lineAt = (x, x0, z0, x1, z1) => { const dx = x0 - x1, dz = z0 - z1, full = Math.min(fade, fullOf(dx, dz)); return (z0 + z1) / 2 + (full > 0 ? (full * (x - (x0 + x1) / 2) * dz) / dx : 0); };

    /** The shoulders' depths at `t`, going on as they were for 0.15 s at most. */
    const shouldersAt = (t, to) => { const s = clamp(t - shAt, -150, 150) / 1000; for (let a = 0; a < 2; a += 1) to[a] = shS[a] + (a ? shV - shW : shV + shW) * s; };
    /** The front's points at `t`, between its two readings either side. False when it has none there. */
    const frontAt = (t) => {
        let a = -1, b = -1;
        for (let i = 0; i < N; i += 1) { if (ht[i] <= t && (a < 0 || ht[i] > ht[a])) a = i; if (ht[i] >= t && (b < 0 || ht[i] < ht[b])) b = i; }
        if (a < 0 || b < 0 || ht[a] === -Infinity || ht[b] - ht[a] > S.old) return false;
        const u = ht[b] > ht[a] ? (t - ht[a]) / (ht[b] - ht[a]) : 0;
        for (let j = 0; j < 6; j += 1) { const p = a * 6 + j, q = b * 6 + j; fs[j] = hs[p] & hs[q]; fx[j] = hx[p] + (hx[q] - hx[p]) * u; fy[j] = hy[p] + (hy[q] - hy[p]) * u; fd[j] = hd[p] + (hd[q] - hd[p]) * u; }
        return true;
    };

    /** Front joint `j`'s line and side joint `k`'s, kept at `o`: the depth along the front's where they pass nearest, and how near. */
    const crossing = (j, k, q, o) => {
        ck[o] = 0;
        if (!ps[q * 6 + k]) return;
        const x = px[q * 6 + k], y = py[q * 6 + k], ax = fx[j], ay = fy[j];
        const bx = M[0] * x + M[1] * y + M[2], by = M[3] * x + M[4] * y + M[5], bz = M[6] * x + M[7] * y + M[8];
        const aa = ax * ax + ay * ay + 1, ab = ax * bx + ay * by + bz, bb = bx * bx + by * by + bz * bz, ac = ax * C[0] + ay * C[1] + C[2], bc = bx * C[0] + by * C[1] + bz * C[2], den = aa * bb - ab * ab;
        if (den < 0.03 * aa * bb) return; // (nearly the same line: no depth in it)
        const z = (ac * bb - bc * ab) / den, s = (ac * ab - bc * aa) / den;
        if (!(z > 0.15 && z < 5 && s > 0.15)) return;
        const u = (ay * bz - by) * C[0] + (bx - ax * bz) * C[1] + (ax * by - ay * bx) * C[2]; // (which side of it the other passes)
        cz[o] = z; cs[o] = Math.sign(u) * Math.hypot(ax * z - C[0] - s * bx, ay * z - C[1] - s * by, z - C[2] - s * bz); cm[o] = Math.abs(cs[o] - usual[j]); ck[o] = cm[o] <= S.missMost ? 1 : 2;
    };

    /** The distance between front joint `j` at depth `z` and joint `k` at depth `y`. */
    const far = (j, z, k, y) => Math.hypot(fx[j] * z - fx[k] * y, fy[j] * z - fy[k] * y, z - y);

    /** How much of the front's own change of depth is taken as the arm's: most while the joint moves fast in the picture, little while it rests (a guess wanders). */
    const along = (i) => S.own * (pace[i] * pace[i]) / (pace[i] * pace[i] + S.from * S.from);
    /** Arm `a`'s grid brought `dt` seconds on: each depth where it was going, give or take, and a little of the front's own guess (ge, gf) let in. */
    const step = (a, dt, ge, gf, h, h0) => {
        const p = P[a];
        for (let i = 0; i < NE; i += 1) gE[i] = like((((i - CE) * B - ge) / S.guess) ** 2);
        for (let j = 0; j < NF; j += 1) gF[j] = like((((j - CF) * B - gf) / S.guess) ** 2);
        let g = 0; for (let i = 0; i < NE; i += 1) for (let j = 0; j < NF; j += 1) g += gE[i] * gF[j];
        // (How fast the elbow goes in the front's picture, and the hand past it: what moves there likely moves in depth too.)
        const z = shZ[a], E = 2 + a, W = 4 + a, dx = (hx[h + E] - hx[h0 + E]) * z, dy = (hy[h + E] - hy[h0 + E]) * z, idt = dt > 0 ? 1 / dt : 0;
        pace[a] += (Math.min(4, Math.hypot(dx, dy) * idt) - pace[a]) * 0.5; pace[2 + a] += (Math.min(4, Math.hypot((hx[h + W] - hx[h0 + W]) * z - dx, (hy[h + W] - hy[h0 + W]) * z - dy) * idt) - pace[2 + a]) * 0.5;
        if (!known[a] || !(dt < 0.5)) { own[a] = ge; own[2 + a] = gf; for (let i = 0; i < NE; i += 1) for (let j = 0; j < NF; j += 1) p[i * NF + j] = (gE[i] * gF[j]) / g; known[a] = true; est[a] = ge; est[2 + a] = gf; return; }
        for (let way = 0; way < 2; way += 1) {
            const wide = (S.speed + S.along * pace[2 * way + a]) * dt + 0.004;
            const sh = along(2 * way + a) * (way ? gf - own[2 + a] : ge - own[a]); moved[2 * way + a] = sh; let k0 = 0;
            for (let k = -KR; k <= KR; k += 1) k0 += kern[k + KR] = like(((k * B - sh) / wide) ** 2);
            for (let k = 0; k <= 2 * KR; k += 1) kern[k] /= k0;
            const n = way ? NF : NE, m = way ? NE : NF, sn = way ? 1 : NF, sm = way ? NF : 1, src = way ? T : p, dst = way ? p : T;
            for (let q = 0; q < m; q += 1) for (let i = 0; i < n; i += 1) { let x = 0; const lo = Math.max(0, i - KR), hi = Math.min(n - 1, i + KR); for (let k = lo; k <= hi; k += 1) x += src[k * sn + q * sm] * kern[i - k + KR]; dst[i * sn + q * sm] = x; }
        }
        const back = 1 - Math.exp((-dt * 1000) / S.back); let sum = 0;
        for (let i = 0; i < NE * NF; i += 1) sum += p[i];
        for (let i = 0; i < NE; i += 1) for (let j = 0; j < NF; j += 1) p[i * NF + j] = ((1 - back) * p[i * NF + j]) / sum + (back * gE[i] * gF[j]) / g;
        est[a] += moved[a]; est[2 + a] += moved[2 + a]; own[a] = ge; own[2 + a] = gf;
    };
    /** The bones' lengths, from the front's picture alone (reading `h` of the ring): how far each place on the grid is from a person's arm. */
    const bones = (a, h) => {
        if (!hs[h + a] || !hs[h + 2 + a]) return;
        const p = P[a], sx = hx[h + a] * shZ[a], sy = hy[h + a] * shZ[a], ex = hx[h + 2 + a], ey = hy[h + 2 + a], wx = hx[h + 4 + a], wy = hy[h + 4 + a], hand = hs[h + 4 + a] === 1;
        for (let i = 0; i < NE; i += 1) {
            const e = (i - CE) * B, z = shZ[a] + e, X = ex * z, Y = ey * z, u = S.wrongL + like(((Math.hypot(X - sx, Y - sy, e) - bone[1]) / S.length) ** 2);
            for (let j = 0; j < NF; j += 1) { const f = (j - CF) * B, y = z + f; p[i * NF + j] *= u * (hand ? S.wrongL + like(((Math.hypot(X - wx * y, Y - wy * y, f) - bone[2]) / S.length) ** 2) : 1); }
        }
    };
    /** How likely arm `a`'s crossings the way round `o`, `late` seconds before the grid's time, are on what's known: put into le and lh. Returns the chance. */
    const chance = (a, o, late) => {
        const E = o + 2 + a, W = o + 4 + a, off = (S.depth * S.depth + (S.speed * late) ** 2), p = P[a];
        const de = along(a) * (own[a] - then[a]), ce = cz[E] - shT[a] + de, ch = cz[W] - shT[a] + de + along(2 + a) * (own[2 + a] - then[2 + a]), ke = fs[2 + a] && ck[E] === 1, kh = fs[4 + a] && ck[W] === 1, m2e = cm[E] ** 2 / (S.miss ** 2 + 0.0006 / (1 + times[2 + a])), m2h = cm[W] ** 2 / (S.miss ** 2 + 0.0006 / (1 + times[4 + a]));
        for (let i = 0; i < NE; i += 1) le[i] = odds[a] + (ke ? like(((i - CE) * B - ce) ** 2 / off + m2e) : 0);
        for (let k = 0; k < NH; k += 1) lh[k] = odds[2 + a] + (kh ? like(((k - CH) * B - ch) ** 2 / off + m2h) : 0);
        let c = 0;
        for (let i = 0; i < NE; i += 1) { let x = 0; for (let j = 0; j < NF; j += 1) x += p[i * NF + j] * lh[i + j]; c += x * le[i]; }
        return c;
    };
    /** Those crossings taken in: the grid, and the share of each that was right rather than plain wrong. */
    const take = (a, o, late) => {
        const c = chance(a, o, late), p = P[a]; let e = 0, h = 0;
        for (let i = 0; i < NE; i += 1) for (let j = 0; j < NF; j += 1) { const x = (p[i * NF + j] *= (le[i] * lh[i + j]) / c); e += (x * (le[i] - odds[a])) / le[i]; h += (x * (lh[i + j] - odds[2 + a])) / lh[i + j]; }
        share[a] = e; share[2 + a] = h;
        if (fs[2 + a] && ck[o + 2 + a]) bad[a] = 1 - e; if (fs[4 + a] && ck[o + 4 + a]) bad[2 + a] = 1 - h;
    };
    /** Where a list of chances has its highest place: its middle there, and the share of the whole that's near it (into peak). */
    const peak = new Float64Array(2), away = new Float64Array(2);
    const top = (m, n, c) => {
        let b = 0, all = 0; for (let i = 0; i < n; i += 1) { all += m[i]; if (m[i] > m[b]) b = i; }
        let x = b, s = 0;
        for (let r = 0; r < 3; r += 1) { s = 0; let q = 0; for (let i = Math.max(0, Math.ceil(x - S.near)); i <= Math.min(n - 1, x + S.near); i += 1) { s += m[i]; q += m[i] * i; } x = q / s; }
        peak[0] = (x - c) * B; peak[1] = s / all;
    };
    /** Arm `a`'s depths off its grid. */
    const settle = (a) => {
        const p = P[a]; me.fill(0); mh.fill(0); let sum = 0;
        for (let i = 0; i < NE * NF; i += 1) sum += p[i];
        for (let i = 0; i < NE; i += 1) for (let j = 0; j < NF; j += 1) { const x = (p[i * NF + j] /= sum); me[i] += x; mh[i + j] += x; }
        top(me, NE, CE); const e = peak[0]; mass[a] = peak[1]; top(mh, NH, CH); const f = peak[0] - e; mass[2 + a] = peak[1];
        est[a] = e; est[2 + a] = f;
    };

    /** The shoulders the way round `o`, as a chance: their crossings against the width. */
    const shoulders = (o) => {
        if (ck[o] !== 1 || ck[o + 1] !== 1) return ck[o] === 2 || ck[o + 1] === 2 ? 0.02 : 0.15;
        return 0.02 + like(((far(0, cz[o], 1, cz[o + 1]) - bone[0]) / (shOn ? 0.04 : 0.08)) ** 2 + (cm[o] ** 2 + cm[o + 1] ** 2) / (S.miss * S.miss));
    };

    /** One side reading (slot `q`) used, on the grid as it is at `now`. */
    const use = (q, now) => {
        const t = pt[q], late = (now - t) / 1000;
        if (!frontAt(t) || !fs[0] || !fs[1]) return;
        // (The front's own picture sent twice, by a virtual camera: every joint in the same place.)
        let off = 0, n = 0;
        for (let j = 0; j < 6; j += 1) if (fs[j] && ps[q * 6 + j]) { off += Math.abs(px[q * 6 + j] * lens[1].f / lens[1].w - fx[j] * lens[0].f / lens[0].w) + Math.abs(py[q * 6 + j] * lens[1].f / lens[1].h - fy[j] * lens[0].f / lens[0].h); n += 1; }
        if (n >= 4) same = clamp(same + (off / n < S.alike ? 1 : -1), 0, 20);
        for (let j = 0; j < 6; j += 1) { crossing(j, j, q, j); crossing(j, j ^ 1, q, 6 + j); }
        const gone = clamp((t - wasAt) / 1000, 0, 0.2); wasAt = t;
        if (!shOn) {
            const a = ck[0] === 1 && ck[1] === 1 ? shoulders(0) : 0, b = ck[6] === 1 && ck[7] === 1 ? shoulders(6) : 0, o = b > a ? 6 : 0;
            if (Math.max(a, b) < 0.03 + 3 * Math.min(a, b)) return;
            shS[0] = cz[o]; shS[1] = cz[o + 1]; shV = 0; shW = 0; shOn = true; shAt = t; wayWas = o / 6; shouldersAt(now, shZ);
            return;
        }
        shouldersAt(t, shT);
        // (A crossing that was wrong is likely wrong still: a misread lasts.)
        const same2 = Math.exp((-gone * 1000) / S.lasts);
        for (let i = 0; i < 4; i += 1) { const u = i < 2 ? S.badE : S.badW; bad[i] = clamp(u + (bad[i] - u) * same2, 0.02, 0.95); odds[i] = (S.wrong * bad[i]) / (1 - bad[i]); }
        // (Two wrists on one spot of the side's picture: the further arm is read on the nearer.)
        if (known[0] && known[1] && ps[q * 6 + 4] && ps[q * 6 + 5]) {
            for (let a = 0; a < 2; a += 1) { const z = shZ[a] + est[a] + est[2 + a], x = fx[4 + a] * z - C[0], y = fy[4 + a] * z - C[1]; away[a] = Math.hypot(x, y, z - C[2]); }
            const f = away[0] > away[1] ? 0 : 1; if (Math.hypot(px[q * 6 + 4] - px[q * 6 + 5], py[q * 6 + 4] - py[q * 6 + 5]) * away[f] < S.onNear) odds[2 + f] = Math.max(odds[2 + f], S.wrong * 4);
        }
        // (The front's own depths as they were at the side's moment: how they've changed since says how the arm has moved since.)
        for (let a = 0; a < 2; a += 1) { const lz = (j) => lineAt(fx[j] * shT[a], fx[0] * shT[0], shT[0], fx[1] * shT[1], shT[1]) + fd[j]; then[a] = lz(2 + a) - shT[a]; then[2 + a] = lz(4 + a) - shT[a] - then[a]; }
        let c0 = Math.log(shoulders(0)), c1 = Math.log(shoulders(6));
        for (let a = 0; a < 2; a += 1) if (known[a]) { c0 += Math.log(chance(a, 0, late)); c1 += Math.log(chance(a, 6, late)); }
        if (wayWas) c1 += S.stick; else c0 += S.stick;
        const way = c1 > c0 ? 1 : 0, o = 6 * way, clear = Math.abs(c0 - c1) >= S.margin;
        let both = 0, fit = 0;
        // (The shoulders first, with how fast they go, so an arm is placed against where its shoulder is and not where it was: a person leans in and rolls back.)
        if (clear && ck[o] === 1 && ck[o + 1] === 1 && t > shAt) { // (one that comes late, after a newer one, leaves the shoulders be)
            const s = (t - shAt) / 1000;
            if (s > 0 && s < 1) {
                const k = Math.exp((-s * 1000) / S.body), l = clamp(cz[o] - shT[0], -0.08, 0.08), r = clamp(cz[o + 1] - shT[1], -0.08, 0.08), m = (l + r) / 2, k2 = Math.exp((-s * 1000) / S.turn), n = (l - r) / 2, d = (1 - k2 * k2) * n;
                shS[0] = shT[0] + (1 - k * k) * m + d; shS[1] = shT[1] + (1 - k * k) * m - d; shV = clamp(shV + ((1 - k) * (1 - k) * m) / s, -1.5, 1.5); shW = clamp(shW + ((1 - k2) * (1 - k2) * n) / s, -1, 1);
            } else { shS[0] = cz[o]; shS[1] = cz[o + 1]; shV = 0; shW = 0; }
            shT[0] = shS[0]; shT[1] = shS[1];
            shAt = t; shouldersAt(now, shZ);
        }
        if (clear) for (let a = 0; a < 2; a += 1) if (known[a]) take(a, o, late);
        for (let j = 2; j < 6; j += 1) if (fs[j] && ps[q * 6 + (way ? j ^ 1 : j)]) { both += 1; if (clear) fit += share[j - 2]; }
        if (both) fits += (fit / both - fits) * (1 - Math.exp(-gone / 0.8));
        const m = Math.min(Math.max(cm[0] || 0, cm[1] || 0), Math.max(cm[6] || 0, cm[7] || 0)); if (ck[0] && ck[1]) shMiss += (Math.min(0.3, m) - shMiss) * (1 - Math.exp(-gone / 1));
        read.turned = way === 1; read.left += clear ? 0 : 1;
        if (!clear) return;
        wayWas = way; read.used += 1;
        for (let a = 0; a < 2; a += 1) if (ck[o + 4 + a] === 1 && cm[o + 4 + a] <= S.missMost / 2) meet[a] = t;
        if (ck[o] === 1 && ck[o + 1] === 1) {
            bone[0] = clamp(bone[0] + clamp(far(0, cz[o], 1, cz[o + 1]) - bone[0], -0.03, 0.03) * 0.03, 0.26, 0.5);
        }
        // (The two views never put a joint in quite the same place on the body: what's usual is learned, and only what's more counts against it.)
        for (let j = 0; j < 6; j += 1) if (ck[o + j] === 1 && (j < 2 || share[j - 2] > 0.5)) { times[j] = Math.min(times[j] + 1, 99); usual[j] = clamp(usual[j] + clamp(cs[o + j] - usual[j], -0.03, 0.03) * Math.max(1 / (times[j] + 1), 1 - Math.exp(-gone / S.learn)), -S.usual, S.usual); }
        for (let a = 0; a < 2; a += 1) {
            const E = o + 2 + a, W = o + 4 + a;
            for (const i of [a, 2 + a]) if (share[i] > 0.5) at[i] = t;
            if (share[a] > 0.7) bone[1] = clamp(bone[1] + clamp(far(a, shT[a], 2 + a, cz[E]) - bone[1], -0.03, 0.03) * 0.02, 0.62 * bone[0], 0.98 * bone[0]);
            if (share[a] > 0.7 && share[2 + a] > 0.7) bone[2] = clamp(bone[2] + clamp(far(2 + a, cz[E], 4 + a, cz[W]) - bone[2], -0.03, 0.03) * 0.02, 0.55 * bone[0], 0.9 * bone[0]);
        }
    };
    bone[0] = 0.36; bone[1] = 0.285; bone[2] = 0.255;

    /** All of it forgotten but the person's own sizes: a new start. */
    const restart = () => {
        head = -1; shOn = false; shAt = -Infinity; wasAt = -Infinity; gridAt = -Infinity; fits = 0; shMiss = 0; same = 10; units = 0; good = false; stuck = 0;
        ht.fill(-Infinity); pt.fill(NaN); at.fill(-Infinity); lastSeen.fill(-Infinity); meet.fill(-Infinity); known.fill(false); w.fill(0); bad.fill(0); pace.fill(0); shV = 0; shW = 0; held.fill(0);
    };
    /** The front's reading (`h`: its place in the ring) with the arms' depths put in by their weights. The same object when there's none to put in. */
    const put = (pose, L, D, h) => {
        if (!(w[0] > 0 || w[1] > 0 || w[2] > 0 || w[3] > 0)) return pose;
        const k = units || 1;
        for (let j = 0; j < 33; j += 1) { out.landmarks[j] = L[j]; out.worldLandmarks[j] = D[j]; }
        for (let i = 0; i < 4; i += 1) {
            if (!(w[i] > 0)) continue;
            const a = i & 1, z = shZ[a] + est[a] + (i > 1 ? est[2 + a] : 0), past = z - lineAt(hx[h + 2 + i] * z, hx[h] * shZ[0], shZ[0], hx[h + 1] * shZ[1], shZ[1]);
            const p = D[J[2 + i]], m = mine[i], s = D[J[a]].z, most = k * (bone[1] + (i > 1 ? bone[2] : 0));
            m.x = p.x; m.y = p.y; m.z = p.z + smooth(w[i]) * (clamp(lineAt(p.x, D[11].x, D[11].z, D[12].x, D[12].z) + k * past, s - most, s + most) - p.z); // (never past an arm's length)
            if (!Number.isFinite(m.z)) { restart(); return pose; }
            out.worldLandmarks[J[2 + i]] = m;
            if (i > 1 && held[a]) { const q = L[15 + a], l = mineL[a]; l.x = q.x; l.y = q.y; l.z = q.z; l.visibility = vis[a]; l.presence = pres[a]; out.landmarks[15 + a] = l; }
        }
        return out;
    };
    return {
        read,
        side(landmarks, t) {
            if (!landmarks || !Number.isFinite(t)) return;
            // (The same points again, to a twentieth of a pixel, as the last that counted: a camera or a reader that has stopped. A living picture never does that.)
            let again = true;
            for (let j = 0; j < 6; j += 1) { const p = landmarks[J[j]]; if (!p || !(Math.abs(p.x - lastX[j]) * side.w <= 0.05 && Math.abs(p.y - lastY[j]) * side.h <= 0.05)) again = false; }
            if (again) return;
            for (let j = 0; j < 6; j += 1) { const p = landmarks[J[j]]; lastX[j] = p ? p.x : NaN; lastY[j] = p ? p.y : NaN; }
            const q = tail; tail = (tail + 1) % Q; pt[q] = t;
            for (let j = 0; j < 6; j += 1) { const p = landmarks[J[j]]; ps[q * 6 + j] = seen(p) && Number.isFinite(p.x) && Number.isFinite(p.y) ? 1 : 0; if (ps[q * 6 + j]) unbend(lens[1], p, px, py, q * 6 + j); }
        },
        front(pose, t) {
            const L = pose && pose.landmarks, D = pose && pose.worldLandmarks;
            if (!L || !D || !L[16] || !D[16]) return pose;
            for (let j = 0; j < 6; j += 1) { const p = L[J[j]], q = D[J[j]]; if (!Number.isFinite(p.x + p.y) || !Number.isFinite(q.x + q.y + q.z)) return pose; } // (not a reading: as it is, and nothing learned from it)
            const was = head < 0 ? -Infinity : ht[head], dt = clamp(t - was, 0, 100);
            // (No time, the same time or a little back: what's known stays, nothing moves on; a clock that stays stuck, from the third picture on, gives
            // the arms back to the front over six. Half a second back or more: the clock was set anew, and so is this.)
            if (t > was) stuck = 0; else if (was - t >= 500) restart(); else {
                if (head < 0) return pose;
                stuck += 1; if (stuck > 2) for (let i = 0; i < 4; i += 1) w[i] = Math.max(0, w[i] - 1 / 6);
                return put(pose, L, D, head * 6);
            }
            const h0 = Math.max(0, head) * 6; head = (head + 1) % N; ht[head] = t;
            const h = head * 6;
            for (let j = 0; j < 6; j += 1) { hs[h + j] = seen(L[J[j]]) ? 1 : 0; unbend(lens[0], L[J[j]], hx, hy, h + j); }
            // A wrist the front has just lost (behind the other arm) is held on to while the side view's line still meets where the front thinks it is.
            for (let a = 0; a < 2; a += 1) {
                const n = h + 4 + a, p = L[15 + a];
                held[a] = 0;
                if (hs[n]) { lastSeen[a] = t; vis[a] = p.visibility; pres[a] = p.presence; } else if (w[2 + a] > 0 && t - lastSeen[a] <= S.hold && t - meet[a] <= S.old) { held[a] = 1; hs[n] = 1; }
            }
            // The front's 3D units to a metre (its shoulders' width in its own points against the real one, slowly), and its own depth past its shoulders' line.
            const span = Math.hypot(D[11].x - D[12].x, D[11].y - D[12].y);
            if (shOn && hs[h] && hs[h + 1]) { const real = Math.hypot(hx[h] * shZ[0] - hx[h + 1] * shZ[1], hy[h] * shZ[0] - hy[h + 1] * shZ[1]); if (real > 0.1) { const u = clamp(span / real, 0.6, 1.5); units += (u - units) * (units ? 1 - Math.exp(-dt / 1000) : 1); } }
            const k = units || 1;
            fade = Math.min(shOn ? fullOf(hx[h] * shZ[0] - hx[h + 1] * shZ[1], shZ[0] - shZ[1]) : 1, fullOf(D[11].x - D[12].x, D[11].z - D[12].z));
            for (let j = 2; j < 6; j += 1) { const p = D[J[j]]; hd[h + j] = (p.z - lineAt(p.x, D[11].x, D[11].z, D[12].x, D[12].z)) / k; }
            // What's known, brought to this picture; then each side reading from before it, the oldest first.
            const dg = (t - gridAt) / 1000; gridAt = t; if (shOn) shouldersAt(t, shZ);
            if (shOn) for (let a = 0; a < 2; a += 1) { const lz = (j) => lineAt(hx[h + j] * shZ[a], hx[h] * shZ[0], shZ[0], hx[h + 1] * shZ[1], shZ[1]) + hd[h + j]; const e = lz(2 + a) - shZ[a]; step(a, dg, e, lz(4 + a) - shZ[a] - e, h, h0); bones(a, h); }
            share.fill(0);
            for (let n = 0; n < Q; n += 1) { const q = (tail + n) % Q; if (!(pt[q] <= t)) continue; if (t - pt[q] <= S.old) use(q, t); pt[q] = NaN; }
            if (shOn) for (let a = 0; a < 2; a += 1) if (known[a]) settle(a);
            read.fits = fits; read.same = same >= 8; read.moved = shMiss > S.missMost;
            good = fits >= S.fits * (good ? 1 : 1.5);
            const ok = shOn && units > 0 && good && !read.same && !read.moved && t - shAt < 1000;
            for (let i = 0; i < 4; i += 1) {
                const fresh = known[i & 1] && t - wasAt <= S.old && t - Math.max(at[i & 1], at[2 + (i & 1)]) <= S.keep && mass[i] > S.mass, seenNow = hs[h + 2 + i] === 1;
                w[i] = clamp(w[i] + (ok && fresh && seenNow ? dt : -dt) / S.ease, 0, 1);
            }
            return put(pose, L, D, h);
        },
    };
};
