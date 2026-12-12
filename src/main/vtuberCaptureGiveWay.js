'use strict';

const { execFile } = require('child_process');

/**
 * The recording gives way to the stream (HANDOFF-vtuber-capture CAP-R, capture-plan.md risk 16): the PC that records is the PC that
 * streams, and the stream must never drop a frame for the recording. Main looks four times a second at two things:
 * - **the recording's own encoders** (the capture window's report): a frame waiting in an encoder longer than `encFrames` frame times, or
 *   `inFlightMax` frames waiting, means the video encoder (shared with OBS's: NVENC on his PC, the media engine on a Mac) or the GPU is
 *   full. It shows before OBS's own queue (16 frames) runs over, so it is the early sign;
 * - **OBS's own counters** (obs-websocket GetStats, twice a second, when the app is connected to an OBS on this computer): any frame OBS
 *   skipped (rendering lag or encoding lag) since the last look, and its render time near its frame budget.
 * A sign moves the recording one level down (at most one a second); a frame OBS skipped moves it two at once and holds it there 30 s
 * (doubling, up to 10 minutes, each time it happens again within the hold). After `calmMs` with no sign it steps back up one level.
 *
 * <p>The levels: 0 every frame; 1 every second frame; 2 every fourth; 3 none (the cameras stay open, every frame gets a row marked "gave
 * way"). Each halves what the recording asks of the encoder and the GPU.
 *
 * <p>Stream mode beside an OBS on this computer starts at `startLevel` and steps down one level every `rampMs` with no sign (a slow
 * start): every camera's encoder starting at once, each with a keyframe, made OBS skip before the first look could see it (CAP-R's Mac
 * run). Its cameras' encoders also start one at a time, `openGapMs` apart. The first sign ends the ramp; from there the rule is as above.
 */

/** The frames kept at each level: every Nth (0: none). */
const KEEP_EVERY = Object.freeze([1, 2, 4, 0]);
const MAX_LEVEL = KEEP_EVERY.length - 1;
const GIVE_WAY = Object.freeze({ lookMs: 250, obsEveryMs: 500, upEveryMs: 1000, calmMs: 20000, holdMs: 30000, holdMaxMs: 600000, renderShare: 0.8, encFrames: 4, inFlightMax: 6, startLevel: 2, rampMs: 4000, openGapMs: 1500 });

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * The rule. update(t, obs, own) at ms t: `obs` OBS's GetStats answer (renderSkippedFrames, outputSkippedFrames, averageFrameRenderTime,
 * activeFps) or null; `own` { encMs (the longest a frame waited in an encoder since the last look), inFlight (the most waiting), periodMs }
 * or null. Answers { level, changed, why, skipped }.
 */
function makeGiveWay(o = {}) {
    const c = { ...GIVE_WAY, ...o };
    const start = Number.isInteger(o.start) ? Math.max(0, Math.min(MAX_LEVEL, o.start)) : 0;
    // (waitRamp: the ramp's first step waits for rampFrom, the cameras all open; otherwise it counts from the first look.)
    let level = start, ramping = start > 0, waiting = start > 0 && o.waitRamp === true, first = true;
    let lastUp = -Infinity, lastChange = -Infinity, lastSign = -Infinity, lastSkip = -Infinity, holdUntil = -Infinity, hold = c.holdMs;
    let base = null, skippedAll = 0;
    return {
        get level() { return level; },
        get skipped() { return skippedAll; },
        /** The slow start's ramp counts from t (the cameras all open): no step down before then. The first call counts. */
        rampFrom(t) { if (waiting && fin(t)) { waiting = false; lastChange = Math.max(lastChange, t); } },
        update(t, obs, own) {
            // (A slow start's first step waits its ramp from the first look.)
            if (first) { first = false; if (ramping && !waiting) lastChange = Math.max(lastChange, t); }
            let skipped = 0, early = null;
            if (obs && typeof obs === 'object') {
                // (A reading missing a counter changes nothing: taken as 0, the next real one would count OBS's whole run as new skips.)
                if (fin(obs.renderSkippedFrames) && fin(obs.outputSkippedFrames)) {
                    const cur = { r: obs.renderSkippedFrames, o: obs.outputSkippedFrames };
                    // (Counters that went back: OBS restarted, or its output did. A new start, not a skip.)
                    if (base && cur.r >= base.r && cur.o >= base.o) skipped = (cur.r - base.r) + (cur.o - base.o);
                    base = cur;
                }
                // (The budget from OBS's set frame rate: a lagging OBS renders fewer frames, and its own rate would hide the lag.)
                const fps = fin(obs.fpsTarget) && obs.fpsTarget > 1 ? obs.fpsTarget : fin(obs.activeFps) && obs.activeFps > 1 ? obs.activeFps : 60;
                const budget = 1000 / fps;
                if (fin(obs.averageFrameRenderTime) && obs.averageFrameRenderTime > c.renderShare * budget) {
                    early = `OBS takes ${obs.averageFrameRenderTime.toFixed(1)} ms of its ${budget.toFixed(1)} ms a frame`;
                }
            }
            if (!early && own && fin(own.periodMs) && own.periodMs > 0
                && ((fin(own.encMs) && own.encMs > c.encFrames * own.periodMs) || (fin(own.inFlight) && own.inFlight >= c.inFlightMax))) {
                early = `the recording's encoder is behind (${Math.round(own.encMs || 0)} ms, ${own.inFlight || 0} waiting)`;
            }
            skippedAll += skipped;
            if (skipped > 0 || early) { ramping = false; lastSign = t; }
            let next = level, why = null;
            if (skipped > 0) {
                next = Math.min(MAX_LEVEL, level + 2);
                // (Again within the hold: twice as long. After the longest hold with no skip at all, back to the first.)
                if (t < holdUntil) hold = Math.min(c.holdMaxMs, hold * 2);
                else if (t - lastSkip >= c.holdMaxMs) hold = c.holdMs;
                lastSkip = t;
                holdUntil = t + hold;
                why = `OBS skipped ${skipped} frame${skipped === 1 ? '' : 's'}`;
            } else if (early && t - lastUp >= c.upEveryMs) {
                next = Math.min(MAX_LEVEL, level + 1);
                why = early;
            } else if (!early && level > 0 && t >= holdUntil
                && (ramping ? !waiting && t - lastChange >= c.rampMs : t - Math.max(lastChange, lastSign) >= c.calmMs)) {
                // (Calm counts from the last sign too: OBS straining at the top level moves nothing, and must not look calm.)
                next = level - 1;
                why = ramping ? 'starting up, no sign yet' : 'calm again';
            }
            if (next > level) lastUp = t;
            const changed = next !== level;
            if (changed) { lastChange = t; level = next; }
            return { level, changed, why: changed ? why : null, skipped };
        },
    };
}

