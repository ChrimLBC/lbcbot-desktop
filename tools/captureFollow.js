'use strict';

/**
 * The following squares' maths (HANDOFF-vtuber-capture CAP-7h), in Node so the tests reach it: where each hand's and the head's square goes
 * in every picture, taken from a whole-picture reading's body; a square's points back in the whole picture; which arm each hand is on; the
 * finished row. tools/capture-read.js --follow cuts the squares and reads them.
 *
 * Why: a hand read from the whole picture is found only when it fills enough of it (measured 2026-12-24, someone standing back
 * from three 1080p cameras: in 0 to 2% of the pictures; from a square that follows it, 63 to 81%; the face 0 and 66 to 86%). The pixels were
 * enough all along.
 *
 * Offline only: a square's place is a median and a mean over the pictures before AND after it (LATER_MS). Nothing here can run live.
 */

const crypto = require('crypto');

/** This mode's own version: a change to where the squares go, or what a row says, is a new number, so a new id and a new folder. */
const FOLLOW_V = 1;
const HAND_POINTS = 21;

/**
 * Sizes in reaches (reachOf), times in ms.
 *   handSide, headSide  a square's side; handSide 2.3 reaches is 2.6 middling forearms, headSide 1.6 is 1.8 (the measured sample's)
 *   nearWrist           a hand this near the body's wrist may be that arm's
 *   sameHand            two readings whose points lie this near on average are one hand
 *   sameArm             two hands whose wrists are nearer than this share of the body's own wrists' distance are one hand read twice
 *   upperArm, shoulders a forearm in upper arms and in shoulder widths (measured 2026-12-24, three cameras: 0.9 and 0.65 or a little under)
 *   reachMs             the forearm's length is taken from the pictures within this of the picture
 *   medianMs, headMs    a point's place is its median over the pictures within this (hands, head)
 *   smoothMs            the square's middle is then a bell-weighted mean over the pictures within this
 */
const FOLLOW = Object.freeze({ handSide: 2.3, headSide: 1.6, nearWrist: 0.8, sameHand: 0.12, sameArm: 0.5, upperArm: 0.9, shoulders: 0.65, reachMs: 3000, medianMs: 70, headMs: 105, smoothMs: 167 });
/** The furthest later picture a square's place looks at (its size: reachMs). */
const LATER_MS = FOLLOW.smoothMs + Math.max(FOLLOW.medianMs, FOLLOW.headMs);

/** This mode's id: the reading its squares come from, the tracker build (as captureReadLib's readerId) and the settings above. */
function followId({ from, source, mediapipe, modelsSha, delegate }, set = FOLLOW) {
    const what = crypto.createHash('sha256').update(`${FOLLOW_V}|${from}|${source}|${mediapipe}|${modelsSha}|${delegate}|${JSON.stringify(set)}`).digest('hex').slice(0, 8);
    return `f${FOLLOW_V}-fe${String(source).slice(0, 8)}-mp${mediapipe}-${String(delegate).toLowerCase()}-${what}`;
}

/** Pose's points: each arm's elbow, wrist, little knuckle, index knuckle, thumb knuckle; the head's 0 to 10. */
const ARMS = Object.freeze({ l: Object.freeze([13, 15, 17, 19, 21]), r: Object.freeze([14, 16, 18, 20, 22]) });
/** The hand's points that are the last four of those: its wrist, little, index and thumb knuckles. */
const HAND_AS_POSE = Object.freeze([0, 17, 5, 2]);
const HEAD = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const BODY_POINTS = 23;
const SIDES = Object.freeze(['l', 'r']);

const quantileOf = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN);
const medianOf = (list) => {
    if (!list.length) return NaN;
    const s = Float64Array.from(list).sort(), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** A reading row's body as the squares need it: { at, pts: [x, y] × 23 in the whole picture's pixels }, `pts` null with no body in it. */
function bodyOf(row) {
    const img = row.pose && row.pose.img;
    if (!img || img.length < BODY_POINTS) return { row: row.row, at: row.at, pts: null };
    const pts = new Float32Array(BODY_POINTS * 2);
    for (let i = 0; i < BODY_POINTS; i += 1) {
        const q = img[i];
        if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) return { row: row.row, at: row.at, pts: null };
        pts[i * 2] = q[0] * row.w; pts[i * 2 + 1] = q[1] * row.h;
    }
    return { row: row.row, at: row.at, pts };
}

