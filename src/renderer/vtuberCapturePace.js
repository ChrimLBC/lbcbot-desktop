'use strict';

/**
 * A camera's real pace, and what to do about a slow one (Chris, 2026-12-24: his C920 promised 30 frames a second and sent 15 to 18, its
 * shutter held open 1/16 s each frame; set by hand in OBS, the camera had gone back to it by the time the app opened it). The pace is read
 * from the camera's own timestamps, so it says what the camera sent. A slow camera whose exposure can be set gets a fixed, short one. One
 * that is no faster for it gets its automatic exposure back: something else is slow, and a darker picture would be for nothing.
 *
 * <p>Apart from the capture window so a Node test can drive it (test/vtuberCapturePace.test.js). Loaded by vtuberCapture.html as a plain
 * script (window.vtuberCapturePace) and by Node with require.
 */
(function (root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.vtuberCapturePace = api;
}(typeof self !== 'undefined' ? self : this, () => {
    /** Slow: under `slowShare` of the promised rate over a window. `tries`: how often a camera that goes back is set again in a session. */
    const PACE = Object.freeze({ windowUs: 2e6, slowShare: 0.85, tries: 3 });

    /**
     * The exposure for `fps` (exposureTime's unit, 100 µs), or null where it can't be set. The longest power of two of a second within 60%
     * of a frame (1/64 s at 30, 1/128 at 60): Windows' cameras take only those steps, and the picture stays as bright as it can.
     */
    function exposureFor(fps, caps) {
        const t = caps && caps.exposureTime;
        if (!(fps > 0) || !t || !Array.isArray(caps.exposureMode) || !caps.exposureMode.includes('manual')) return null;
        const want = Math.floor(1e4 * 2 ** Math.floor(Math.log2(0.6 / fps)));
        // (Its shortest is still too long for the rate: setting it would gain nothing.)
        if (!(t.min < 1e4 / fps) || !(t.max > 0)) return null;
        return Math.min(t.max, Math.max(t.min, want));
    }

    /**
     * One camera's watch. frame(tsUs) answers null, or what to do: { rate, slow, act: null | 'set' | 'back' }. After 'set' the next window
     * is let go (the camera is changing) and the one after says whether it helped. set(false): it couldn't be set, so no more tries.
     */
    function makePace({ fps }) {
        let t0 = null, n = 0, skip = true, tries = 0, judging = false, able = true, said = null;
        return {
            set(ok) { if (!ok) { able = false; judging = false; } },
            frame(ts) {
                if (t0 === null || ts < t0) { t0 = ts; n = 0; return null; }
                n += 1;
                const dt = ts - t0;
                if (dt < PACE.windowUs) return null;
                const rate = (n * 1e6) / dt;
                t0 = ts; n = 0;
                if (skip) { skip = false; return null; } // (a camera's first seconds, or the ones in which it was changed)
                const slow = rate < PACE.slowShare * fps;
                let act = null;
                if (slow && judging) { act = 'back'; able = false; } else if (slow && able && tries < PACE.tries) { act = 'set'; tries += 1; skip = true; }
                judging = act === 'set';
                const news = act || slow !== said;
                said = slow;
                return news ? { rate: Math.round(rate * 10) / 10, slow, act } : null;
            },
        };
    }

    return { PACE, exposureFor, makePace };
}));
