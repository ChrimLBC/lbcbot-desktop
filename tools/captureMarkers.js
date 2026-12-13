'use strict';

/**
 * Stickers (HANDOFF-vtuber-capture CAP-7m): a second truth beside the markerless one, from coloured tape on the sleeves.
 *
 * Six stickers, three an arm, one colour a side (the person's own left and right). Each is a band of tape wrapped once round the sleeve,
 * so its centre sits on the limb's axis whichever way the arm turns: high on the upper arm (`shoulder`), just above the elbow (`elbow`),
 * where a watch sits (`wrist`). The names are NAMES' order everywhere: left shoulder, elbow, wrist, then the right's.
 *
 * - The finder (findInFrame): per view and frame, every pixel's colour against the two sides' (a 32³ table of hue, chroma and
 *   saturation), then the blobs of each side's colour (frameOf). The colour says the side: a prior that swaps sides can't swap ours
 *   (priorSides takes the prior's arm straight or swapped, whichever lies nearer that side's blobs). The names (nameFrames) are a
 *   per-side Viterbi over the clip: each frame's states are the ways to give up to three of its blobs to shoulder, elbow and wrist; a
 *   state costs the prior's distance (capped above a miss, so a far prior never names), the band's own shape (the shoulder-elbow and
 *   elbow-wrist pairs lie along the stripe), and the move from the frame before (gated; a gap past linkMs starts afresh). A band cut
 *   in two by an arm in front is merged back (mergePieces). The prior is 2D joints per view: the markerless truth projected (multi-view,
 *   capture-markers.js's default when there is one) or the reader's own. A sticker not found, or found with nothing to name it by, is null: not
 *   seen, never guessed.
 * - The sticker truth (markerSeries): each sticker triangulated on the session's grid with the session's calibration (CAP-4's weighted
 *   solve and refine), a view left out when leaving it out makes the rest agree (as the truth's leave-one-out), and fewer than two views:
 *   hidden that sample. Its 2D spots are the only per-view step: no per-view 3D guess goes into the triangulation (the Tencent rule).
 * - The offsets (solveOffsets), from the stickers alone, per session (functional joint centres, as gait labs find a hip):
 *   - the elbow E = b_el + le·u, u the upper arm's axis (shoulder band to elbow band): the wrist band, rigid on the forearm, keeps one
 *     distance from E however the elbow bends, so |d|² = F² − le² + 2·le·(d·u) with d = b_wr − b_el: a line fit gives le and F;
 *   - the shoulders S = b_sh − ls·u: the two shoulders keep one distance apart however the arms swing: ls left and right and the width
 *     by Gauss-Newton;
 *   - the wrist W = b_wr + lw·f, f the forearm's axis (E to the wrist band): nothing rigid sees past the wrist band, so lw is the
 *     placement's own (where a watch sits, OFFSETS.lw), and the markerless wrist's spot along f is reported beside it, never used.
 * - Slides (slides): the same rigid distances a window at a time; a band whose window moves off the session's by more than the line
 *   is flagged with the span, the band named by which distances moved.
 *
 * Pure functions, no files: tools/capture-markers.js reads and writes.
 */

const C = require('./captureCalib');

const NAMES = ['l_shoulder', 'l_elbow', 'l_wrist', 'r_shoulder', 'r_elbow', 'r_wrist'];
/** MediaPipe Pose's index of each sticker's joint (the prior), in NAMES' order. */
const POSE_OF = [11, 13, 15, 12, 14, 16];
/** The placement's own offsets (m): lw is where a watch sits (the wrist band's centre to the wrist's, along the forearm). */
const OFFSETS = Object.freeze({ lw: 0.02, ls: 0.06, le: 0.04 });
const FINDER_V = 3;

/* ---- Colour ------------------------------------------------------------------------------------------------------------------------- */

const hexRgb = (hex) => { const v = parseInt(String(hex).replace('#', ''), 16); return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; };
/** Hue (degrees), chroma and saturation (chroma over the max) of an 8-bit colour. */
function hsc(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), ch = mx - mn;
    if (ch <= 0) return { hue: 0, chroma: 0, sat: 0, max: mx };
    let h;
    if (mx === r) h = ((g - b) / ch) % 6; else if (mx === g) h = (b - r) / ch + 2; else h = (r - g) / ch + 4;
    h *= 60;
    if (h < 0) h += 360;
    return { hue: h, chroma: ch, sat: ch / mx, max: mx };
}
const hueGap = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/**
 * The colour model: each side's hue and the gates. spec.col {l, r} are the tapes' colours; tol the hue's half-width (degrees); minSat and
 * minChroma keep out the greys, the shadows and the skin's low chroma (each side's hue keeps out its hue).
 */
