'use strict';
/**
 * CAP-9a1: the training-set builder (capture plan §2.7 "Training data", "The held-out tests"). Per view, the reader's output paired with
 * the truth turned into that camera's frame: joints only, never pixels.
 *
 * - **Input, a frame** (`LAYOUT`): Pose's points 0-24 in body units (origin between the read shoulders, unit the read shoulder width
 *   smoothed over the last second, in picture-height units), their visibility, presence and in-picture flag, Pose's world z (a weak hint,
 *   in world shoulder widths from the shoulders' middle); each hand's 21 points (assigned to a side by the nearest Pose wrist) with its
 *   score; the face's box and head pose (reserved: zero in CAP-9a1, the paper reads have no face); the picture's aspect. The set keeps each
 *   stream's frames in order, so a loader takes the last 16 (the model is causal).
 * - **Output, a frame** (`TARGETS`): the shoulders, elbows, wrists and palm centres in the camera's frame (OpenCV axes), in body units
 *   (origin the true shoulders' middle, unit the true shoulder width); each hand's direction and palm normal; each elbow's bend-plane
 *   normal and its sine; the forearms' crossing in the picture and which is in front. Normals carry a side sign so a mirror maps them as
 *   it maps points (a permutation and a sign: `mirrorMaps`).
 * - **Sources by kind** (`kindOf`, fail closed): `rendered` (an avatar render's own true 3D, or a paper scene made from one or from the
 *   moves library), `session` (read/ + truth/ + calib/: a truth triangulated from the views), `record` (anything made from his records)
 *   and `unknown`. Every set records its sources, their kind and ids. Any kind may be built and scored; only `trainable` sources may be
 *   trained on (the stop, NVIDIA US11417011B2, HANDOFF CAP-8: rendered only until the clear file says otherwise; his records never).
 * - **Augmentation** for training streams: virtual cameras (yaw, field of view 50-90°, height, distance, roll, aim with the arms off the
 *   bottom edge) read through the scene maker's paper reader and CAP-5's fitted noise; proportions ±15% with every bone's direction kept;
 *   the mirror is a map the trainer applies.
 * - **The held-out split** by scene and by camera, and `leakCheck`: no move, scene, held camera or held yaw band reaches training, and no
 *   half-second of a held scene's motion appears in a training scene.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const S = require('./captureScene');
const { isFollowId } = require('./captureFollow');

/* ---- Maths ------------------------------------------------------------------------------------------------------------------------- */

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const n = norm(a); return n > 1e-12 ? scale(a, 1 / n) : [0, 0, 0]; };
const mid = (a, b) => scale(add(a, b), 0.5);
const mulRv = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
const mulRR = (A, B) => { const C = []; for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) C.push(A[3 * i] * B[j] + A[3 * i + 1] * B[3 + j] + A[3 * i + 2] * B[6 + j]); return C; };
/** The picture turned `deg` about the optical axis (row-major). */
const rotZ = (deg) => { const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, s, c, 0, 0, 0, 1]; };
const flatR = (R) => (Array.isArray(R[0]) ? R.flat() : R);

/** A point turned into a camera's frame: R·X + t (R row-major, world or front axes → that camera's OpenCV axes). */
const toFrame = (cam, X) => add(mulRv(flatR(cam.R), X), cam.t);

/**
 * A virtual camera: the scene maker's (`yawDeg` about the person, `dist` from the aim point, `rise` above it, a pinhole of horizontal field
 * `hfovDeg`), with the picture turned `rollDeg` about its axis. Its centre is unchanged by the roll (R' = Rz·R, t' = Rz·t).
 */
function virtualCamera({ k = 0, yawDeg = 0, hfovDeg = 70, dist = 1.2, rise = 0.15, rollDeg = 0, target = [0, 1.4, 0], w = 1280, h = 720, fps = 30 }) {
    const cam = S.makeCamera({ k, name: 'virtual', yawDeg, dist, rise, target, hfovDeg, w, h, fps, jitterMs: 0 });
    if (rollDeg) { const Rz = rotZ(rollDeg); cam.R = mulRR(Rz, cam.R); cam.t = mulRv(Rz, cam.t); }
    cam.rollDeg = rollDeg;
    cam.virtual = true;
    return cam;
}

/* ---- Proportions ------------------------------------------------------------------------------------------------------------------- */

const PROPORTIONS = Object.freeze(['shoulders', 'hips', 'torso', 'upper', 'fore', 'hand', 'head']);

/**
 * The truth with its proportions changed and every bone's direction kept (so every joint angle is kept): the chain rebuilt from the hips'
 * middle, each bone's vector scaled by its factor. `f` maps PROPORTIONS to factors (1 = as made). Legs move with their hip, unscaled.
 */
function proportioned(T, f) {
    const P = T.pose;
    if (!P || !P[11] || !P[12] || !P[23] || !P[24]) return T;
    const g = (k) => (f && f[k] != null ? f[k] : 1);
    const H = mid(P[23], P[24]), Sm = mid(P[11], P[12]), S2 = add(H, scale(sub(Sm, H), g('torso')));
    const out = P.map((p) => (p ? p.slice() : null));
    for (const [sh, el, wr, hip] of [[11, 13, 15, 23], [12, 14, 16, 24]]) {
        out[sh] = add(S2, scale(sub(P[sh], Sm), g('shoulders')));
        out[hip] = add(H, scale(sub(P[hip], H), g('hips')));
        if (P[el]) out[el] = add(out[sh], scale(sub(P[el], P[sh]), g('upper')));
        if (P[el] && P[wr]) out[wr] = add(out[el], scale(sub(P[wr], P[el]), g('fore')));
    }
    for (const [j, wr] of [[17, 15], [19, 15], [21, 15], [18, 16], [20, 16], [22, 16]]) if (P[j] && P[wr]) out[j] = add(out[wr], scale(sub(P[j], P[wr]), g('hand')));
    for (let j = 0; j <= 10; j += 1) if (P[j]) out[j] = add(S2, scale(sub(P[j], Sm), g('head')));
    for (const [hip, list] of [[23, [25, 27, 29, 31]], [24, [26, 28, 30, 32]]]) for (const j of list) if (P[j]) out[j] = add(out[hip], sub(P[j], P[hip]));
    const hands = {};
    for (const [s, wr] of [['l', 15], ['r', 16]]) {
        const Hd = T.hands && T.hands[s];
        if (!Hd || !Hd[0] || !P[wr]) { hands[s] = Hd || null; continue; }
        const W2 = add(out[wr], sub(Hd[0], P[wr]));
        hands[s] = Hd.map((p) => (p ? add(W2, scale(sub(p, Hd[0]), g('hand'))) : null));
    }
    return { pose: out, hands };
}