/** For each of `at` (sorted), the span [from, to) of those within `ms` of it. */
function spans(at, ms) {
    const from = new Int32Array(at.length), to = new Int32Array(at.length);
    let a = 0, b = 0;
    for (let i = 0; i < at.length; i += 1) {
        while (at[a] < at[i] - ms) a += 1;
        while (b < at.length && at[b] <= at[i] + ms) b += 1;
        from[i] = a; to[i] = b;
    }
    return { from, to };
}

/**
 * The reach: how long a forearm across the view looks (px) about each picture, the size everything else is in. A limb never looks longer
 * than it is, only shorter as it points at the camera, so a picture's is the longest of what its forearms, upper arms and shoulders say;
 * the reach is those pictures' 80% point within reachMs, worked out once a second and drawn straight between. NaN where no body is near.
 */
function reachOf(bodies, { reachMs, upperArm, shoulders } = FOLLOW) {
    const out = new Float64Array(bodies.length).fill(NaN);
    if (!bodies.length) return out;
    const t0 = bodies[0].at, n = Math.ceil((bodies[bodies.length - 1].at - t0) / 1000) + 1;
    const len = [], at = [];
    for (const b of bodies) {
        if (!b.pts) continue;
        const long = (p, q) => Math.hypot(b.pts[p * 2] - b.pts[q * 2], b.pts[p * 2 + 1] - b.pts[q * 2 + 1]);
        at.push(b.at); len.push(Math.max(long(13, 15), long(14, 16), upperArm * long(11, 13), upperArm * long(12, 14), shoulders * long(11, 12)));
    }
    const knots = new Float64Array(n + 1);
    let a = 0, z = 0;
    for (let k = 0; k <= n; k += 1) {
        const t = t0 + k * 1000;
        while (a < at.length && at[a] < t - reachMs) a += 1;
        while (z < at.length && at[z] <= t + reachMs) z += 1;
        knots[k] = quantileOf(Float64Array.from(len.slice(a, Math.max(a, z))).sort(), 0.8);
    }
    for (let i = 0; i < bodies.length; i += 1) {
        const x = (bodies[i].at - t0) / 1000, k = Math.min(n - 1, Math.floor(x)), u = x - k;
        const p = knots[k], q = knots[k + 1];
        out[i] = Number.isFinite(p) && Number.isFinite(q) ? p + (q - p) * u : Number.isFinite(p) ? p : q;
    }
    return out;
}

/** A point's path: at each picture the middle of `pick(body)`'s points over the pictures within `ms`: Float64Array [x, y] a picture, NaN where none. */
function medianPath(bodies, at, ms, pick) {
    const { from, to } = spans(at, ms), out = new Float64Array(bodies.length * 2).fill(NaN), xs = [], ys = [];
    for (let i = 0; i < bodies.length; i += 1) {
        xs.length = 0; ys.length = 0;
        for (let j = from[i]; j < to[i]; j += 1) if (bodies[j].pts) for (const p of pick) { xs.push(bodies[j].pts[p * 2]); ys.push(bodies[j].pts[p * 2 + 1]); }
        if (xs.length) { out[i * 2] = medianOf(xs); out[i * 2 + 1] = medianOf(ys); }
    }
    return out;
}
/** A path smoothed by a bell (Hann) `ms` each way, over the pictures that have it. */
function smoothPath(path, at, ms) {
    const { from, to } = spans(at, ms), out = new Float64Array(path.length).fill(NaN);
    for (let i = 0; i < at.length; i += 1) {
        if (!Number.isFinite(path[i * 2])) continue;
        let x = 0, y = 0, w = 0;
        for (let j = from[i]; j < to[i]; j += 1) {
            if (!Number.isFinite(path[j * 2])) continue;
            const k = 0.5 + 0.5 * Math.cos((Math.PI * (at[j] - at[i])) / ms);
            x += k * path[j * 2]; y += k * path[j * 2 + 1]; w += k;
        }
        if (w > 0) { out[i * 2] = x / w; out[i * 2 + 1] = y / w; }
    }
    return out;
}

/**
 * Where the squares go, a picture at a time, from a camera's bodies (bodyOf, in any order): for each, in the order given, { row, reach,
 * arms: { l, r }, l, r, head }: a square [x, y, side] (its top left corner and side in whole pixels; it may hang over the picture's edge)
 * and an arm's wrist, little, index and thumb knuckles (px, each its median), or null where no body was read within medianMs of it. A side
 * goes in steps of 8 px and is never more than the picture's longer side.
 */