function colourModel(spec, { tol = 28, minSat = 0.38, minChroma = 34 } = {}) {
    const hues = ['l', 'r'].map((s) => hsc(...hexRgb(spec.col[s])).hue);
    if (hueGap(hues[0], hues[1]) < 2 * tol + 10) throw new Error(`the two sides' colours are too near in hue (${hues.map(Math.round).join(', ')})`);
    // (The table: 5 bits a channel, each cell judged at its centre.)
    const lut = new Uint8Array(32768);
    for (let r = 0; r < 32; r += 1) for (let g = 0; g < 32; g += 1) for (let b = 0; b < 32; b += 1) {
        const q = hsc(r * 8 + 4, g * 8 + 4, b * 8 + 4);
        if (q.chroma < minChroma || q.sat < minSat) continue;
        const dl = hueGap(q.hue, hues[0]), dr = hueGap(q.hue, hues[1]);
        if (dl <= tol && dl <= dr) lut[(r << 10) | (g << 5) | b] = 1;
        else if (dr <= tol) lut[(r << 10) | (g << 5) | b] = 2;
    }
    return { hues, tol, minSat, minChroma, lut };
}

/* ---- Blobs -------------------------------------------------------------------------------------------------------------------------- */

/**
 * The blobs of each side's colour in an RGB frame (rgb: w·h·3 bytes, rows top down): runs of one class joined to the row above's that
 * touch them (8-connected), each blob's area, centroid (px, pixel centres at whole numbers), bounding box and second moments. Blobs
 * under minArea px are dropped; small pieces within joinPx of a bigger blob of the same side are joined to it (a band cut by a fold).
 */
function blobsOf(rgb, w, h, model, { minArea = 10, joinPx = 5, maxRuns = 200000 } = {}) {
    const { lut } = model;
    const rx0 = [], rx1 = [], ry = [], rc = [], parent = [];
    let prevStart = 0, prevEnd = 0;
    const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    for (let y = 0; y < h; y += 1) {
        const rowStart = rx0.length;
        let x = 0, o = y * w * 3;
        while (x < w) {
            const c = lut[((rgb[o] >> 3) << 10) | ((rgb[o + 1] >> 3) << 5) | (rgb[o + 2] >> 3)];
            if (!c) { x += 1; o += 3; continue; }
            const x0 = x;
            while (x < w && lut[((rgb[o] >> 3) << 10) | ((rgb[o + 1] >> 3) << 5) | (rgb[o + 2] >> 3)] === c) { x += 1; o += 3; }
            const id = rx0.length;
            if (id >= maxRuns) return { sides: [[], []], overflow: true };
            rx0.push(x0); rx1.push(x - 1); ry.push(y); rc.push(c); parent.push(id);
            for (let q = prevStart; q < prevEnd; q += 1) {
                if (rc[q] !== c || rx1[q] < x0 - 1 || rx0[q] > x) continue;
                const a = find(q), b = find(id);
                if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
            }
        }
        prevStart = rowStart; prevEnd = rx0.length;
    }
    const acc = new Map();
    for (let i = 0; i < rx0.length; i += 1) {
        const root = find(i);
        let b = acc.get(root);
        if (!b) { b = { side: rc[i] - 1, area: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0, x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity }; acc.set(root, b); }
        const n = rx1[i] - rx0[i] + 1, y = ry[i], sx = ((rx0[i] + rx1[i]) * n) / 2;
        // (Σx² over a run a..b: Σ k² from a to b.)
        const sq = (k) => (k * (k + 1) * (2 * k + 1)) / 6, sxx = sq(rx1[i]) - (rx0[i] > 0 ? sq(rx0[i] - 1) : 0);
        b.area += n; b.sx += sx; b.sy += n * y; b.sxx += sxx; b.syy += n * y * y; b.sxy += sx * y;
        if (rx0[i] < b.x0) b.x0 = rx0[i]; if (rx1[i] > b.x1) b.x1 = rx1[i]; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
    }
    const sides = [[], []];
    for (const b of acc.values()) sides[b.side].push(b);
    for (const list of sides) {
        list.sort((a, b) => b.area - a.area);
        // (Join a piece to the biggest blob of its side whose box it touches within joinPx, when it is under a third of that blob.)
        for (let i = list.length - 1; i > 0; i -= 1) {
            const p = list[i];
            for (let k = 0; k < i; k += 1) {
                const q = list[k];
                if (p.area * 3 > q.area || p.x0 > q.x1 + joinPx || p.x1 < q.x0 - joinPx || p.y0 > q.y1 + joinPx || p.y1 < q.y0 - joinPx) continue;
                for (const f of ['area', 'sx', 'sy', 'sxx', 'syy', 'sxy']) q[f] += p[f];
                q.x0 = Math.min(q.x0, p.x0); q.x1 = Math.max(q.x1, p.x1); q.y0 = Math.min(q.y0, p.y0); q.y1 = Math.max(q.y1, p.y1);
                list.splice(i, 1);
                break;
            }
        }
    }
    const out = sides.map((list) => list.filter((b) => b.area >= minArea).map((b) => {
        const u = b.sx / b.area, v = b.sy / b.area;
        const cxx = b.sxx / b.area - u * u, cyy = b.syy / b.area - v * v, cxy = b.sxy / b.area - u * v;
        const tr = cxx + cyy, det = cxx * cyy - cxy * cxy, disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
        return { side: b.side, u, v, area: b.area, box: [b.x0, b.y0, b.x1, b.y1], long: Math.sqrt(Math.max(0, tr / 2 + disc)), short: Math.sqrt(Math.max(0, tr / 2 - disc)), ang: 0.5 * Math.atan2(2 * cxy, cxx - cyy) };
    }));
    return { sides: out, overflow: false };
}