/* ---- The layout -------------------------------------------------------------------------------------------------------------------- */

const POSE_IN = 25;
const LAYOUT = Object.freeze((() => {
    const n = [];
    for (let j = 0; j < POSE_IN; j += 1) for (const c of ['x', 'y', 'vis', 'pres', 'in', 'wz']) n.push(`p${j}.${c}`);
    for (const s of ['l', 'r']) { for (let i = 0; i < 21; i += 1) n.push(`h${s}${i}.x`, `h${s}${i}.y`); n.push(`h${s}.score`, `h${s}.on`); }
    n.push('face.on', 'face.cx', 'face.cy', 'face.w', 'face.h', 'face.yaw', 'face.pitch', 'face.roll', 'aspect');
    return n;
})());
const CONTACTS = Object.freeze(['chin', 'mouth', 'ear', 'fear', 'top', 'behind', 'hand']);
const TARGETS = Object.freeze((() => {
    const n = [];
    for (const pt of ['sh', 'el', 'wr', 'pc']) for (const s of ['l', 'r']) for (const c of 'xyz') n.push(`${pt}${s}.${c}`);
    for (const v of ['hd', 'pn']) for (const s of ['l', 'r']) for (const c of 'xyz') n.push(`${v}${s}.${c}`);
    for (const s of ['l', 'r']) n.push(`bn${s}.x`, `bn${s}.y`, `bn${s}.z`, `bn${s}.w`);
    n.push('cross.on', 'cross.front');
    // (CAP-9b1: each arm's upper-arm and forearm directions in the person's own chest frame [left, up, forward] (truth.mjs frameOf's, with
    // up from the hips' middle), the contacts (§2.7: the hand at the chin, mouth, own ear, far ear, top of the head, behind the head, the
    // other hand) and the forearms' crossing seen from the chest's front, as CAP-6's scorer judges it.)
    for (const v of ['du', 'df']) for (const s of ['l', 'r']) for (const c of 'xyz') n.push(`${v}${s}.${c}`);
    for (const s of ['l', 'r']) for (const k of CONTACTS) n.push(`ct${s}.${k}`);
    n.push('xc.on', 'xc.front');
    return n;
})());
const F = LAYOUT.length, T_N = TARGETS.length;

/** A name's mirror partner: pose points by PARTNER, the hands' and targets' sides swapped. */
function partnerName(name) {
    let m = /^p(\d+)\.(.+)$/.exec(name);
    if (m) return `p${S.PARTNER[+m[1]]}.${m[2]}`;
    m = /^(h|sh|el|wr|pc|hd|pn|bn|du|df|ct)([lr])(.*)$/.exec(name);
    if (m) return `${m[1]}${m[2] === 'l' ? 'r' : 'l'}${m[3]}`;
    return name;
}
const MIRROR_NEG = /(\.x$|^face\.(cx|yaw|roll)$|^(cross|xc)\.front$)/;
/** The mirror as maps: mirrored[i] = sign[i] · v[perm[i]], for the input layout and the targets. */
function mirrorMaps() {
    const of = (names) => {
        const at = new Map(names.map((n, i) => [n, i]));
        return { perm: names.map((n) => at.get(partnerName(n))), sign: names.map((n) => (MIRROR_NEG.test(n) ? -1 : 1)) };
    };
    return { input: of(LAYOUT), target: of(TARGETS) };
}
const applyMap = (v, map) => map.perm.map((p, i) => map.sign[i] * v[p]);

/* ---- A frame's input --------------------------------------------------------------------------------------------------------------- */

const inPic = (p) => p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1;

/**
 * A stream's featurizer: (reading, w, h, tMs) → Float32Array(F), or null without the shoulders. Keeps the last second's read shoulder
 * widths for the body unit (a floor of 0.03 picture heights). `wz` optionally adds noise to the world-z hint ((j) → shoulder widths).
 */
function makeFeaturizer() {
    const hist = [];
    let last = null;
    return (rd, w, h, tMs, wz) => {
        const P = rd && rd.pose && rd.pose.img;
        // (A point the reader didn't place (the scene maker's [0, 0, 0, 0.01, 0.01] behind the camera): zero, not in the picture.)
        const unread = (p) => !p || (p[3] != null && p[3] <= 0.011 && p[4] != null && p[4] <= 0.011);
        if (!P || !P[11] || !P[12]) return null;
        const A = w / h, pic = (p) => [p[0] * A, p[1]];
        // (CAP-9b1: an unread shoulder doesn't set the origin: the last read one is held for a second, then no row.)
        let O, wNow;
        if (unread(P[11]) || unread(P[12])) {
            if (!last || tMs - last.tMs > 1000) return null;
            ({ O, wNow } = last);
        } else {
            const a = pic(P[11]), b = pic(P[12]);
            O = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; wNow = Math.hypot(a[0] - b[0], a[1] - b[1]);
            last = { O, wNow, tMs };
        }
        if (!unread(P[11]) && !unread(P[12]) && (P[11][3] == null || P[11][3] > 0.5) && (P[12][3] == null || P[12][3] > 0.5)) hist.push([tMs, wNow]);
        while (hist.length && hist[0][0] < tMs - 1000) hist.shift();
        const U = Math.max(0.03, hist.length ? hist.reduce((s, x) => s + x[1], 0) / hist.length : wNow);
        const x = new Float32Array(F);
        const W = rd.pose.world, Wm = W && W[11] && W[12] ? mid(W[11], W[12]) : null, sw = Wm ? Math.max(0.05, norm(sub(W[11], W[12]))) : 1;
        for (let j = 0; j < POSE_IN; j += 1) {
            const p = P[j], q = pic(p), o = j * 6;
            if (unread(p)) continue;
            x[o] = (q[0] - O[0]) / U; x[o + 1] = (q[1] - O[1]) / U; x[o + 2] = p[3] == null ? 1 : p[3]; x[o + 3] = p[4] == null ? 1 : p[4];
            x[o + 4] = inPic(p) ? 1 : 0;
            x[o + 5] = Wm && W[j] ? (W[j][2] - Wm[2]) / sw + (wz ? wz(j) : 0) : 0;
        }
        // (Hands to sides by the nearest Pose wrist in the picture; two hands by the cheaper pairing.)
        const hands = (rd.hands || []).filter((hd) => hd && hd.img && hd.img[0]).slice(0, 2);
        const d = (hd, j) => Math.hypot(hd.img[0][0] * A - P[j][0] * A, hd.img[0][1] - P[j][1]);
        let side = [];
        if (hands.length === 2) side = d(hands[0], 15) + d(hands[1], 16) <= d(hands[0], 16) + d(hands[1], 15) ? ['l', 'r'] : ['r', 'l'];
        else if (hands.length === 1) side = [d(hands[0], 15) <= d(hands[0], 16) ? 'l' : 'r'];
        hands.forEach((hd, i) => {
            const o = POSE_IN * 6 + (side[i] === 'l' ? 0 : 44);
            for (let k = 0; k < 21; k += 1) { const q = pic(hd.img[k]); x[o + 2 * k] = (q[0] - O[0]) / U; x[o + 2 * k + 1] = (q[1] - O[1]) / U; }
            x[o + 42] = hd.score == null ? 1 : hd.score; x[o + 43] = 1;
        });
        x[F - 1] = A;
        return x;
    };
}