function planSquares(list, { w, h }, set = FOLLOW) {
    // (By time: a camera opened again can step back a little where one run of its clock ends. A row with no time gets no square.)
    const order = list.map((_, i) => i).filter((i) => Number.isFinite(list[i].at)).sort((a, b) => list[a].at - list[b].at);
    const bodies = order.map((i) => list[i]), at = Float64Array.from(bodies, (b) => b.at);
    const reach = reachOf(bodies, set), path = {}, arm = {};
    for (const s of SIDES) {
        const each = ARMS[s].slice(1).map((p) => medianPath(bodies, at, set.medianMs, [p]));
        arm[s] = each;
        path[s] = smoothPath(each[0].map((v, i) => (v + each[1][i] + each[2][i]) / 3), at, set.smoothMs);
    }
    path.head = smoothPath(medianPath(bodies, at, set.headMs, HEAD), at, set.smoothMs);
    const square = (p, i, size) => {
        const x = p[i * 2], y = p[i * 2 + 1];
        if (!Number.isFinite(x) || !(reach[i] > 0)) return null;
        const side = Math.max(32, Math.min(Math.floor(Math.max(w, h) / 8) * 8, Math.round((size * reach[i]) / 8) * 8));
        return [Math.round(x - side / 2), Math.round(y - side / 2), side];
    };
    const armAt = (each, i) => (Number.isFinite(each[0][i * 2]) ? each.map((p) => [p[i * 2], p[i * 2 + 1]]) : null);
    const out = list.map((b) => ({ row: b.row, reach: NaN, arms: { l: null, r: null }, l: null, r: null, head: null }));
    order.forEach((to, i) => {
        Object.assign(out[to], {
            reach: reach[i], arms: { l: armAt(arm.l, i), r: armAt(arm.r, i) },
            l: square(path.l, i, set.handSide), r: square(path.r, i, set.handSide), head: square(path.head, i, set.headSide),
        });
    });
    return out;
}

/**
 * How a square is drawn from the picture (w × h): [sx, sy, sw, sh, dx, dy, dw, dh] a drawImage. The part inside the picture as it is, and
 * past the picture's edge its last row or column of pixels carried on, so a hand at the edge isn't set against black.
 */
function drawsOf([x, y, side], w, h) {
    const parts = (at, size) => {
        const out = [], a = Math.min(side, Math.max(0, -at)), b = Math.max(0, Math.min(side, size - at));
        if (a > 0) out.push([0, 1, 0, a]);
        if (b > a) out.push([at + a, b - a, a, b - a]);
        if (side > Math.max(a, b)) out.push([size - 1, 1, Math.max(a, b), side - Math.max(a, b)]);
        return out;
    };
    const out = [];
    for (const [sy, sh, dy, dh] of parts(y, h)) for (const [sx, sw, dx, dw] of parts(x, w)) out.push([sx, sy, sw, sh, dx, dy, dw, dh]);
    return out;
}

/** A square's points (0..1 across it) as the whole picture's (0..1 across it), z in the picture's widths as MediaPipe gives a whole picture's. */
const outOfSquare = (img, [x, y, side], w, h) => img.map((q) => [(x + q[0] * side) / w, (y + q[1] * side) / h, q[2] == null ? q[2] : (q[2] * side) / w]);

const px = (q, w, h) => [q[0] * w, q[1] * h];
const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Which arm each hand is on, from the body and never from the hand model's own left or right (it's wrong in a quarter to a third of these
 * pictures). `found`: the hands read in either square, each { img (whole picture), ..., from: 'l' | 'r', square }; `plan`: the picture's
 * planSquares entry (its arms are medians, so a body read the wrong way round for one picture swaps nothing).
 *   Readings of one hand (both squares often hold both hands) count once, the one nearest its own square's middle kept. A hand may be an
 * arm's when its wrist is within nearWrist of that arm's; the arms then take the hands so that as many as can have one, never one hand
 * read twice for both (sameArm: of the wrists' distance, the medians' or this picture's own `body`'s, whichever is less, so hands that meet
 * for a moment in a clap stay two), and among those the way whose wrists and knuckles lie nearest the body's. Returns { l, r }: a hand of
 * `found`, or null.
 */