/* ---- Naming ------------------------------------------------------------------------------------------------------------------------- */

/**
 * The reader's joints in a frame as the finder's prior: [u, v] | null in NAMES' order (px, pixel centres at whole numbers), from Pose's
 * image points at visibility ≥ minVis, and the frame's scale in px: the shoulders apart, else an upper arm × 1.4, else `scale` × the
 * frame's width.
 */
function priorOf(row, { minVis = 0.3, scale = 0.135 } = {}) {
    const img = row && row.pose && row.pose.img, W = row && row.w, H = row && row.h;
    const pts = POSE_OF.map((j) => (img && img[j] && img[j][3] >= minVis ? [img[j][0] * W - 0.5, img[j][1] * H - 0.5] : null));
    const d = (a, b) => (pts[a] && pts[b] ? Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]) : 0);
    const arm = Math.max(d(0, 1), d(3, 4)), sw = d(0, 3);
    const raw = sw > 0.02 * W ? sw : arm > 0.02 * W ? 1.4 * arm : scale * (W || 1920);
    // (A reader that is wrong is wrong in its size too: the scale is kept to a person's at 1-4 m.)
    return { pts, scale: Math.min(0.3 * (W || 1920), Math.max(0.06 * (W || 1920), raw)) };
}

/** Every injective way of giving each of `joints` (0-3 of them) one of `n` blobs or none: [blob index | -1] lists. */
function assignments(n, joints) {
    const out = [];
    const rec = (k, used, cur) => {
        if (k === joints) { out.push(cur.slice()); return; }
        cur.push(-1); rec(k + 1, used, cur); cur.pop();
        for (let b = 0; b < n; b += 1) if (!(used & (1 << b))) { cur.push(b); rec(k + 1, used | (1 << b), cur); cur.pop(); }
    };
    rec(0, 0, []);
    return out;
}
const COMBOS = [0, 1, 2, 3, 4, 5].map((n) => assignments(n, 3));


/** The naming's weights (costs in squared sigmas): see nameSeq. */
const NAMING = Object.freeze({ maxBlobs: 4, readerSigma: 0.35, readerCap: 9, miss: 6, mergeScale: 0.25, mergeAlong: 0.8, structure: 2, elongated: 1.6, moveSigma: 0.12, moveGate: 4, appear: 3, linkMs: 200 });

/** A band's stripe runs across its limb: how far the line a→b is from across each listed blob's long axis (0 across, 1 along). */
function alongness(a, b, blobs, el) {
    const dx = b.u - a.u, dy = b.v - a.v, L = Math.hypot(dx, dy);
    if (L < 1e-6) return 0;
    let c = 0;
    for (const q of blobs) if (q.short > 0 && q.long / q.short >= el) c += Math.abs((dx * Math.cos(q.ang) + dy * Math.sin(q.ang)) / L);
    return c;
}

/** The cost of naming one side's three joints with blob list `a` ([blob index | -1] ×3) in a frame: the reader's prior and the shape. */
function emission(cand, a, P, scale, o) {
    let cost = 0;
    const sr = o.readerSigma * scale;
    for (let q = 0; q < 3; q += 1) {
        if (a[q] < 0) { cost += o.miss; continue; }
        const b = cand[a[q]];
        // (No reader joint: naming it costs as much as not, so only frames around it can name it.)
        cost += P[q] ? Math.min(o.readerCap, ((b.u - P[q][0]) ** 2 + (b.v - P[q][1]) ** 2) / (sr * sr)) : o.miss;
    }
    // (The shoulder and elbow bands share the upper arm: the line between them runs across both stripes; the elbow to the wrist band's
    // line runs across the wrist band's.)
    if (a[0] >= 0 && a[1] >= 0) cost += o.structure * alongness(cand[a[0]], cand[a[1]], [cand[a[0]], cand[a[1]]], o.elongated);
    if (a[1] >= 0 && a[2] >= 0) cost += o.structure * alongness(cand[a[1]], cand[a[2]], [cand[a[2]]], o.elongated);
    return cost;
}