/* ---- A frame's targets ------------------------------------------------------------------------------------------------------------- */

const SIDE_SIGN = { l: 1, r: -1 };
/** 2D segments p1-p2 and q1-q2 crossing: the parameters along each, or null. */
function segCross(p1, p2, q1, q2) {
    const r = [p2[0] - p1[0], p2[1] - p1[1]], s = [q2[0] - q1[0], q2[1] - q1[1]], den = r[0] * s[1] - r[1] * s[0];
    if (Math.abs(den) < 1e-12) return null;
    const qp = [q1[0] - p1[0], q1[1] - p1[1]], u = (qp[0] * s[1] - qp[1] * s[0]) / den, v = (qp[0] * r[1] - qp[1] * r[0]) / den;
    return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? [u, v] : null;
}

/**
 * The targets of a truth already in the camera's frame (`C`: { pose, hands: { l, r } }, metres, OpenCV axes): { y, m } (values, a 0/1
 * mask), or null without both shoulders, elbows and wrists.
 */
function targetsOf(C) {
    const P = C.pose;
    if (!P || [11, 12, 13, 14, 15, 16].some((j) => !P[j])) return null;
    const y = new Float32Array(T_N), m = new Uint8Array(T_N);
    const Sm = mid(P[11], P[12]), sw = norm(sub(P[11], P[12]));
    if (!(sw > 1e-6)) return null;
    const at = new Map(TARGETS.map((n, i) => [n, i]));
    const put = (name, v) => { const i = at.get(name); for (let c = 0; c < v.length; c += 1) { y[i + c] = v[c]; m[i + c] = 1; } };
    const body = (p) => scale(sub(p, Sm), 1 / sw);
    for (const s of ['l', 'r']) {
        const [sh, el, wr] = s === 'l' ? [11, 13, 15] : [12, 14, 16], Hd = C.hands && C.hands[s];
        put(`sh${s}.x`, body(P[sh])); put(`el${s}.x`, body(P[el])); put(`wr${s}.x`, body(P[wr]));
        if (Hd && [0, 5, 9, 13, 17].every((i) => Hd[i])) {
            put(`pc${s}.x`, body(scale([0, 5, 9, 13, 17].reduce((acc, i) => add(acc, Hd[i]), [0, 0, 0]), 1 / 5)));
            put(`hd${s}.x`, unit(sub(Hd[9], Hd[0])));
            put(`pn${s}.x`, scale(unit(cross(sub(Hd[5], Hd[0]), sub(Hd[17], Hd[0]))), SIDE_SIGN[s]));
        }
        const u = unit(sub(P[el], P[sh])), f = unit(sub(P[wr], P[el])), c = cross(u, f), sn = norm(c);
        const i = at.get(`bn${s}.w`);
        y[i] = sn; m[i] = 1;
        if (sn > 1e-3) put(`bn${s}.x`, scale(c, SIDE_SIGN[s] / sn));
    }
    chestTargets(P, C.hands, put, y, m, at);
    // (The forearms in the picture: crossing, and which is nearer the camera where they cross.)
    const pj = (p) => [p[0] / p[2], p[1] / p[2]];
    const ok = [13, 14, 15, 16].every((j) => P[j][2] > 1e-6), X = ok ? segCross(pj(P[13]), pj(P[15]), pj(P[14]), pj(P[16])) : null;
    const io = at.get('cross.on');
    y[io] = X ? 1 : 0; m[io] = ok ? 1 : 0;
    if (X) {
        const dl = P[13][2] + (P[15][2] - P[13][2]) * X[0], dr = P[14][2] + (P[16][2] - P[14][2]) * X[1];
        y[io + 1] = dl < dr ? 1 : -1;
    }
    m[io + 1] = ok ? 1 : 0;
    return { y, m };
}

/** The person's chest frame (truth.mjs frameOf with up from the hips' middle): { L, U, F, O } or null without shoulders and hips. */
function chestFrame(P) {
    if ([11, 12, 23, 24].some((j) => !P[j])) return null;
    const L = unit(sub(P[11], P[12])), up = sub(mid(P[11], P[12]), mid(P[23], P[24])), U = unit(sub(up, scale(L, dot(up, L))));
    return norm(L) > 0 && norm(U) > 0 ? { L, U, F: cross(L, U), O: mid(P[11], P[12]) } : null;
}
const inChest = (fr, d, point = false) => { const v = point ? sub(d, fr.O) : d; return [dot(v, fr.L), dot(v, fr.U), dot(v, fr.F)]; };
/** Forearms (elbow e, wrist w, in chest terms) crossing as CAP-6's crossedOf: the left wrist right of the right one and the segments meeting
 * in the left-up plane; front +1 when the left forearm is the more forward there, -1 the right. */