/* ---- OBS on this computer ------------------------------------------------------------------------------------------------------------ */

/** Whether an OBS connection is to this computer: added as this PC's, or a loopback address. */
function isLocalObs(conn) {
    if (!conn || typeof conn !== 'object') return false;
    if (conn.local === true) return true;
    try { return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(conn.url).hostname); } catch { return false; }
}

/** OBS's set frame rate a bridge, read again every this long (GetVideoSettings: one call, not one a look). */
const VIDEO_EVERY_MS = 30000;
const videoOf = new WeakMap();

/** OBS's set frame rate (fpsNumerator / fpsDenominator), or null until it has answered once. */
function fpsTargetOf(b, now) {
    let v = videoOf.get(b);
    if (!v || now - v.at >= VIDEO_EVERY_MS) {
        v = { at: now, fps: v ? v.fps : null };
        videoOf.set(b, v);
        Promise.resolve().then(() => b.callWithin('GetVideoSettings')).then((r) => {
            if (r && fin(r.fpsNumerator) && fin(r.fpsDenominator) && r.fpsDenominator > 0 && r.fpsNumerator > 0) v.fps = r.fpsNumerator / r.fpsDenominator;
        }).catch(() => { /* unknown: the rate it renders stands in */ });
    }
    return v.fps;
}

/**
 * OBS's counters for the give-way: GetStats (a promise; null on failure or after 3 s) from the first connected OBS on this computer, the
 * one whose stream the recording shares a PC with, with its set frame rate as `fpsTarget`; null when there's none (an OBS on another PC
 * isn't slowed by this one's recording).
 */
function localObsStats(list, bridges, now = Date.now()) {
    for (const conn of Array.isArray(list) ? list : []) {
        const b = bridges && bridges.get(conn && conn.id);
        if (b && b.connected && isLocalObs(conn)) {
            const fps = fpsTargetOf(b, now);
            return Promise.resolve(b.callWithin('GetStats')).then((s) => (s && typeof s === 'object' ? { ...s, fpsTarget: fps } : s));
        }
    }
    return null;
}

/* ---- NVIDIA's encoder sessions (Windows) -------------------------------------------------------------------------------------------- */

/**
 * GeForce cards allow this many NVENC sessions at once, for the whole computer: 8 since the 2024 drivers (Video Codec SDK 12.2's
 * application note), 5 from driver 531 (2023), 3 before. Each camera recorded is one session; OBS's stream and its recording one each.
 */
const NVENC_LIMIT = 8;
/** Sessions left for OBS beyond what's in use at Record: a stream and a recording started after. */
const NVENC_RESERVE = 2;

/** nvidia-smi's `--query-gpu=encoder.stats.sessionCount --format=csv,noheader,nounits` read: the sessions in use on every GPU, or null. */
function parseNvencSessions(text) {
    const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;
    let n = 0;
    for (const l of lines) {
        if (!/^\d+$/.test(l)) return null;
        n += Number(l);
    }
    return n;
}

/** The cameras this computer's encoders can take with OBS's reserve kept: a number, or null when unknown (no NVIDIA card, no nvidia-smi). */
const nvencBudget = (inUse, limit = NVENC_LIMIT, reserve = NVENC_RESERVE) => (fin(inUse) ? Math.max(0, limit - inUse - reserve) : null);

/**
 * On Windows: the sessions NVIDIA's encoders have in use, from nvidia-smi (installed with the driver), within 3 s; null on any failure
 * or another system. Reads a counter only: it opens no session.
 */
function readNvencSessions({ platform = process.platform, run = execFile } = {}) {
    if (platform !== 'win32') return Promise.resolve(null);
    return new Promise((resolve) => {
        try {
            run('nvidia-smi', ['--query-gpu=encoder.stats.sessionCount', '--format=csv,noheader,nounits'], { timeout: 3000, windowsHide: true }, (err, out) => {
                resolve(err ? null : parseNvencSessions(out));
            });
        } catch {
            resolve(null);
        }
    });
}

module.exports = { KEEP_EVERY, MAX_LEVEL, GIVE_WAY, makeGiveWay, isLocalObs, localObsStats, NVENC_LIMIT, NVENC_RESERVE, parseNvencSessions, nvencBudget, readNvencSessions };