/**
 * Names a side's bands over a camera's frames (frames: [{at, blobs: [the side's blobs], P: its three prior joints | nulls, scale}]):
 * the best path (Viterbi) through each frame's ways of naming them (COMBOS), each frame's cost its emission (the reader's prior, capped
 * so a reader that is far off costs every naming alike; the bands' shape) and each step's the joints' moves between frames (squared in
 * moveSigma × scale a 30 fps frame, cut at moveGate sigmas), a joint appearing or going `appear`. A gap over linkMs starts afresh.
 * Returns per frame [blob | null ×3].
 */
function nameSeq(frames, opts = {}) {
    const o = { ...NAMING, ...opts }, n = frames.length;
    if (!n) return [];
    const cands = frames.map((f) => f.blobs.slice(0, o.maxBlobs)), combos = cands.map((c) => COMBOS[c.length]);
    let prev = combos[0].map((a) => emission(cands[0], a, frames[0].P, frames[0].scale, o));
    const back = [null];
    for (let t = 1; t < n; t += 1) {
        const ca = cands[t - 1], cb = cands[t], A = combos[t - 1], B = combos[t], f = frames[t];
        const dt = f.at - frames[t - 1].at, linked = dt > 0 && dt <= o.linkMs;
        const sm = Math.max(4, o.moveSigma * f.scale * Math.max(0.5, dt / 33.3)), gate2 = (o.moveGate * sm) ** 2;
        let minPrev = Infinity, argMin = 0;
        for (let i = 0; i < A.length; i += 1) if (prev[i] < minPrev) { minPrev = prev[i]; argMin = i; }
        const cur = new Float64Array(B.length), bk = new Int32Array(B.length);
        for (let j = 0; j < B.length; j += 1) {
            const b = B[j], em = emission(cb, b, f.P, f.scale, o);
            if (!linked) { cur[j] = minPrev + em; bk[j] = argMin; continue; }
            let best = Infinity, arg = argMin;
            for (let i = 0; i < A.length; i += 1) {
                if (prev[i] >= best) continue;
                const a = A[i];
                let c = prev[i];
                for (let q = 0; q < 3 && c < best; q += 1) {
                    if (a[q] < 0 && b[q] < 0) continue;
                    if (a[q] < 0 || b[q] < 0) { c += o.appear; continue; }
                    const d2 = (ca[a[q]].u - cb[b[q]].u) ** 2 + (ca[a[q]].v - cb[b[q]].v) ** 2;
                    c = d2 > gate2 ? Infinity : c + d2 / (sm * sm);
                }
                if (c < best) { best = c; arg = i; }
            }
            cur[j] = best + em; bk[j] = arg;
        }
        prev = cur; back.push(bk);
    }
    const out = new Array(n);
    let k = 0;
    for (let i = 1; i < prev.length; i += 1) if (prev[i] < prev[k]) k = i;
    for (let t = n - 1; t >= 0; t -= 1) {
        out[t] = combos[t][k].map((x) => (x >= 0 ? cands[t][x] : null));
        if (t > 0) k = back[t][k];
    }
    return out;
}

/**
 * The reader's prior for each side in a frame, its sides taken as read or exchanged (a reader that swapped): whichever lets both sides'
 * bands sit nearer it (each side's best static naming, summed). Returns {P: [three joints ×2], swapped}.
 */
function priorSides(sides, prior, opts = {}) {
    const o = { ...NAMING, ...opts }, reader = (s) => [0, 1, 2].map((q) => prior.pts[s * 3 + q]);
    let best = null;
    for (const swap of [false, true]) {
        const P = [0, 1].map((s) => reader(swap ? 1 - s : s));
        let cost = 0;
        for (const s of [0, 1]) {
            const cand = sides[s].slice(0, o.maxBlobs);
            cost += Math.min(...COMBOS[cand.length].map((a) => emission(cand, a, P[s], prior.scale, { ...o, structure: 0 })));
        }
        if (!best || cost < best.cost - 1e-9) best = { cost, P, swapped: swap };
    }
    return best;
}

/** A frame's blobs and the prior for nameSeq: {at, sides, P, scale, swapped, overflow}. */
function frameOf(rgb, w, h, model, prior, at = 0, opts = {}) {
    const { sides, overflow } = blobsOf(rgb, w, h, model, opts);
    const ps = priorSides(sides, prior, opts);
    return { at, sides, P: ps.P, scale: prior.scale, swapped: ps.swapped, overflow };
}