function chestCross(l, r) {
    if (!(l.w[0] < r.w[0])) return 0;
    const X = segCross([l.e[0], l.e[1]], [l.w[0], l.w[1]], [r.e[0], r.e[1]], [r.w[0], r.w[1]]);
    if (!X) return 0;
    const fl = l.e[2] + X[0] * (l.w[2] - l.e[2]), fr = r.e[2] + X[1] * (r.w[2] - r.e[2]);
    return fl > fr ? 1 : -1;
}
/** Contact radii (m): a hand point this near the place. */
const CONTACT_R = Object.freeze({ chin: 0.05, mouth: 0.04, ear: 0.06, fear: 0.06, top: 0.07, hand: 0.04 });
/** The chest-frame targets: du/df per arm, the contacts (masked without a face), xc. */
function chestTargets(P, hands, put, y, m, at) {
    const fr = chestFrame(P);
    if (!fr) return;
    const own = {};
    for (const s of ['l', 'r']) {
        const [sh, el, wr] = s === 'l' ? [11, 13, 15] : [12, 14, 16];
        put(`du${s}.x`, inChest(fr, unit(sub(P[el], P[sh])))); put(`df${s}.x`, inChest(fr, unit(sub(P[wr], P[el]))));
        own[s] = { e: inChest(fr, P[el], true), w: inChest(fr, P[wr], true) };
    }
    const c = chestCross(own.l, own.r), io = at.get('xc.on');
    y[io] = c ? 1 : 0; m[io] = 1; y[io + 1] = c; m[io + 1] = 1;
    if ([0, 7, 8, 9, 10].some((j) => !P[j])) return;
    const ptsOf = (s) => { const H = hands && hands[s] && hands[s].every((p) => p) ? hands[s] : []; const wr = s === 'l' ? 15 : 16; return [P[wr], ...H, ...[17, 19, 21].map((j) => P[s === 'l' ? j : j + 1]).filter((p) => p)]; };
    const mouth = mid(P[9], P[10]), headC = mid(P[7], P[8]), top = add(headC, scale(fr.U, 0.12));
    const near = (pts, q, r) => pts.some((p) => norm(sub(p, q)) <= r);
    for (const s of ['l', 'r']) {
        const pts = ptsOf(s), o = s === 'l' ? 'r' : 'l', oth = ptsOf(o), wr = P[s === 'l' ? 15 : 16];
        const v = {
            chin: near(pts, sub(mouth, scale(fr.U, 0.05)), CONTACT_R.chin), mouth: near(pts, mouth, CONTACT_R.mouth),
            ear: near(pts, P[s === 'l' ? 7 : 8], CONTACT_R.ear), fear: near(pts, P[s === 'l' ? 8 : 7], CONTACT_R.fear), top: near(pts, top, CONTACT_R.top),
            behind: inChest(fr, wr, true)[1] > 0 && dot(sub(wr, headC), fr.F) < -0.03, hand: pts.some((p) => near(oth, p, CONTACT_R.hand)),
        };
        for (const k of CONTACTS) { const i = at.get(`ct${s}.${k}`); y[i] = v[k] ? 1 : 0; m[i] = 1; }
    }
}

/** A truth (world or front axes) turned into a camera's frame. */
const truthInCamera = (cam, T) => ({
    pose: T.pose.map((p) => (p ? toFrame(cam, p) : null)),
    hands: { l: T.hands && T.hands.l ? T.hands.l.map((p) => (p ? toFrame(cam, p) : null)) : null, r: T.hands && T.hands.r ? T.hands.r.map((p) => (p ? toFrame(cam, p) : null)) : null },
});

/* ---- Sources ----------------------------------------------------------------------------------------------------------------------- */

/** His three scenes, made from his records: scored only, never trained on (named here as well as found by their motion's kind). */
const HIS = Object.freeze(['paper-clip1-4cam', 'paper-clip2-4cam', 'paper-hard-4cam']);
const RENDERED_MOTIONS = Object.freeze(['render', 'moves']);

/**
 * A scene's kind from its truth.json and folder name, failing closed: `rendered` only for an avatar render's own truth (`source: render`),
 * a motion made from the moves library (`source: moves`), or a paper scene whose motion is one of those (`motion.kind: scene truth`,
 * `motion.scene` render or moves); `record` for anything made from a record; else `unknown`.
 */
function kindOf(truth, name) {
    if (HIS.includes(name)) return 'record';
    if (!truth || truth.kind !== 'lbcbot-capture-truth') return 'unknown';
    const m = truth.motion || null;
    if (m && typeof m.kind === 'string' && /record/i.test(m.kind)) return 'record';
    if ((truth.source === 'render' || truth.source === 'moves') && (!m || m.kind !== 'scene truth')) return truth.source === 'moves' || motionRendered(m) ? 'rendered' : 'unknown';
    // (A paper scene's noise counts too: a model fitted from a session or record would carry his reader's habits into training.)
    if (truth.source === 'paper' && m && m.kind === 'scene truth' && RENDERED_MOTIONS.includes(m.scene) && noiseRendered(truth.noise && truth.noise.from)) return 'rendered';
    return 'unknown';
}

/** A render's own motion (CAP-9b1): none (the tool's move list), the made-up gestures, or a pack of the moves library's own truth (source
 * moves); any other motion played on the avatar (a pack of one of his scenes, say) isn't rendered. */
const motionRendered = (m) => !m || (m.group === 'random' && typeof m.kind === 'string' && m.kind.includes('makeRandomChoreo')) || (m.group === 'moves' && m.source === 'moves');

/** A noise model's recorded origin is a rendered scene (the scene maker's `from`: { scene, source: 'render' }), never one of his. */
const noiseRendered = (from) => !!from && from.source === 'render' && typeof from.scene === 'string' && !HIS.includes(from.scene) && !HIS.includes(from.scene.replace(/^scene-/, ''));

