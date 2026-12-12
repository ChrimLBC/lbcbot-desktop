'use strict';

/**
 * Stream mode's motion gate (HANDOFF-vtuber-capture CAP-R, capture-plan.md §2.1): while he streams he mostly sits still, and an hour of
 * three cameras is about 15 GB. Each camera's picture is sampled five times a second at 64×36 (its luma); a sample whose share of cells
 * changed since the last is under `stillShare` is quiet. After `holdMs` of quiet the camera is still: from then on one frame a second is
 * encoded (the rest get a row marked still), until the first sample that moves, when every frame is encoded again. Each still stretch
 * (from the quiet's start to the first move) is a mark in session.json, gate on or off.
 *
 * <p>Apart from the capture window so a Node test can drive it on a reel (test/vtuberCaptureStream.test.js). Loaded by vtuberCapture.html
 * as a plain script (window.vtuberCaptureGate) and by Node with require.
 *
 * <p>The measure is the share of cells whose luma moved more than `cellDelta` (of 255): the 64×36 average already hides a camera's noise,
 * and a share, not a mean, keeps a small move (an arm's edge, about 10 cells) from drowning in a still room. Something always moving in
 * view (a monitor showing the game) keeps the gate open: it fails toward recording.
 */
(function (root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.vtuberCaptureGate = api;
}(typeof self !== 'undefined' ? self : this, () => {
    const GATE = Object.freeze({ w: 64, h: 36, everyMs: 200, cellDelta: 10, stillShare: 0.004, holdMs: 10000, keepEveryMs: 1000 });

    /** An RGBA picture's luma (BT.601 weights), one byte a pixel. */
    function lumaOf(rgba, n = rgba.length >> 2) {
        const out = new Uint8Array(n);
        for (let i = 0, p = 0; i < n; i += 1, p += 4) out[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
        return out;
    }

    /** The share of cells (0-1) that moved more than `delta` between two lumas of one size; 1 when they can't be compared. */
    function motionShare(a, b, delta = GATE.cellDelta) {
        if (!a || !b || a.length !== b.length || !a.length) return 1;
        let n = 0;
        for (let i = 0; i < a.length; i += 1) if (Math.abs(a[i] - b[i]) > delta) n += 1;
        return n / a.length;
    }

    /**
     * One camera's gate. `on` false: it only marks (every frame is kept). sample(t, luma) at session ms t answers an event or null:
     * { type: 'start', start } when the camera turns still (start: when its quiet began), { type: 'end', start, end } when it moves again.
     * keep(t): whether the frame in hand at t is encoded.
     */
    function makeGate({ on = true, holdMs = GATE.holdMs, keepEveryMs = GATE.keepEveryMs, stillShare = GATE.stillShare, cellDelta = GATE.cellDelta } = {}) {
        let still = false, quietSince = null, lastKept = -Infinity, prev = null, openAt = null;
        const gate = {
            get still() { return still; },
            get on() { return on; },
            sample(t, luma) {
                const share = prev ? motionShare(prev, luma, cellDelta) : 1;
                prev = luma;
                return gate.share(t, share);
            },
            /** A sample's share of moved cells, measured elsewhere (the test's reel). */
            share(t, share) {
                if (share >= stillShare) {
                    quietSince = null;
                    if (!still) return null;
                    still = false;
                    return { type: 'end', start: openAt, end: t };
                }
                if (quietSince === null) quietSince = t;
                if (!still && t - quietSince >= holdMs) {
                    still = true;
                    openAt = quietSince;
                    return { type: 'start', start: quietSince };
                }
                return null;
            },
            keep(t) {
                if (!on || !still || t - lastKept >= keepEveryMs) { lastKept = t; return true; }
                return false;
            },
        };
        return gate;
    }

    /**
     * A picture's light and sharpness, for the quick report (CAP-R): from its luma at `w`×`h` (320 wide in the report), the mean (0-255),
     * the share of pixels near black (under `dark`) and near white (over `bright`), and the variance of its Laplacian, the usual focus
     * measure: a sharp picture's edges give a high one, a soft or motion-blurred one a low one.
     */
    function lightOf(luma, w, h, { dark = 40, bright = 235 } = {}) {
        const n = w * h;
        if (!luma || luma.length < n || w < 3 || h < 3) return null;
        let sum = 0, lo = 0, hi = 0;
        for (let i = 0; i < n; i += 1) { const v = luma[i]; sum += v; if (v < dark) lo += 1; else if (v > bright) hi += 1; }
        let s1 = 0, s2 = 0, m = 0;
        for (let y = 1; y < h - 1; y += 1) {
            for (let x = 1; x < w - 1; x += 1) {
                const i = y * w + x;
                const l = 4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - w] - luma[i + w];
                s1 += l; s2 += l * l; m += 1;
            }
        }
        const mean = s1 / m;
        return { luma: sum / n, dark: lo / n, bright: hi / n, sharp: s2 / m - mean * mean };
    }

    return { GATE, lumaOf, motionShare, makeGate, lightOf };
}));