/**
 * A band cut in two by something in front of it (a forearm across it): the named piece takes in its side's unnamed pieces lying along its
 * stripe within mergeScale × the frame's scale, the centre then the pieces' (area-weighted) as the whole band's would be.
 */
function mergePieces(picked, blobs, scale, o) {
    const used = new Set(picked.filter(Boolean));
    return picked.map((b) => {
        if (!b) return null;
        let area = b.area, su = b.u * b.area, sv = b.v * b.area;
        for (const p of blobs) {
            if (used.has(p) || p.area > 2 * b.area) continue;
            const dx = p.u - b.u, dy = p.v - b.v, L = Math.hypot(dx, dy);
            if (L > o.mergeScale * scale) continue;
            // (Along the stripe: the line between the pieces runs with the named piece's long axis, or the other piece's.)
            const along = (q) => q.short > 0 && q.long / q.short >= o.elongated && Math.abs((dx * Math.cos(q.ang) + dy * Math.sin(q.ang)) / L) >= o.mergeAlong;
            if (!along(b) && !along(p)) continue;
            // (Not nearer another named band.)
            if (picked.some((q) => q && q !== b && Math.hypot(p.u - q.u, p.v - q.v) < L)) continue;
            used.add(p); area += p.area; su += p.u * p.area; sv += p.v * p.area;
        }
        return area === b.area ? b : { ...b, u: su / area, v: sv / area, area };
    });
}

/** Names a camera's frames (frameOf's): the six stickers [u, v, area] | null a frame, NAMES' order. */
function nameFrames(frames, opts = {}) {
    const o = { ...NAMING, ...opts };
    const per = [0, 1].map((s) => nameSeq(frames.map((f) => ({ at: f.at, blobs: f.sides[s], P: f.P[s], scale: f.scale })), o));
    return frames.map((f, t) => [0, 1].flatMap((s) => mergePieces(per[s][t], f.sides[s], f.scale, o)).map((b) => (b ? [b.u, b.v, b.area] : null)));
}

/** The finder on one frame alone (no frames around it): the six stickers [u, v, area] | null in NAMES' order. */
function findInFrame(rgb, w, h, model, prior, opts = {}) {
    const f = frameOf(rgb, w, h, model, prior, 0, opts);
    return { m: nameFrames([f], opts)[0], blobs: f.sides.map((l) => l.length), overflow: f.overflow, swapped: f.swapped };
}

/* ---- The sticker truth -------------------------------------------------------------------------------------------------------------- */

/** A camera's finder rows as a track: at (session ms), pos (px) and ok per sticker, in frame order. */
function markerTrack(rows, cam) {
    const list = rows.filter((x) => Number.isFinite(x.at) && Array.isArray(x.m)).sort((a, b) => a.at - b.at);
    const n = list.length, J = 6, at = new Float64Array(n), pos = new Float32Array(n * J * 2), ok = new Uint8Array(n * J), area = new Float32Array(n * J);
    list.forEach((r, i) => {
        at[i] = r.at;
        r.m.forEach((q, j) => { if (q) { pos[(i * J + j) * 2] = q[0]; pos[(i * J + j) * 2 + 1] = q[1]; ok[i * J + j] = 1; area[i * J + j] = q[2] || 0; } });
    });
    const gaps = [];
    for (let i = 1; i < n; i += 1) gaps.push(at[i] - at[i - 1]);
    gaps.sort((a, b) => a - b);
    return { k: cam.k, n, J, at, pos, ok, area, dt: gaps.length ? gaps[gaps.length >> 1] : 1000 / (cam.fps || 30) };
}

/** A track's sticker j at time t: between the two frames around t when both found it (linear), else the nearer within half a frame. */
function sampleMarker(tr, j, t) {
    const k = C.frameAt(tr, t);
    const get = (i) => (i >= 0 && i < tr.n && tr.ok[i * 6 + j] ? [tr.pos[(i * 6 + j) * 2], tr.pos[(i * 6 + j) * 2 + 1]] : null);
    const a = get(k), b = get(k + 1);
    if (a && b && tr.at[k + 1] - tr.at[k] <= 1.6 * tr.dt) {
        const f = (t - tr.at[k]) / (tr.at[k + 1] - tr.at[k]);
        return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    }
    if (a && t - tr.at[k] <= 0.5 * tr.dt) return a;
    if (b && tr.at[k + 1] - t <= 0.5 * tr.dt) return b;
    return null;
}

