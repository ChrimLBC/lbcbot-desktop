'use strict';

/**
 * A camera's real pace, and what to do about a slow one (Chris, 2026-12-24: his C920 promised 30 frames a second and sent 15 to 18, its
 * shutter held open 1/16 s each frame; set by hand in OBS, the camera had gone back to it by the time the app opened it). The pace is read
 * from the camera's own timestamps. A slow camera whose exposure can be set gets a fixed, short one. One
 * that is no faster for it gets the exposure it had back: something else is slow, and a darker picture would be for nothing.
 *
 * <p>Apart from the capture window so a Node test can drive it (test/vtuberCapturePace.test.js). Loaded by vtuberCapture.html as a plain
 * script (window.vtuberCapturePace) and by Node with require.
 */
(function (root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.vtuberCapturePace = api;
}(typeof self !== 'undefined' ? self : this, () => {
    /**
     * Slow: under `slowShare` of the promised rate for `windows` windows in a row. A gap over `gapUs` is a hiccup (the PC's or the USB's),
     * not a pace: the window starts again. Most gaps (`onTimeShare`) no longer than a frame: frames were lost on the way, and no exposure
     * brings those back. `gain`: how much faster counts as helped. `tries`: how often a camera that goes back is set again in a session.
     */
    const PACE = Object.freeze({ windowUs: 1e6, windows: 2, slowShare: 0.85, gapUs: 250e3, onTimeShare: 0.6, gain: 1.15, tries: 3 });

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
     * One camera's watch. frame(tsUs) answers null, or what to do: { rate, slow, act: null | 'set' | 'back' }. The window after 'set' is let
     * go (the camera is changing) and the next ones say whether it helped. set(false): it couldn't be set, so no more tries.
     */
    function makePace({ fps }) {
        const period = 1e6 / fps;
        let t0 = null, last = 0, n = 0, onTime = 0, skip = true, tries = 0, able = true, said = null, run = 0, sum = 0;
        // `before`: the pace that made it set, until judged; `kept`: the pace it was left at, once it helped.
        let before = 0, kept = 0, helped = false;
        const again = (ts) => { t0 = ts; last = ts; n = 0; onTime = 0; };
        return {
            set(ok) { if (!ok) { able = false; before = 0; } },
            frame(ts) {
                if (t0 === null || ts < last || ts - last > PACE.gapUs) { again(ts); return null; }
                n += 1;
                if (ts - last < 1.2 * period) onTime += 1;
                last = ts;
                const dt = ts - t0;
                if (dt < PACE.windowUs) return null;
                const rate = (n * 1e6) / dt, lost = onTime > PACE.onTimeShare * n;
                again(ts);
                if (skip) { skip = false; return null; } // (a camera's first second, or the one in which it was changed)
                const slowNow = rate < PACE.slowShare * fps;
                run = slowNow === (run < 0) && run !== 0 ? run + Math.sign(run) : slowNow ? -1 : 1;
                sum = Math.abs(run) === 1 ? rate : sum + rate;
                if (Math.abs(run) < PACE.windows) return null;
                const slow = run < 0, pace = sum / Math.abs(run);
                let act = null;
                if (before && slow && pace < PACE.gain * before) {
                    // (Once it has helped, a slow spell after is something else: the short exposure stays.)
                    able = false;
                    if (!helped) act = 'back';
                } else if (before) { kept = pace; helped = true; }
                else if (slow && !lost && able && tries < PACE.tries && (!kept || pace * PACE.gain < kept)) act = 'set';
                before = 0;
                if (act === 'set') { before = pace; kept = 0; tries += 1; }
                if (act) { skip = true; run = 0; }
                const news = act || slow !== said;
                said = slow;
                return news ? { rate: Math.round(pace * 10) / 10, slow, act } : null;
            },
        };
    }

    return { PACE, exposureFor, makePace };
}));