function sideHands(found, plan, { w, h }, set = FOLLOW, body = null) {
    const near = set.nearWrist * plan.reach, same = set.sameHand * plan.reach;
    const list = found.map((hand) => {
        const at = hand.img.map((q) => px(q, w, h)), [x, y, side] = hand.square;
        const mid = at.reduce((a, q) => [a[0] + q[0] / at.length, a[1] + q[1] / at.length], [0, 0]);
        return { hand, at, off: apart(mid, [x + side / 2, y + side / 2]) / side };
    }).sort((a, b) => a.off - b.off);
    const hands = [];
    for (const c of list) if (!hands.some((o) => o.at.reduce((a, q, i) => a + apart(q, c.at[i]), 0) / HAND_POINTS < same)) hands.push(c);
    const cost = (c, s) => {
        const arm = plan.arms[s];
        if (!arm || apart(c.at[0], arm[0]) > near) return Infinity;
        return HAND_AS_POSE.reduce((a, p, i) => a + apart(c.at[p], arm[i]) / HAND_AS_POSE.length, 0);
    };
    const wrist = (s) => Array.from(body.subarray(ARMS[s][1] * 2, ARMS[s][1] * 2 + 2));
    const least = plan.arms.l && plan.arms.r ? set.sameArm * Math.min(apart(plan.arms.l[0], plan.arms.r[0]), body ? apart(wrist('l'), wrist('r')) : Infinity) : 0;
    let best = { n: 0, cost: Infinity, l: null, r: null };
    for (const l of [null, ...hands]) {
        for (const r of [null, ...hands]) {
            if (l && r && (l === r || apart(l.at[0], r.at[0]) < least)) continue;
            const cl = l ? cost(l, 'l') : 0, cr = r ? cost(r, 'r') : 0, n = (l ? 1 : 0) + (r ? 1 : 0);
            if (!Number.isFinite(cl) || !Number.isFinite(cr)) continue;
            if (n > best.n || (n === best.n && cl + cr < best.cost)) best = { n, cost: cl + cr, l, r };
        }
    }
    return { l: best.l && best.l.hand, r: best.r && best.r.hand };
}

/**
 * A finished row: the whole picture's reading `base` (its times, its body, its arms' rest) with the hands and the face `got` from the
 * squares: { l, r: the hands read in each square ({ img, world, label, score } a hand, points 0..1 across the square), face, readMs, err }.
 */
function rowOf(base, plan, got, set = FOLLOW) {
    const w = base.w, h = base.h, found = [];
    for (const from of SIDES) {
        for (const one of (got && got[from]) || []) {
            if (one.img && one.img.length === HAND_POINTS && plan[from]) found.push({ ...one, img: outOfSquare(one.img, plan[from], w, h), from, square: plan[from] });
        }
    }
    const on = found.length ? sideHands(found, plan, { w, h }, set, bodyOf(base).pts) : { l: null, r: null };
    const hands = [], index = { l: -1, r: -1 };
    for (const s of SIDES) {
        if (!on[s]) continue;
        index[s] = hands.length;
        hands.push({ img: on[s].img, world: on[s].world, label: on[s].label, score: on[s].score, side: s, from: on[s].from });
    }
    let face = null;
    if (got && got.face && plan.head) {
        const [x, y, side] = plan.head, b = got.face.box;
        face = { ...got.face, box: b && b.every((v) => Number.isFinite(v)) ? [(x + b[0] * side) / w, (x + b[1] * side) / w, (y + b[2] * side) / h, (y + b[3] * side) / h] : null };
    }
    const err = got && !got.err && !base.state.err ? 0 : 1;
    return {
        ...base, readMs: got ? got.readMs : null, frame: null,
        state: { ...base.state, face: face ? 1 : 0, covered: null, handL: index.l, handR: index.r, err, made: 0 },
        face, hands: hands.length ? hands : null, squares: { l: plan.l, r: plan.r, head: plan.head },
    };
}

/** Is this reader id a following run's? */
const isFollowId = (id) => /^f\d+-/.test(id);

/** What a following run says of itself, in read.json and in each camera file's header: never taken for a live reading. */
function followNotes(base, set = FOLLOW) {
    return {
        v: FOLLOW_V, from: base, set: { ...set }, live: false, laterMs: LATER_MS,
        how: 'hands and face read from squares that follow them, placed by the body in the whole-picture reading named in `from`; each square\'s'
            + ' place uses pictures up to laterMs later, its size up to reachMs later, so this is offline only and says nothing of what live tracking sees',
        fields: 'times, pose, gate and the state\'s arms as in `from`; hands: at most one an arm, img in the whole picture, side the arm it is on'
            + ' (the person\'s own, from the body), label and score the hand model\'s own, from the square it was read in; state.handL / handR its'
            + ' place in hands; face.box in the whole picture, face.m seen by the head square\'s own camera (not the whole picture\'s);'
            + ' squares: [x, y, side] px; frame and state.covered not made; readMs the squares\' alone',
    };
}

module.exports = { FOLLOW_V, FOLLOW, LATER_MS, followId, isFollowId, ARMS, HEAD, HAND_AS_POSE, bodyOf, reachOf, planSquares, drawsOf, outOfSquare, sideHands, rowOf, followNotes };