/**
 * The stickers triangulated on a grid: X (m, the calibration's axes) per sample and sticker, its views and its worst reprojection (px).
 * cams: solver cameras with d (each camera's offset on the session clock, as the truth's); grid {t0, step, n}. With three or more views
 * each is left out in turn; when leaving one out brings the rest within looPx and it was over looPx itself, it is dropped (a misfound
 * spot). Under two views: hidden (null).
 */
function markerSeries(tracks, cams, grid, { looPx = 6, maxPx = 12 } = {}) {
    const n = grid.n, X = new Float64Array(n * 6 * 3).fill(NaN), nv = new Uint8Array(n * 6), err = new Float32Array(n * 6).fill(NaN), dropped = new Uint8Array(n * 6);
    const P = C.newProj(false);
    const reproj = (views, Xp) => views.map((o) => (C.projJ(o.cam, Xp, P) ? Math.hypot(P.u - o.u, P.v - o.v) : Infinity));
    for (let i = 0; i < n; i += 1) {
        const tau = grid.t0 + i * grid.step;
        for (let j = 0; j < 6; j += 1) {
            let views = [];
            tracks.forEach((tr, c) => { const s = sampleMarker(tr, j, tau + cams[c].d); if (s) views.push({ c, cam: cams[c], u: s[0], v: s[1], w: 1 }); });
            if (views.length < 2) continue;
            let Xp = C.triangulate(views, { refine: 6, c: 6 });
            if (!Xp) continue;
            let e = reproj(views, Xp);
            if (views.length >= 3 && Math.max(...e) > looPx) {
                let bestDrop = -1, bestMax = Infinity;
                for (let q = 0; q < views.length; q += 1) {
                    const rest = views.filter((_, k) => k !== q), Xq = C.triangulate(rest, { refine: 6, c: 6 });
                    if (!Xq) continue;
                    const m = Math.max(...reproj(rest, Xq));
                    if (m < bestMax) { bestMax = m; bestDrop = q; }
                }
                if (bestDrop >= 0 && bestMax <= looPx) {
                    views = views.filter((_, k) => k !== bestDrop);
                    Xp = C.triangulate(views, { refine: 6, c: 6 });
                    e = reproj(views, Xp);
                    dropped[i * 6 + j] = 1;
                }
            }
            const worst = Math.max(...e);
            if (!(worst <= maxPx)) continue;
            X.set(Xp, (i * 6 + j) * 3);
            nv[i * 6 + j] = views.length;
            err[i * 6 + j] = worst;
        }
    }
    return { n, grid, X, nv, err, dropped };
}

const at3 = (s, i, j) => (Number.isFinite(s.X[(i * 6 + j) * 3]) ? [s.X[(i * 6 + j) * 3], s.X[(i * 6 + j) * 3 + 1], s.X[(i * 6 + j) * 3 + 2]] : null);

/* ---- Offsets and joints ------------------------------------------------------------------------------------------------------------- */

const med = (a) => C.quantile(a, 0.5);
/** A robust line y = a + b·x: least squares, then again on the points within 3 MADs (twice). */
function robustLine(xs, ys) {
    let keep = xs.map(() => true), a = 0, b = 0;
    for (let round = 0; round < 3; round += 1) {
        let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
        xs.forEach((x, i) => { if (!keep[i]) return; n += 1; sx += x; sy += ys[i]; sxx += x * x; sxy += x * ys[i]; });
        const den = n * sxx - sx * sx;
        if (n < 3 || Math.abs(den) < 1e-18) break;
        b = (n * sxy - sx * sy) / den; a = (sy - b * sx) / n;
        const res = xs.map((x, i) => Math.abs(ys[i] - a - b * x)), mad = med(res.filter((_, i) => keep[i])) || 1e-9;
        keep = res.map((r) => r <= 3 * 1.4826 * mad);
    }
    return { a, b, n: keep.filter(Boolean).length };
}

/**
 * The sticker-to-joint offsets of a session, from the stickers alone (see the header). Returns per side {le, F, ls, lw, n, range} and the
 * shoulders' width. minRange (m): the spread of d·u the elbow's line needs (else le is the placement's own, `solved: false`).
 */