/** A scene folder's truth: truth.json, or truth.json.gz when the render tool wrote it gzipped (over 20 MB of JSON); null if neither. */
function sceneTruthOf(dir) {
    const p = path.join(dir, 'truth.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    if (fs.existsSync(`${p}.gz`)) return JSON.parse(zlib.gunzipSync(fs.readFileSync(`${p}.gz`)).toString('utf8'));
    return null;
}

/**
 * A noise file's origin: the scene folder above it (its truth.json's kind) and its sha256. Only a model fitted on a rendered scene may
 * shape training rows.
 */
function noiseOrigin(file) {
    const real = fs.realpathSync.native(file), sha256 = crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex');
    for (let d = path.dirname(real); path.dirname(d) !== d; d = path.dirname(d)) {
        const T = sceneTruthOf(d);
        if (!T) continue;
        // (CAP-9b1: the folder's kind and the model's own recorded origin must agree: a model fitted on his record and copied into a
        // rendered scene's folder carries a `from` that isn't that scene's render.)
        const scene = path.basename(d), folder = kindOf(T, scene);
        let from = null;
        try { const mdl = JSON.parse(fs.readFileSync(real, 'utf8')); from = (mdl.model && mdl.model.from) || mdl.from || null; } catch { from = null; }
        // (Either the scene maker's { scene, source: 'render' } naming this folder, or CAP-5's own noise.json: `from` its truth's id, the
        // file in <scene>/truth/<id>/ beside that truth's meta.json, whose id and session name this scene.)
        const fitted = typeof from === 'string' && path.basename(path.dirname(real)) === from && path.dirname(path.dirname(real)) === path.join(d, 'truth') && (() => {
            try { const mt = JSON.parse(fs.readFileSync(path.join(path.dirname(real), 'meta.json'), 'utf8')); return mt.id === from && mt.session === scene; } catch { return false; }
        })();
        const agrees = fitted || (noiseRendered(from) && from.scene.replace(/^scene-/, '') === scene.replace(/^scene-/, ''));
        return { file: real, sha256, scene, kind: folder === 'rendered' && agrees ? 'rendered' : folder === 'record' ? 'record' : 'unknown', from };
    }
    return { file: real, sha256, scene: null, kind: 'unknown' };
}

const CLEAR_KIND = 'lbcbot-train-clear';
/** The stop's clear as the coordinator records it, or null: { kind, clear: a|b|c, allow: [...kinds], by, date }. */
function clearOf(file) {
    try {
        const c = JSON.parse(fs.readFileSync(file, 'utf8'));
        return c && c.kind === CLEAR_KIND && ['a', 'b', 'c'].includes(c.clear) && Array.isArray(c.allow) ? c : null;
    } catch { return null; }
}

/**
 * Which sources may be trained on: `rendered` always; `session` only under a recorded clear (a) or (c) that allows sessions; `record` and
 * `unknown` never. { ok, refused: [{ id, kind }] }.
 */
function trainable(sources, clear) {
    const sessionsOk = !!(clear && clear.kind === CLEAR_KIND && (clear.clear === 'a' || clear.clear === 'c') && clear.allow.includes('session'));
    const refused = sources.filter((s) => !(s.kind === 'rendered' || (s.kind === 'session' && sessionsOk))).map((s) => ({ id: s.id, kind: s.kind }));
    return { ok: refused.length === 0, refused };
}

/** A scene's motion ids: its moves' names under the motion's own source (render-1's list, the moves library), so copies share them. */
function motionIds(truth) {
    const m = truth.motion || {}, group = m.kind === 'scene truth' ? m.scene : (typeof m.group === 'string' && m.group) || truth.source;
    const moves = (m.kind === 'scene truth' ? m.moves : truth.moves) || truth.moves || [];
    return moves.map((x) => `${group}:${x.name}`);
}

/** Half-second windows of a track's arms about the hips (1 cm), hashed: copies of one motion share them whatever their names. */
function motionPrints(track) {
    const out = new Set(), s = track.samples, n = Math.round(track.hz / 2);
    const key = (p) => { if (!p || !p[23] || !p[24]) return 'x'; const H = mid(p[23], p[24]); return [11, 12, 13, 14, 15, 16].map((j) => (p[j] ? sub(p[j], H).map((v) => Math.round(v * 100)).join(',') : 'x')).join(';'); };
    for (let i = 0; i + n <= s.length; i += n) {
        const keys = []; let moving = false;
        for (let k = i; k < i + n; k += 1) { keys.push(key(s[k].pose)); if (k > i && keys[keys.length - 1] !== keys[keys.length - 2]) moving = true; }
        if (moving && !keys.includes('x')) out.add(crypto.createHash('sha1').update(keys.join('|')).digest('hex').slice(0, 16));
    }
    return out;
}

/* ---- Reads ------------------------------------------------------------------------------------------------------------------------- */

/** A reader's frames of one camera (lines with a frame number), by number. */
function readFrames(file) {
    const out = new Map();
    let head = null;
    for (const line of zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n')) {
        if (!line) continue;
        const o = JSON.parse(line);
        if (o.kind === 'lbcbot-capture-read') head = o;
        else if (typeof o.n === 'number') out.set(o.n, o);
    }
    return { head, frames: out };
}

/** A paper reading's out-of-picture points as a reader gives them: low visibility (the scene maker keeps them seen). */
function lowerOffPicture(rd, R) {
    if (!rd.pose) return rd;
    rd.pose.img.forEach((p, j) => { if (j < POSE_IN && p[3] > 0.02 && !inPic(p)) { p[3] = 0.05 + 0.25 * R.next(); p[4] = Math.min(1, p[3] + 0.05); } });
    return rd;
}

/** A session's truth (read/ + truth/<id> + calib/<id>): its grid track by grid index, in the front camera's axes. */
function readSessionTruth(dir, truthId, calibId) {
    const tdir = path.join(dir, 'truth', truthId), meta = JSON.parse(fs.readFileSync(path.join(tdir, 'meta.json'), 'utf8'));
    const calib = JSON.parse(fs.readFileSync(path.join(dir, 'calib', calibId, 'calib.json'), 'utf8'));
    const grid = meta.grid, track = new Array(grid.n).fill(null);
    for (const line of zlib.gunzipSync(fs.readFileSync(path.join(tdir, 'track.jsonl.gz'))).toString('utf8').split('\n')) {
        if (!line) continue;
        const o = JSON.parse(line), pts = new Map();
        for (const [j, x, y, z] of o.j) pts.set(j, [x / 1e4, y / 1e4, z / 1e4]);
        if (o.i >= 0 && o.i < grid.n) track[o.i] = pts;
    }
    const at = (tau) => {
        const f = (tau - grid.t0) / grid.stepMs, i = Math.floor(f), u = f - i;
        if (i < 0 || i + 1 >= grid.n || !track[i] || !track[i + 1]) return null;
        const get = (j) => { const A = track[i].get(j), B = track[i + 1].get(j); return A && B ? [A[0] + (B[0] - A[0]) * u, A[1] + (B[1] - A[1]) * u, A[2] + (B[2] - A[2]) * u] : null; };
        return { pose: Array.from({ length: 33 }, (_, j) => get(j)), hands: { l: Array.from({ length: 21 }, (_, k) => get(33 + k)), r: Array.from({ length: 21 }, (_, k) => get(54 + k)) } };
    };
    return { meta, calib, at };
}

/* ---- The split and the leak check -------------------------------------------------------------------------------------------------- */

/** A yaw in the held band (either side: the mirror would carry one side's views to the other). */
const inBand = (yaw, band) => !!band && yaw != null && Math.abs(yaw) >= band[0] && Math.abs(yaw) <= band[1];

/**
 * The leak check over a set's sources and streams: no source in two roles, no motion id or motion print of a held scene in a training
 * scene, no training stream from the held camera or with a virtual yaw in the held band, every stream's role its source's. { ok, checks }.
 */
function leakCheck(set) {
    const checks = [], fail = (name, detail) => checks.push({ name, ok: false, detail }), pass = (name, detail) => checks.push({ name, ok: true, detail });
    const byId = new Map(set.sources.map((s) => [s.id, s]));
    const train = set.sources.filter((s) => s.role === 'train'), held = set.sources.filter((s) => s.role !== 'train');
    const both = train.filter((s) => held.some((h) => h.dir === s.dir));
    (both.length ? fail : pass)('scene', both.length ? both.map((s) => s.id) : `${train.length} train, ${held.length} held`);
    const heldMoves = new Set(held.flatMap((s) => s.motionIds || [])), shared = [...new Set(train.flatMap((s) => (s.motionIds || []).filter((m) => heldMoves.has(m))))];
    (shared.length ? fail : pass)('moves', shared.length ? shared.slice(0, 8) : `${heldMoves.size} held moves, none in training`);
    const heldPrints = new Set(held.flatMap((s) => s.prints || [])), sharedP = train.reduce((n, s) => n + (s.prints || []).filter((p) => heldPrints.has(p)).length, 0);
    (sharedP ? fail : pass)('motion', sharedP ? `${sharedP} half-seconds of held motion in training` : `${heldPrints.size} held half-seconds, none in training`);
    const badCam = set.streams.filter((st) => st.role === 'train' && (st.camera.yawDeg == null || inBand(st.camera.yawDeg, set.split.heldYaw)));
    (badCam.length ? fail : pass)('camera', badCam.length ? badCam.map((st) => st.id).slice(0, 8) : `no training stream with |yaw| in ${JSON.stringify(set.split.heldYaw)}°`);
    const badRole = set.streams.filter((st) => {
        const s = byId.get(st.source);
        return !s || (st.role === 'train' && s.role !== 'train') || (st.role !== 'train' && s.role === 'train' && !(st.role === 'heldcam' && inBand(st.camera.yawDeg, set.split.heldYaw)));
    });
    (badRole.length ? fail : pass)('streams', badRole.length ? badRole.map((st) => st.id).slice(0, 8) : `${set.streams.length} streams in their sources' roles`);
    return { ok: checks.every((c) => c.ok), checks };
}

/* ---- Building ---------------------------------------------------------------------------------------------------------------------- */

const ROLES = Object.freeze(['train', 'held', 'score']);
const ROW_ROLE = Object.freeze({ train: 0, held: 1, score: 2, heldcam: 3 });

/**
 * A source's streams, each { meta, rows: [{ x, y, m, n, tMs }] }. A scene: its own camera reads (`run`, every camera; on a training scene
 * a camera whose |yaw| is in the held band is `heldcam`), then for training scenes `copies` virtual cameras × chunks (yaw ±70° outside
 * the band). A session: its camera reads against its truth. `opts`: { noise, seed, copies, chunkS, heldYaw, cams, wzNoise }.
 */
function streamsOf(src, opts) {
    const out = [];
    const R = S.rng((opts.seed || 1) ^ parseInt(crypto.createHash('sha1').update(src.id).digest('hex').slice(0, 8), 16));
    const wzOf = (seed) => { if (!opts.wzNoise) return null; const Q = S.rng(seed), bias = Array.from({ length: POSE_IN }, () => Q.gauss() * opts.wzNoise[0]); return (j) => bias[j] + Q.gauss() * opts.wzNoise[1]; };
    const realStream = (k, cam, file, truthAt, paper) => {
        const { frames } = readFrames(file), fz = makeFeaturizer(), rows = [], exp = src.exposure ? src.exposure(k) : null, wz = paper ? wzOf(R.next() * 4294967296 >>> 0) : null;
        for (const n of [...frames.keys()].sort((a, b) => a - b)) {
            const fr = frames.get(n), tau = exp ? exp.get(n) : fr.at;
            if (tau == null || !fr.pose) continue;
            const T = truthAt(k, tau), w = fr.w || cam.w, h = fr.h || cam.h;
            // (A knocked camera (--bump) reads from its new place after the knock.)
            const view = cam.bump && tau >= cam.bump.atMs ? { ...cam, R: cam.bump.R, t: cam.bump.t } : cam;
            const rd = paper ? lowerOffPicture({ pose: { img: fr.pose.img.map((p) => p.slice()), world: fr.pose.world }, hands: fr.hands }, R) : fr;
            // (CAP-9b1b: every read frame is featurized, as live sees it, truth or not; a frame with no truth is a row with every target
            // masked, so the featurizer's history and a window's frames are the reader's, never thinned by where truth happens to exist.)
            const x = fz(rd, w, h, tau, wz), t = T && T.pose ? targetsOf(truthInCamera(view, T)) : { y: new Float32Array(T_N), m: new Uint8Array(T_N) };
            if (x && t) rows.push({ x, y: t.y, m: t.m, n, tMs: tau });
        }
        const role = src.role === 'train' && inBand(cam.yawDeg, opts.heldYaw) ? 'heldcam' : src.role;
        out.push({ meta: { id: `${src.id}/cam${k}`, source: src.id, role, camera: { kind: 'real', k, yawDeg: cam.yawDeg != null ? cam.yawDeg : null, w: cam.w, h: cam.h }, read: src.run, paper: !!paper }, rows });
    };
    if (src.kind === 'session') {
        const ST = readSessionTruth(src.dir, src.truth, src.calib), dOf = new Map(ST.meta.cameras.map((c) => [c.k, c.d || 0]));
        for (const c of ST.calib.cameras) {
            if (opts.cams && !opts.cams.includes(c.k)) continue;
            const file = path.join(src.dir, 'read', src.run, `cam-${c.k}.jsonl.gz`);
            if (fs.existsSync(file)) realStream(c.k, { R: c.R, t: c.t, w: c.w, h: c.h, yawDeg: null }, file, (k, at) => ST.at(at - dOf.get(k)), false);
        }
        return out;
    }
    const T = src.truthJson;
    for (const cam of T.cameras) {
        if (opts.cams && !opts.cams.includes(cam.k)) continue;
        const file = path.join(src.dir, 'read', src.run, `cam-${cam.k}.jsonl.gz`);
        if (fs.existsSync(file)) realStream(cam.k, cam, file, (k, at) => S.truthAt(T.track, at), src.paper);
    }
    if (src.role !== 'train' || !(opts.copies > 0)) return out;
    // (Virtual cameras: each chunk of the motion seen by a new camera, body and noise.)
    const s = T.track.samples, dur = ((s.length - 1) * 1000) / T.track.hz + T.track.t0, chunk = (opts.chunkS || 10) * 1000;
    const shoulders = s.filter((x) => x.pose && x.pose[11] && x.pose[12]).map((x) => mid(x.pose[11], x.pose[12]));
    const aim0 = scale(shoulders.reduce((a, p) => add(a, p), [0, 0, 0]), 1 / Math.max(1, shoulders.length));
    let v = 0;
    for (let copy = 0; copy < opts.copies; copy += 1) {
        for (let t0 = T.track.t0 + (copy / opts.copies) * chunk * R.next(); t0 < dur; t0 += chunk) {
            let yawDeg;
            do yawDeg = -70 + 140 * R.next(); while (inBand(yawDeg, opts.heldYaw));
            const hfovDeg = 50 + 40 * R.next(), wide = R.next() < 0.8, w = wide ? 1280 : 960, h = 720;
            const vt = Math.tan((hfovDeg * Math.PI) / 360) * (h / w), aimDy = -0.1 + 0.4 * R.next();
            const cam = virtualCamera({ k: 100 + v, yawDeg, hfovDeg, dist: (0.45 / vt) * (0.75 + 0.7 * R.next()), rise: -0.1 + 0.45 * R.next(), rollDeg: -5 + 10 * R.next(), target: add(aim0, [0, aimDy - 0.1, 0]), w, h, fps: 30 });
            const f = Object.fromEntries(PROPORTIONS.map((k) => [k, 0.85 + 0.3 * R.next()])), seed = (R.next() * 4294967296) >>> 0;
            const N = S.makeNoise(opts.noise, seed), fz = makeFeaturizer(), rows = [], wz = wzOf(seed ^ 0x5bd1e995);
            for (let t = t0, n = 0; t < Math.min(dur, t0 + chunk); t += 1000 / 30, n += 1) {
                const Tr = S.truthAt(T.track, t);
                if (!Tr || !Tr.pose || !Tr.pose[11] || !Tr.pose[23]) continue;
                // (A hand cut by the camera's plane isn't read: the scene maker projects every point of a hand it reads.)
                const Tp = proportioned(Tr, f), ahead = (H) => (H && H.every((p) => p && toFrame(cam, p)[2] > 0.05) ? H : null);
                const rd = lowerOffPicture(S.paperReading(cam, { pose: Tp.pose, hands: { l: ahead(Tp.hands.l), r: ahead(Tp.hands.r) } }, N), R);
                const x = fz(rd, w, h, t, wz), y = targetsOf(truthInCamera(cam, Tp));
                if (x && y) rows.push({ x, y: y.y, m: y.m, n, tMs: t });
            }
            out.push({ meta: { id: `${src.id}/v${v}`, source: src.id, role: 'train', camera: { kind: 'virtual', k: cam.k, yawDeg: +yawDeg.toFixed(2), hfovDeg: +hfovDeg.toFixed(2), rollDeg: +cam.rollDeg.toFixed(2), pos: cam.pos.map((x) => +x.toFixed(3)), aimDy: +aimDy.toFixed(3), w, h }, proportions: f, noiseSeed: seed }, rows });
            v += 1;
        }
    }
    return out;
}

/** A scene folder as a source: its truth.json, kind, ids and motion (sessions are named by their truth and calib ids). */
function sceneSource(spec) {
    const dir = fs.realpathSync.native(spec.dir), name = path.basename(dir);
    if (spec.kind === 'session') {
        // (A made scene's truth/ is a session too; one made from a record stays a record.)
        const sceneTruth = sceneTruthOf(dir), scene = sceneTruth ? kindOf(sceneTruth, name) : (HIS.includes(name) ? 'record' : null);
        return { id: `${name}:${spec.truth}`, dir, name, kind: scene === 'record' ? 'record' : 'session', role: spec.role, truth: spec.truth, calib: spec.calib, run: spec.run, motionIds: [], prints: [],
            truthFields: { kind: 'lbcbot-capture-truth3d', truth: spec.truth, calib: spec.calib, scene } };
    }
    const T = sceneTruthOf(dir);
    if (!T) throw new Error(`no truth.json[.gz] in ${dir}`);
    const kind = kindOf(T, name);
    const run = spec.run || (fs.readdirSync(path.join(dir, 'read')).filter((id) => !isFollowId(id)).sort()[0]); // (a following run only by name)
    const exposure = new Map(Object.entries(T.frames || {}).map(([k, rows]) => [+k, new Map(rows.map(([n, e]) => [n, e]))]));
    return { id: `${name}:${run}`, dir, name, kind, role: spec.role, run, paper: T.source === 'paper', truthJson: T, exposure: (k) => exposure.get(k) || null,
        motionIds: motionIds(T), prints: [...motionPrints(T.track)],
        truthFields: { kind: T.kind, source: T.source, motion: T.motion ? { kind: T.motion.kind, scene: T.motion.scene, group: T.motion.group, source: T.motion.source } : null, noiseFrom: T.noise && T.noise.from ? { source: T.noise.from.source || null, scene: T.noise.from.scene || null } : null } };
}

/** Is `dir` inside a git checkout? (Sets are data: they never go near a repo.) */
function inGit(dir) {
    for (let d = path.resolve(dir); ; d = path.dirname(d)) { if (fs.existsSync(path.join(d, '.git'))) return true; if (path.dirname(d) === d) return false; }
}

/**
 * Builds a set: `spec` { name, out, noise (a fitNoise model), seed, copies, chunkS, heldYaw ([lo, hi] |yaw| degrees), wzNoise, clear, sources: [{ dir,
 * role, kind?, run?, truth?, calib?, cams? }] }. Refuses a training role on a source `trainable` refuses. Writes <out>/<id>/ (0700):
 * set.json, x.f32 (rows × F), y.f32 (rows × T_N), m.u8 (the targets' mask), rows.i32 ([stream, frame n, ROW_ROLE]); returns the set.
 */
function buildSet(spec) {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(spec.name || '')) throw new Error(`not a set name: ${spec.name}`);
    if (inGit(spec.out)) throw new Error('the training folder is inside a git checkout');
    const started = Date.now();
    const sources = spec.sources.map((s) => { if (!ROLES.includes(s.role)) throw new Error(`not a role: ${s.role}`); return sceneSource(s); });
    const gate = trainable(sources.filter((s) => s.role === 'train'), spec.clear || null);
    if (!gate.ok) throw new Error(`refused: training on ${gate.refused.map((r) => `${r.id} (${r.kind})`).join(', ')}: rendered sources only (the stop, HANDOFF CAP-8)`);
    if (sources.some((s) => s.role === 'train') && !(spec.noiseOrigin && spec.noiseOrigin.kind === 'rendered')) throw new Error('refused: the noise model for training rows must be fitted on a rendered scene');
    // (CAP-9b1 review: a noise model fitted on a scene this set holds out or scores would carry that scene's reader errors into training.)
    if (sources.some((s) => s.role === 'train') && sources.some((s) => s.role !== 'train' && s.name.replace(/^scene-/, '') === String(spec.noiseOrigin.scene).replace(/^scene-/, ''))) throw new Error(`refused: the noise model was fitted on ${spec.noiseOrigin.scene}, which this set holds out or scores`);
    const opts = { noise: spec.noise, seed: spec.seed || 1, copies: spec.copies || 0, chunkS: spec.chunkS || 10, heldYaw: spec.heldYaw, wzNoise: spec.wzNoise };
    const streams = [];
    for (const src of sources) for (const st of streamsOf(src, { ...opts, cams: (spec.sources.find((x) => fs.realpathSync.native(x.dir) === src.dir && x.role === src.role) || {}).cams })) streams.push(st);
    const kept = streams.filter((st) => st.rows.length);
    const rows = kept.reduce((n, st) => n + st.rows.length, 0);
    const X = new Float32Array(rows * F), Y = new Float32Array(rows * T_N), M = new Uint8Array(rows * T_N), I = new Int32Array(rows * 3);
    let r = 0;
    kept.forEach((st, si) => {
        st.meta.row0 = r; st.meta.rows = st.rows.length;
        for (const row of st.rows) { X.set(row.x, r * F); Y.set(row.y, r * T_N); M.set(row.m, r * T_N); I[r * 3] = si; I[r * 3 + 1] = row.n; I[r * 3 + 2] = ROW_ROLE[st.meta.role]; r += 1; }
    });
    const set = {
        kind: 'lbcbot-capture-trainset', v: 1, name: spec.name, made: new Date().toISOString(), tool: 'tools/captureTrain.js (CAP-9a1)',
        stop: 'NVIDIA US11417011B2 (HANDOFF CAP-8): the trainer takes rendered sources only until the clear file allows more; his records never',
        noise: spec.noiseOrigin || null,
        sources: sources.map((s) => ({ id: s.id, name: s.name, dir: s.dir, kind: s.kind, role: s.role, run: s.run, truth: s.truth || null, calib: s.calib || null, truthFields: s.truthFields, motionIds: s.motionIds, prints: s.prints })),
        split: { heldYaw: spec.heldYaw || null, by: 'scene (its motion) and camera (|yaw| in the band, real or virtual)', rowRoles: ROW_ROLE },
        layout: LAYOUT, targets: TARGETS, mirror: mirrorMaps(), proportions: PROPORTIONS, window: 16,
        augment: { copies: opts.copies, chunkS: opts.chunkS, yawDeg: [-70, 70], hfovDeg: [50, 90], rollDeg: [-5, 5], rise: [-0.1, 0.35], aimDy: [-0.1, 0.3], aspect: { '16:9': 0.8, '4:3': 0.2 }, proportions: [0.85, 1.15], wzNoise: opts.wzNoise || null, noise: 'CAP-5 fitted model via makeNoise/paperReading' },
        streams: kept.map((st) => ({ ...st.meta })),
        counts: { rows, features: F, targets: T_N, byRole: Object.fromEntries(Object.keys(ROW_ROLE).map((ro) => [ro, kept.filter((st) => st.meta.role === ro).reduce((n, st) => n + st.rows.length, 0)])) },
    };
    set.leak = leakCheck(set);
    set.cost = { buildMs: Date.now() - started };
    const id = `${spec.name}-${crypto.createHash('sha256').update(JSON.stringify(set.sources.map((s) => [s.id, s.role])) + set.made).digest('hex').slice(0, 8)}`;
    set.id = id;
    if (!fs.existsSync(spec.out)) fs.mkdirSync(spec.out, { recursive: true, mode: 0o700 });
    const part = path.join(spec.out, `.${id}.part-${process.pid}`), dir = path.join(spec.out, id);
    fs.mkdirSync(part, { mode: 0o700 });
    const w = (name, data) => fs.writeFileSync(path.join(part, name), data, { mode: 0o600, flag: 'wx' });
    w('x.f32', Buffer.from(X.buffer)); w('y.f32', Buffer.from(Y.buffer)); w('m.u8', Buffer.from(M.buffer)); w('rows.i32', Buffer.from(I.buffer));
    w('set.json', JSON.stringify(set));
    fs.renameSync(part, dir);
    return { dir, set };
}

module.exports = {
    toFrame, virtualCamera, CONTACTS, chestFrame, chestCross, inChest, rotZ, mulRR, proportioned, PROPORTIONS, LAYOUT, TARGETS, F, T_N, partnerName, mirrorMaps, applyMap,
    makeFeaturizer, targetsOf, truthInCamera, segCross, HIS, kindOf, noiseRendered, noiseOrigin, CLEAR_KIND, clearOf, trainable, motionIds, motionPrints, readFrames,
    lowerOffPicture, readSessionTruth, sceneTruthOf, inBand, leakCheck, ROW_ROLE, streamsOf, sceneSource, buildSet, inGit,
};