function solveOffsets(series, { lw = OFFSETS.lw, minRange = 0.06, minN = 50 } = {}) {
    const out = { sides: {}, width: null };
    const uAt = [];
    for (const s of [0, 1]) {
        const xs = [], ys = [];
        for (let i = 0; i < series.n; i += 1) {
            const bs = at3(series, i, s * 3), be = at3(series, i, s * 3 + 1), bw = at3(series, i, s * 3 + 2);
            if (!bs || !be || !bw) continue;
            const u = C.unit(C.sub(be, bs)), d = C.sub(bw, be), x = C.dot(d, u), y = C.dot(d, d);
            if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); }
        }
        const range = xs.length ? C.quantile(xs, 0.95) - C.quantile(xs, 0.05) : 0;
        let le = OFFSETS.le, F = null, solved = false;
        if (xs.length >= minN && range >= minRange) {
            const L = robustLine(xs, ys);
            // (Kept only when it is a forearm's: a bad fit falls back to the placement's, never NaN through every elbow and wrist.)
            if (Number.isFinite(L.b / 2) && L.b / 2 > -0.05 && L.b / 2 < 0.15) { le = L.b / 2; F = Math.sqrt(Math.max(0, L.a + le * le)); solved = true; }
        }
        if (F === null) { const f = []; xs.forEach((x, i) => f.push(Math.sqrt(Math.max(0, ys[i] - 2 * le * x + le * le)))); F = f.length ? med(f) : null; }
        out.sides[s ? 'r' : 'l'] = { le, F, lw, ls: OFFSETS.ls, n: xs.length, range, solvedLe: solved, solvedLs: false };
        uAt.push(s);
    }
    // (The shoulders: S = b_sh − ls·u each side; ls left, ls right and the width w minimising Σ(|S_L − S_R| − w)², Gauss-Newton.)
    const rows = [];
    for (let i = 0; i < series.n; i += 1) {
        const q = [0, 1, 3, 4].map((j) => at3(series, i, j));
        if (q.every(Boolean)) rows.push({ bl: q[0], ul: C.unit(C.sub(q[1], q[0])), br: q[2], ur: C.unit(C.sub(q[3], q[2])) });
    }
    if (rows.length >= minN) {
        let p = [OFFSETS.ls, OFFSETS.ls, 0];
        const diff = (r, pp) => C.sub(C.sub(r.bl, C.scale(r.ul, pp[0])), C.sub(r.br, C.scale(r.ur, pp[1])));
        p[2] = med(rows.map((r) => C.norm(diff(r, p))));
        // (The conditioning: how far the upper arms' axes swing along the shoulder line; without swing the lengths stay the placement's.)
        const swing = rows.map((r) => { const e = C.unit(diff(r, p)); return [C.dot(r.ul, e), C.dot(r.ur, e)]; });
        const spread = [0, 1].map((k) => C.quantile(swing.map((x) => x[k]), 0.95) - C.quantile(swing.map((x) => x[k]), 0.05));
        if (Math.min(...spread) >= 0.3) {
            for (let it = 0; it < 30; it += 1) {
                const H = new Float64Array(9), step = [0, 0, 0];
                for (const r of rows) {
                    const D = diff(r, p), len = C.norm(D), e = C.scale(D, 1 / len), f = len - p[2];
                    const J = [-C.dot(e, r.ul), C.dot(e, r.ur), -1];
                    for (let a = 0; a < 3; a += 1) { step[a] -= J[a] * f; for (let b = 0; b < 3; b += 1) H[a * 3 + b] += J[a] * J[b]; }
                }
                for (let a = 0; a < 3; a += 1) H[a * 4] += 1e-9 * rows.length;
                if (!C.cholesky(H, 3)) break;
                C.cholSolve(H, 3, step);
                p = p.map((x, a) => x + step[a]);
                if (Math.hypot(...step) < 1e-7) break;
            }
            if (p.every(Number.isFinite) && p[0] > -0.03 && p[0] < 0.15 && p[1] > -0.03 && p[1] < 0.15 && p[2] > 0.15 && p[2] < 0.7) {
                out.sides.l.ls = p[0]; out.sides.r.ls = p[1]; out.sides.l.solvedLs = true; out.sides.r.solvedLs = true;
            } else p = [OFFSETS.ls, OFFSETS.ls, med(rows.map((r) => C.norm(diff(r, [OFFSETS.ls, OFFSETS.ls]))))];
        }
        out.width = p[2];
        out.swing = spread;
    }
    return out;
}

/**
 * The joints from the stickers and the offsets: per sample, shoulder, elbow and wrist each side ([x, y, z] | null) in NAMES' order. A
 * joint needs its arm's shoulder and elbow bands (the upper arm's axis); the wrist also its band.
 */
function jointsOf(series, off) {
    const J = new Float64Array(series.n * 6 * 3).fill(NaN);
    for (let i = 0; i < series.n; i += 1) {
        for (const s of [0, 1]) {
            const o = off.sides[s ? 'r' : 'l'], bs = at3(series, i, s * 3), be = at3(series, i, s * 3 + 1), bw = at3(series, i, s * 3 + 2);
            if (!bs || !be) continue;
            const u = C.unit(C.sub(be, bs));
            const S = C.sub(bs, C.scale(u, o.ls)), E = C.add(be, C.scale(u, o.le));
            J.set(S, (i * 6 + s * 3) * 3); J.set(E, (i * 6 + s * 3 + 1) * 3);
            if (bw) J.set(C.add(bw, C.scale(C.unit(C.sub(bw, E)), o.lw)), (i * 6 + s * 3 + 2) * 3);
        }
    }
    return { n: series.n, grid: series.grid, X: J };
}

/**
 * Slides: per side, the rigid distances a window at a time (hz samples a second, `windowS` long): A = |b_el − b_sh| (two bands on one
 * bone) and F = |b_wr − E| (the forearm). A window whose median is off the session's by more than `line` (m) in both of two windows running
 * is a slide. A alone: the shoulder band; F alone: the wrist band; both: the elbow band (E rides on it). Returns [{name, from, to, shift}].
 */
function slides(series, off, { hz = 60, windowS = 3, line = 0.015, minN = 30 } = {}) {
    const out = [], per = Math.max(1, Math.round(hz * windowS));
    for (const s of [0, 1]) {
        const o = off.sides[s ? 'r' : 'l'], A = [], F = [];
        for (let i = 0; i < series.n; i += 1) {
            const bs = at3(series, i, s * 3), be = at3(series, i, s * 3 + 1), bw = at3(series, i, s * 3 + 2);
            A.push(bs && be ? C.norm(C.sub(be, bs)) : NaN);
            F.push(bs && be && bw ? C.norm(C.sub(bw, C.add(be, C.scale(C.unit(C.sub(be, bs)), o.le)))) : NaN);
        }
        const wins = [];
        for (let a = 0; a < series.n; a += per) {
            const pick = (v) => v.slice(a, a + per).filter(Number.isFinite);
            const pa = pick(A), pf = pick(F);
            wins.push({ from: a, to: Math.min(series.n, a + per), A: pa.length >= minN ? med(pa) : NaN, F: pf.length >= minN ? med(pf) : NaN });
        }
        const mA = med(A.filter(Number.isFinite)), mF = med(F.filter(Number.isFinite));
        const offA = wins.map((w) => Number.isFinite(w.A) && Math.abs(w.A - mA) > line), offF = wins.map((w) => Number.isFinite(w.F) && Math.abs(w.F - mF) > line);
        let k = 0;
        while (k < wins.length) {
            if (!offA[k] && !offF[k]) { k += 1; continue; }
            let e = k;
            while (e + 1 < wins.length && (offA[e + 1] || offF[e + 1])) e += 1;
            if (e > k) {
                const a = offA.slice(k, e + 1).filter(Boolean).length > (e - k + 1) / 2, f = offF.slice(k, e + 1).filter(Boolean).length > (e - k + 1) / 2;
                let joint = a && f ? 'elbow' : a ? 'shoulder' : 'wrist', or = null;
                const shift = med(wins.slice(k, e + 1).map((w) => (joint === 'wrist' ? w.F - mF : w.A - mA)).filter(Number.isFinite));
                if (joint === 'shoulder') {
                    // (A alone moved: the shoulder band, or the elbow band at a bend that hides it from F. le refitted on the span tells.)
                    const xs = [], ys = [];
                    for (let i = wins[k].from; i < wins[e].to; i += 1) {
                        const bs = at3(series, i, s * 3), be = at3(series, i, s * 3 + 1), bw = at3(series, i, s * 3 + 2);
                        if (!bs || !be || !bw) continue;
                        const u = C.unit(C.sub(be, bs)), d = C.sub(bw, be), x = C.dot(d, u), y = C.dot(d, d);
                        if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); }
                    }
                    if (o.solvedLe && xs.length >= minN && C.quantile(xs, 0.95) - C.quantile(xs, 0.05) >= 0.06 && Number.isFinite(shift)) {
                        const dLe = robustLine(xs, ys).b / 2 - o.le;
                        if (Math.abs(dLe + shift) < Math.abs(dLe)) joint = 'elbow';
                    } else or = 'elbow';
                }
                out.push({ name: `${s ? 'r' : 'l'}_${joint}`, ...(or ? { or: `${s ? 'r' : 'l'}_${or}` } : {}), from: wins[k].from, to: wins[e].to, shift });
            }
            k = e + 1;
        }
    }
    return out;
}

module.exports = {
    NAMES, POSE_OF, OFFSETS, FINDER_V, NAMING, hexRgb, hsc, hueGap, colourModel, blobsOf, priorOf, assignments, emission, nameSeq, priorSides, frameOf, nameFrames, findInFrame,
    markerTrack, sampleMarker, markerSeries, at3, robustLine, solveOffsets, jointsOf, slides,
};
