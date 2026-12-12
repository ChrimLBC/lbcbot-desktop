'use strict';

// CAP-R: recording on the PC that streams. The give-way rule, stream mode's still gate, NVIDIA's encoder sessions, the quick report's
// counts, and a session the app never stopped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('../src/main/vtuberCapture');
const W = require('../src/main/vtuberCaptureGiveWay');
const G = require('../src/renderer/vtuberCaptureGate');
const R = require('../src/main/vtuberCaptureReport');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-capr-test-')); made.push(d); return d; };
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/* ---- The give-way rule ------------------------------------------------------------------------------------------------------------- */

const obsAt = (skipR = 0, skipO = 0, renderMs = 4, fps = 60) => ({ renderSkippedFrames: skipR, outputSkippedFrames: skipO, averageFrameRenderTime: renderMs, activeFps: fps });
const calm = { encMs: 20, inFlight: 1, periodMs: 33.3 };

test('give way: a frame OBS skipped moves the recording two levels at once and holds it; calm steps back one at a time', () => {
    const gw = W.makeGiveWay();
    assert.equal(gw.update(0, obsAt(10, 3), calm).changed, false, "the first look sets OBS's counters, it is not a skip");
    assert.deepEqual(gw.update(500, obsAt(10, 3), calm), { level: 0, changed: false, why: null, skipped: 0 });
    const r = gw.update(1000, obsAt(11, 3), calm);
    assert.equal(r.level, 2);
    assert.equal(r.skipped, 1);
    assert.match(r.why, /OBS skipped 1 frame$/);
    // (Held 30 s from the skip: no step back before, even calm.)
    for (let t = 1500; t < 31000; t += 500) assert.equal(gw.update(t, obsAt(11, 3), calm).level, 2, `held at ${t}`);
    // (Past the hold, 20 s calm since the last change: one level back, then one more 20 s later.)
    assert.equal(gw.update(31000, obsAt(11, 3), calm).level, 1);
    assert.equal(gw.update(40000, obsAt(11, 3), calm).level, 1, 'not 20 s since the last step');
    const back = gw.update(51000, obsAt(11, 3), calm);
    assert.deepEqual([back.level, back.why], [0, 'calm again']);
    assert.equal(gw.skipped, 1);
});

test('give way: an output skip counts as much as a render skip; two in a row reach none; a skip inside the hold doubles it', () => {
    const gw = W.makeGiveWay();
    gw.update(0, obsAt(0, 0), null);
    assert.equal(gw.update(500, obsAt(0, 4), null).level, 2, "OBS's encoder skipped");
    assert.equal(gw.update(1000, obsAt(1, 4), null).level, 3, 'every frame left out');
    assert.equal(gw.update(1500, obsAt(2, 4), null).level, 3, 'never past the last level');
    // (Skips at 500, 1000 and 1500, each in the last one's hold: 30 → 60 → 120 s from 1500.)
    assert.equal(gw.update(100000, obsAt(2, 4), null).level, 3, 'held 120 s');
    assert.equal(gw.update(121600, obsAt(2, 4), null).level, 2);
});

test("give way: OBS's counters going back (OBS or its output restarted) are not a skip", () => {
    const gw = W.makeGiveWay();
    gw.update(0, obsAt(50, 20), null);
    assert.equal(gw.update(500, obsAt(0, 0), null).level, 0);
    assert.equal(gw.update(1000, obsAt(0, 0), null).skipped, 0);
    assert.equal(gw.update(1500, obsAt(1, 0), null).level, 2, 'a skip after the restart counts');
});

test("give way: the early signs (OBS's render time near its budget, the recording's own encoder behind) step one level, at most once a second", () => {
    const gw = W.makeGiveWay();
    const slow = obsAt(0, 0, 14, 60); // (14 ms of a 16.7 ms frame: over 80%)
    gw.update(0, obsAt(0, 0), calm);
    let r = gw.update(250, slow, calm);
    assert.deepEqual([r.level, r.changed], [1, true]);
    assert.match(r.why, /OBS takes 14\.0 ms of its 16\.7 ms a frame/);
    assert.equal(gw.update(500, slow, calm).level, 1, 'not a second since the last step');
    assert.equal(gw.update(1250, slow, calm).level, 2);
    // (OBS at 30 fps: 14 ms is under 80% of 33 ms, so no sign.)
    const gw30 = W.makeGiveWay();
    gw30.update(0, obsAt(0, 0, 14, 30), calm);
    assert.equal(gw30.update(250, obsAt(0, 0, 14, 30), calm).level, 0);
    // (Its own encoder: a frame waiting over 4 frame times, or 6 frames waiting.)
    const own = W.makeGiveWay();
    assert.equal(own.update(0, null, { encMs: 133, inFlight: 1, periodMs: 33.3 }).level, 0, '4 frame times is not over');
    r = own.update(1000, null, { encMs: 140, inFlight: 1, periodMs: 33.3 });
    assert.equal(r.level, 1);
    assert.match(r.why, /encoder is behind \(140 ms, 1 waiting\)/);
    assert.equal(own.update(2000, null, { encMs: 10, inFlight: 6, periodMs: 33.3 }).level, 2);
    assert.equal(own.update(3000, null, { encMs: 10, inFlight: 5, periodMs: 33.3 }).level, 2, 'calm: but 20 s since the last step not yet');
    assert.equal(own.update(23000, null, { encMs: 10, inFlight: 5, periodMs: 33.3 }).level, 1, 'no hold for an early sign: 20 s calm');
    // (Nothing to read: nothing moves.)
    const none = W.makeGiveWay();
    for (let t = 0; t < 5000; t += 250) assert.equal(none.update(t, null, null).level, 0);
    assert.equal(none.update(5000, { renderSkippedFrames: 'x' }, { periodMs: 0, encMs: 1e6 }).level, 0, 'junk is not a sign');
});

test('give way: the levels keep every frame, every 2nd, every 4th, none', () => {
    assert.deepEqual([...W.KEEP_EVERY], [1, 2, 4, 0]);
    assert.equal(W.MAX_LEVEL, 3);
    assert.deepEqual(C.LOST_CODES, [1, 2, 3, 4], 'gave way (5) and still (6) are left out on purpose, not lost');
    assert.equal(C.DROP.gaveWay, 5);
    assert.equal(C.DROP.still, 6);
});

/* ---- NVIDIA's encoder sessions --------------------------------------------------------------------------------------------------------- */

test("nvidia-smi's session count read, summed over GPUs; anything else is unknown", () => {
    assert.equal(W.parseNvencSessions('2\n'), 2);
    assert.equal(W.parseNvencSessions('1\r\n3\r\n'), 4);
    for (const bad of ['', '\n', 'NVIDIA-SMI has failed', '[N/A]', '2\nx', null, undefined]) assert.equal(W.parseNvencSessions(bad), null, String(bad));
    assert.equal(W.nvencBudget(0), 6, '8 at once, 2 kept for OBS');
    assert.equal(W.nvencBudget(2), 4, "OBS's stream and recording already on");
    assert.equal(W.nvencBudget(7), 0);
    assert.equal(W.nvencBudget(null), null, 'not known: nothing refused');
    assert.equal(W.nvencBudget(NaN), null);
});

test('nvidia-smi is asked only on Windows, hidden, within 3 s; a failure is unknown, never a throw', async () => {
    const calls = [];
    const run = (cmd, args, opts, cb) => { calls.push([cmd, args, opts]); cb(null, '2\n'); };
    assert.equal(await W.readNvencSessions({ platform: 'darwin', run }), null);
    assert.equal(calls.length, 0);
    assert.equal(await W.readNvencSessions({ platform: 'win32', run }), 2);
    assert.deepEqual(calls[0], ['nvidia-smi', ['--query-gpu=encoder.stats.sessionCount', '--format=csv,noheader,nounits'], { timeout: 3000, windowsHide: true }]);
    assert.equal(await W.readNvencSessions({ platform: 'win32', run: (c, a, o, cb) => cb(new Error('ENOENT')) }), null);
    assert.equal(await W.readNvencSessions({ platform: 'win32', run: () => { throw new Error('spawn'); } }), null);
});

test("OBS's counters come from the first connected OBS on this computer; one on another PC never slows the recording", async () => {
    const bridge = (connected, answer) => ({ connected, callWithin: async (req) => (req === 'GetStats' ? answer : null) });
    const list = [{ id: 'a', url: 'ws://192.168.1.20:4455' }, { id: 'b', url: 'ws://127.0.0.1:4455' }, { id: 'c', url: 'ws://10.0.0.5:4455', local: true }];
    assert.equal(await W.localObsStats(list, new Map([['a', bridge(true, 'remote')], ['b', bridge(true, 'here')]])), 'here');
    assert.equal(await W.localObsStats(list, new Map([['a', bridge(true, 'remote')], ['b', bridge(false, 'x')], ['c', bridge(true, 'marked')]])), 'marked');
    assert.equal(W.localObsStats(list, new Map([['a', bridge(true, 'remote')]])), null);
    assert.equal(W.localObsStats(null, null), null);
    for (const url of ['ws://localhost:4455', 'ws://[::1]:4455']) assert.equal(W.isLocalObs({ url }), true, url);
    for (const c of [{ url: 'ws://lbcstation.local:4455' }, { url: 'nonsense' }, null, { url: 'ws://127.0.0.1.evil.com' }]) assert.equal(W.isLocalObs(c), false, JSON.stringify(c));
});

test('stream mode beside OBS starts low and ramps up every 4 s with no sign; the first sign ends the ramp', () => {
    const gw = W.makeGiveWay({ start: 2 });
    assert.equal(gw.level, 2);
    assert.equal(gw.update(1000, obsAt(), null).changed, false); // (the ramp waits from the first look)
    assert.equal(gw.update(4900, obsAt(), null).changed, false);
    let r = gw.update(5000, obsAt(), null);
    assert.deepEqual([r.level, r.why], [1, 'starting up, no sign yet']);
    r = gw.update(9000, obsAt(), null);
    assert.equal(r.level, 0);
    // A sign mid-ramp: no more ramp steps; down again only after the full calm.
    const g2 = W.makeGiveWay({ start: 2 });
    g2.update(0, obsAt(), null);
    r = g2.update(4000, obsAt(), null);
    assert.equal(r.level, 1);
    r = g2.update(5000, obsAt(0, 0, 4), { encMs: 200, inFlight: 1, periodMs: 33.3 });
    assert.deepEqual([r.level, r.why.startsWith("the recording's encoder is behind")], [2, true]);
    assert.equal(g2.update(9100, obsAt(), null).changed, false);
    assert.equal(g2.update(24900, obsAt(), null).changed, false);
    assert.deepEqual([g2.update(25000, obsAt(), null).level], [1]);
    // Out of range or none: level 0, no ramp.
    assert.equal(W.makeGiveWay({ start: 9 }).level, W.MAX_LEVEL);
    assert.equal(W.makeGiveWay({ start: 'x' }).level, 0);
    assert.equal(W.makeGiveWay().update(0, obsAt(), null).level, 0);
});

test('give way: calm counts from the last sign; a reading missing a counter counts nothing; a hold forgets after the longest calm; the ramp waits for the cameras', () => {
    // OBS straining (15 ms of its 16.7) with the recording already at none: never "calm again" while it strains.
    const gw = W.makeGiveWay({ start: W.MAX_LEVEL });
    gw.update(0, obsAt(0, 0, 15), null);
    for (let t = 500; t <= 60000; t += 500) assert.equal(gw.update(t, t % 1000 ? null : obsAt(0, 0, 15), null).changed, false, `t ${t}`);
    // The strain over: calm 20 s after the last sign, not after the last change.
    assert.equal(gw.update(79000, obsAt(0, 0, 4), null).changed, false);
    assert.equal(gw.update(80000, obsAt(0, 0, 4), null).level, W.MAX_LEVEL - 1);
    // A reading with no counters, then OBS's real ones (its whole run's 5000 skipped): nothing new skipped.
    const g2 = W.makeGiveWay();
    g2.update(0, obsAt(5000, 0), null);
    g2.update(500, { averageFrameRenderTime: 4, activeFps: 60, renderSkippedFrames: null, outputSkippedFrames: NaN }, null);
    const r = g2.update(1000, obsAt(5000, 0), null);
    assert.deepEqual([r.level, r.skipped], [0, 0]);
    // Skips again within the hold double it; one after the longest hold with no skip starts from 30 s again.
    const g3 = W.makeGiveWay();
    g3.update(0, obsAt(), null);
    g3.update(1000, obsAt(1), null); // (hold 30 s, to 31 s)
    g3.update(2000, obsAt(2), null); // (within it: 60 s, to 62 s)
    for (let t = 2500; t < 62000; t += 500) g3.update(t, obsAt(2), null);
    let t = 62000 + 600000 + 1000;
    for (let u = 62000; u < t; u += 500) g3.update(u, obsAt(2), null);
    assert.equal(g3.level, 0);
    g3.update(t, obsAt(3), null);
    assert.equal(g3.update(t + 29900, obsAt(3), null).changed, false);
    assert.deepEqual([g3.update(t + 30000, obsAt(3), null).level], [1]); // (still 60 s, it would hold to t + 60 s)
    // The slow start's ramp waits for the cameras to open (rampFrom), not from Record; a sign before then ends it as ever.
    const g4 = W.makeGiveWay({ start: 2, waitRamp: true });
    for (let u = 0; u <= 7000; u += 250) assert.equal(g4.update(u, obsAt(), null).changed, false, `u ${u}`);
    g4.rampFrom(7000);
    g4.rampFrom(9000); // (only the first counts)
    assert.equal(g4.update(10900, obsAt(), null).changed, false);
    assert.equal(g4.update(11000, obsAt(), null).level, 1);
    assert.equal(g4.update(15000, obsAt(), null).level, 0);
    const g5 = W.makeGiveWay({ start: 2, waitRamp: true });
    g5.update(0, obsAt(), null);
    assert.equal(g5.update(500, obsAt(4), null).level, W.MAX_LEVEL);
});

test("OBS's set frame rate is the render budget, not the rate a lagging OBS manages; asked once in 30 s", async () => {
    let asked = 0;
    const b = { connected: true, callWithin: async (req) => {
        if (req === 'GetVideoSettings') { asked += 1; return { fpsNumerator: 60, fpsDenominator: 1 }; }
        return { renderSkippedFrames: 0, outputSkippedFrames: 0, averageFrameRenderTime: 15, activeFps: 38 };
    } };
    const list = [{ id: 'a', url: 'ws://127.0.0.1:4455' }], m = new Map([['a', b]]);
    const first = await W.localObsStats(list, m, 1000);
    assert.equal(first.fpsTarget, null); // (not answered yet: the rate it renders stands in)
    await new Promise((r) => setImmediate(r)); // (its answer, before the next look half a second on)
    const second = await W.localObsStats(list, m, 1500);
    assert.equal(second.fpsTarget, 60);
    await W.localObsStats(list, m, 20000);
    assert.equal(asked, 1);
    await W.localObsStats(list, m, 31001);
    assert.equal(asked, 2);
    // At 15 ms of render, a 60 fps OBS rendering only 38 is near its edge (16.7 ms); judged by the 38 it would look half idle (26 ms).
    const gw = W.makeGiveWay();
    const r = gw.update(0, second, null);
    assert.equal(r.level, 1);
    assert.match(r.why, /15\.0 ms of its 16\.7 ms/);
    const gw2 = W.makeGiveWay();
    gw2.update(0, { ...second, fpsTarget: null }, null);
    assert.equal(gw2.update(300, { ...second, fpsTarget: null }, null).level, 0);
});

/* ---- Stream mode's still gate ---------------------------------------------------------------------------------------------------------- */

/** A 64×36 luma: a room (a fixed pattern), camera noise of ±`noise`, and a `moved` count of cells changed by 40 (an arm's edge). */
const frameOf = (seed, { noise = 3, moved = 0, shift = 0 } = {}) => {
    const n = G.GATE.w * G.GATE.h;
    const out = new Uint8Array(n);
    let x = seed * 2654435761 >>> 0;
    for (let i = 0; i < n; i += 1) {
        x = (x * 1103515245 + 12345) >>> 0;
        const base = 60 + ((i * 37) % 120);
        out[i] = Math.max(0, Math.min(255, base + ((x >>> 16) % (2 * noise + 1)) - noise + (i >= shift && i < shift + moved ? 40 : 0)));
    }
    return out;
};

test('the measure: camera noise is still; an arm edge of ten cells is motion; pictures of other sizes are motion', () => {
    assert.equal(G.motionShare(frameOf(1), frameOf(2)), 0, '±3 of noise never passes 10');
    assert.ok(G.motionShare(frameOf(1), frameOf(2, { moved: 10 })) >= G.GATE.stillShare, 'ten cells of 2304');
    assert.ok(G.motionShare(frameOf(1), frameOf(2, { moved: 8 })) < G.GATE.stillShare, 'eight is under');
    assert.equal(G.motionShare(frameOf(1), new Uint8Array(10)), 1);
    assert.equal(G.motionShare(null, frameOf(1)), 1);
    const rgba = Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]);
    assert.deepEqual([...G.lumaOf(rgba)], [255, 0, 76]);
});

/**
 * A reel with known still stretches, sampled as the window samples (every 200 ms): moving 0-8 s, still 8-40 s, moving 40-50 s, still
 * 50-55 s (shorter than the hold: no stretch), moving 55-60 s, still 60-90 s, and the session ends still.
 */
const REEL = [[0, 8000, true], [8000, 40000, false], [40000, 50000, true], [50000, 55000, false], [55000, 60000, true], [60000, 90000, false]];
const reelAt = (t) => REEL.find(([a, b]) => t >= a && t < b);

const runReel = (on) => {
    const gate = G.makeGate({ on });
    const events = [];
    let pic = frameOf(0);
    let kept = 0, frames = 0, stillFrames = 0, stillKept = 0;
    for (let i = 0; i < 2700; i += 1) {
        const t = (i * 1000) / 30;
        frames += 1;
        const k = gate.keep(t);
        if (k) kept += 1;
        if (gate.still) { stillFrames += 1; if (k) stillKept += 1; }
        // (The window samples every 200 ms, the frame it has then.)
        if (i === 0 || Math.floor(t / 200) !== Math.floor(((i - 1) * 1000) / 30 / 200)) {
            const moving = reelAt(t)[2];
            pic = moving ? frameOf(Math.floor(t), { moved: 300, shift: Math.floor(t / 7) % 2000 }) : frameOf(Math.floor(t));
            const e = gate.sample(t, pic);
            if (e) events.push(e);
        }
    }
    return { events, kept, frames, stillFrames, stillKept, gate };
};

test('the gate on a reel with known still stretches: each stretch over the hold marked from its quiet to its first move, within one sample', () => {
    const { events, gate } = runReel(true);
    const near = (a, b) => Math.abs(a - b) <= 200 + 34;
    assert.equal(events.length, 3, JSON.stringify(events));
    assert.equal(events[0].type, 'start');
    assert.ok(near(events[0].start, 8000), `the first still began at ${events[0].start}`);
    assert.equal(events[1].type, 'end');
    assert.ok(near(events[1].start, 8000) && near(events[1].end, 40000), JSON.stringify(events[1]));
    assert.equal(events[2].type, 'start', '50-55 s is under the hold: no stretch; 60 s on is one');
    assert.ok(near(events[2].start, 60000));
    assert.equal(gate.still, true, 'the session ends still: the stretch is open (the engine cuts it)');
});

test('the gate keeps every frame moving, one a second still, and every frame when off (marks still made)', () => {
    const on = runReel(true);
    const off = runReel(false);
    assert.equal(off.kept, off.frames, 'off: every frame');
    assert.deepEqual(off.events.map((e) => e.type), ['start', 'end', 'start'], 'off: the same marks');
    // (Still and past the hold: about 18-40 s and 70-90 s, 42 s at one frame a second instead of 30; every other frame kept.)
    assert.ok(Math.abs(on.stillFrames - 42 * 30) <= 30, `still for ${on.stillFrames} frames`);
    assert.equal(on.kept - on.stillKept, on.frames - on.stillFrames, 'every frame kept while not still');
    const perS = on.stillKept / (on.stillFrames / 30);
    assert.ok(perS >= 0.95 && perS <= 1.05, `${perS.toFixed(2)} a second while still`);
    assert.ok(on.kept / on.frames < 0.57, `${on.kept} of ${on.frames}: 42 s of 90 still, about 55% kept`);
});

test('the gate fails toward recording: a picture that never settles (a game on a monitor in view) is never still', () => {
    const gate = G.makeGate({ on: true });
    // (A small screen in view: 30 cells that change every sample.)
    for (let t = 0; t < 60000; t += 200) assert.equal(gate.sample(t, frameOf(t, { moved: 30, shift: ((t / 200) % 2) * 100 })), null);
    assert.equal(gate.still, false);
});

/* ---- The report's light and blur ----------------------------------------------------------------------------------------------------- */

test("a picture's light and sharpness: the mean, near-black and blown-out shares, and the Laplacian's variance", () => {
    const w = 32, h = 18;
    const flat = new Uint8Array(w * h).fill(128);
    const l = G.lightOf(flat, w, h);
    assert.deepEqual([l.luma, l.dark, l.bright, l.sharp], [128, 0, 0, 0]);
    const checks = Uint8Array.from({ length: w * h }, (_, i) => ((i % w) + Math.floor(i / w)) % 2 ? 250 : 10);
    const c = G.lightOf(checks, w, h);
    assert.equal(c.dark, 0.5);
    assert.equal(c.bright, 0.5);
    assert.ok(c.sharp > 1000, 'a hard edge everywhere');
    const soft = Uint8Array.from({ length: w * h }, (_, i) => 100 + (i % w));
    assert.ok(G.lightOf(soft, w, h).sharp < 1, 'a smooth ramp: no edges');
    assert.equal(G.lightOf(new Uint8Array(4), w, h), null);
    assert.equal(G.lightOf(flat, 2, 2), null);
});

/* ---- The quick report ---------------------------------------------------------------------------------------------------------------- */

const keyRows = (count, keyEvery = 30) => Array.from({ length: count }, (_, n) => ({ n, offset: n * 100, size: 100, key: n % keyEvery === 0, dropped: 0 }));

test('the report picks up to 40 kept keyframes a camera, spread over the session', () => {
    const rows = keyRows(30 * 600); // (10 minutes, a keyframe a second: 600)
    const got = R.pickKeyframes(rows);
    assert.equal(got.length, 40);
    assert.ok(got.every((r) => r.key && r.dropped === 0));
    assert.ok(got[0].n < 30 * 15 && got[39].n > 30 * 585, 'from the start to the end');
    const gaps = got.slice(1).map((r, i) => r.n - got[i].n);
    assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 30, 'evenly');
    const few = keyRows(90);
    assert.equal(R.pickKeyframes(few).length, 3);
    const someDropped = keyRows(300).map((r) => (r.n === 30 ? { ...r, dropped: 6, offset: -1, size: 0 } : r));
    assert.ok(!R.pickKeyframes(someDropped).some((r) => r.n === 30), 'a keyframe left out is never read');
});

test("a sample from the report's window is checked before it counts", () => {
    const ks = new Set([0, 1]);
    const ok = { k: 0, n: 30, elbowL: true, elbowR: false, wristL: true, wristR: true, hands: 1, luma: 120, dark: 0.02, bright: 0.01, sharp: 80, extra: 'x' };
    assert.deepEqual(R.cleanSample(ok, ks), { k: 0, n: 30, elbowL: true, elbowR: false, wristL: true, wristR: true, hands: 1, luma: 120, dark: 0.02, bright: 0.01, sharp: 80 });
    for (const bad of [null, 5, { ...ok, k: 2 }, { ...ok, n: -1 }, { ...ok, n: 1.5 }, { ...ok, elbowL: 1 }, { ...ok, hands: 3 }, { ...ok, luma: NaN }, { ...ok, sharp: -1 }, { ...ok, dark: '0' }]) {
        assert.equal(R.cleanSample(bad, ks), null, JSON.stringify(bad));
    }
});

const sample = (k, n, seen, extra = {}) => ({ k, n, elbowL: seen, elbowR: seen, wristL: seen, wristR: seen, hands: seen ? 2 : 0, luma: 120, dark: 0.01, bright: 0.01, sharp: 60, ...extra });

test("the report's counts: shares seen per camera, the light's and blur's medians, drops; plain lines, problems first", () => {
    const cameras = [
        { k: 0, label: 'Front', frames: 18000, dropped: 0, leftOut: { gaveWay: 0, still: 0 } },
        { k: 1, label: 'Left', frames: 18000, kept: 17780, dropped: 180, leftOut: { gaveWay: 40, still: 0 } },
        { k: 2, label: 'Right', frames: 18000, dropped: 0 },
        { k: 3, label: 'Empty', frames: 0, dropped: 0 },
    ];
    const samples = [];
    for (let i = 0; i < 40; i += 1) {
        samples.push(sample(0, i * 30, true));
        // (Camera 2: elbows seen 3 times in 4, wrists half, one hand in 4: too low.)
        samples.push(sample(1, i * 30, false, { elbowL: i % 4 !== 0, elbowR: i % 4 !== 0, wristL: i % 2 === 0, wristR: i % 2 === 0, hands: i % 2 === 0 ? 1 : 0 }));
        samples.push(sample(2, i * 30, true, { luma: 40, sharp: 8, bright: i < 30 ? 0.2 : 0 }));
    }
    // (Eased off twice: the gentle start and the steps back aren't counted.)
    const session = { giveWay: { steps: [{ level: 2, start: true }, { level: 1 }, { level: 0 }, { level: 1 }, { level: 3 }, { level: 2 }, { level: 0 }] } };
    const r = R.summarise(cameras, samples, { session });
    const [c0, c1, c2, c3] = r.cameras;
    assert.deepEqual(c0.seen, { elbows: 1, wrists: 1, hands: 1 });
    assert.deepEqual(c1.seen, { elbows: 0.75, wrists: 0.5, hands: 0.25 });
    assert.equal(c1.dropShare, 0.01);
    assert.deepEqual(c1.leftOut, { gaveWay: 40, still: 0 });
    assert.deepEqual(c2.light, { luma: 40, dark: 0.01, bright: 0.2 });
    assert.equal(c2.sharp, 8);
    assert.equal(c3.samples, 0);
    const text = r.lines.map((l) => l.text);
    assert.deepEqual(r.lines.map((l) => l.ok), [false, false, false, true, true], 'problems first');
    assert.ok(text.includes('Camera 2 sees your wrists 50%, hands 25% of the time: move it back or higher so your arms stay in the picture; dropped 180 frames (1.0%).'), text.join('\n'));
    assert.ok(text.includes('Camera 3 is dark: put more light on you; has a blown-out patch (a window or a lamp in view); looks soft: check its focus, or add light so it blurs less.'), text.join('\n'));
    assert.ok(text.includes('Camera 4 recorded nothing.'));
    assert.ok(text.includes('Camera 1 is good: elbows 100%, wrists 100%, hands 100%.'));
    assert.ok(text.includes('Recording eased off 2 times to keep the stream smooth.'), text.join('\n'));
    // (An hour of stream mode, most frames left out while still: the drops are a share of the frames meant to be kept.)
    assert.equal(R.summarise([{ k: 0, frames: 108000, kept: 4000, dropped: 300, leftOut: { gaveWay: 0, still: 103700 } }], []).cameras[0].dropShare, 0.0698);
    assert.ok(!text.some((t) => /Front|Left|Right|calibrat/i.test(t)), 'plain words: the cameras as the card numbers them');
    const unread = R.summarise([{ k: 0, frames: 300, dropped: 0 }], []);
    assert.equal(unread.lines[0].text, "Camera 1 couldn't be read.");
});

test("the report's plan reads session.json and each camera's index; a crashed session's counts come from its index", async () => {
    const dir = tmp();
    const rows = Array.from({ length: 300 }, (_, n) => ({ n, offset: n * 10, size: 10, key: n % 30 === 0, ts: n * 33333, inHand: n * 33.3, capture: null, wall: 1.7e12 + n * 33, w: 1920, h: 1080, dropped: n % 50 === 7 ? 1 : n % 50 === 8 ? 5 : 0 }));
    fs.writeFileSync(path.join(dir, 'cam-0.idx'), `# head\n${C.INDEX_COLUMNS.join('\t')}\n${rows.map(C.indexRow).join('')}`);
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ kind: C.SESSION_KIND, cameras: [{ k: 0, label: 'a', codec: 'avc1.640028' }, { k: 1, codec: 'evil' }, { k: 9, codec: 'avc1.640028' }] }));
    const p = await R.planReport(dir);
    assert.equal(p.cameras.length, 1);
    assert.deepEqual(p.cameras[0], { k: 0, label: 'a', codec: 'avc1.640028', frames: 300, kept: 288, dropped: 6, leftOut: null });
    assert.equal(p.plan.length, 10);
    assert.ok(p.plan.every((x) => x.k === 0 && x.n % 30 === 0 && x.size === 10 && x.codec === 'avc1.640028'));
    assert.deepEqual(await R.planReport(tmp()), { why: 'no session.json' });
});

/* ---- A session the app never stopped ----------------------------------------------------------------------------------------------- */

test("a crashed session: counts read back from its index (the cut row left out), its open stretch and move cut, its stop set, written", async () => {
    const dir = tmp();
    const rows = Array.from({ length: 100 }, (_, n) => ({ n, offset: n * 10, size: 10, key: n % 30 === 0, ts: n * 33333, inHand: n * 33.3, capture: null, wall: 1.7e12 + n * 33, w: 1920, h: 1080, dropped: n < 10 ? 6 : n === 50 ? 2 : n === 51 ? 5 : 0 }));
    // (The crash cut the last row short.)
    fs.writeFileSync(path.join(dir, 'cam-0.idx'), `# head\n${C.INDEX_COLUMNS.join('\t')}\n${rows.map(C.indexRow).join('')}100\t1000\t1`);
    fs.writeFileSync(path.join(dir, 'cam-0.h264'), Buffer.alloc(1234));
    const doc = {
        kind: C.SESSION_KIND, v: C.SESSION_V, cameras: [{ k: 0, frames: 3, kept: 3, still: [{ start: 1, end: 2 }, { start: 5, end: null }] }, { k: 1, frames: 0 }],
        marks: [{ move: 1, start: 1, end: 2 }, { move: 2, start: 3, end: null }], start: { wall: new Date().toISOString() }, stop: null,
    };
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(doc));
    const now = Date.now() + 60000;
    const out = await C.recoverSession(dir, { now });
    const back = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
    assert.deepEqual(back, out);
    const c = back.cameras[0];
    assert.deepEqual([c.frames, c.kept, c.dropped, c.leftOut, c.bytes], [100, 88, 1, { gaveWay: 1, still: 10 }, 1234]);
    assert.equal(c.still[0].cut, undefined);
    assert.match(c.still[1].cut, /^crashed/);
    assert.equal(back.cameras[1].frames, 0, 'a camera with no index left as it was');
    assert.match(back.marks[1].cut, /^crashed/);
    assert.match(back.stop.why, /^crashed/);
    assert.ok(Date.parse(back.stop.wall) <= Date.now() + 1000, "its last write's time, not now");
    assert.equal(back.stop.recovered, new Date(now).toISOString());
    assert.equal((fs.statSync(path.join(dir, 'session.json')).mode & 0o777).toString(8), '600');
    assert.equal(await C.recoverSession(dir), null, 'stopped now: left alone');
    assert.equal(await C.recoverSession(tmp()), null, 'no session');
    const other = tmp();
    fs.writeFileSync(path.join(other, 'session.json'), '{"kind":"something-else"}');
    assert.equal(await C.recoverSession(other), null);
});

test('the engine closes crashed sessions at start, and only those', async () => {
    const root = tmp();
    const mk = (id, stop) => {
        const d = path.join(root, id);
        fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, 'session.json'), JSON.stringify({ kind: C.SESSION_KIND, cameras: [], marks: [], stop }));
        return d;
    };
    const crashed = mk('20261212-101010-aaaaaa', null);
    const fine = mk('20261212-111111-bbbbbb', { wall: 'x', why: 'stopped' });
    fs.mkdirSync(path.join(root, 'not-a-session'));
    const cap = new C.VtuberCapture({ root, BrowserWindow: null, MessageChannelMain: null });
    const got = await cap.recoverCrashed();
    assert.deepEqual(got, ['20261212-101010-aaaaaa']);
    assert.match(JSON.parse(fs.readFileSync(path.join(crashed, 'session.json'), 'utf8')).stop.why, /^crashed/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fine, 'session.json'), 'utf8')).stop.why, 'stopped');
});

/* ---- Stream mode's start ------------------------------------------------------------------------------------------------------------- */

test("Record's mode: moves unless stream; nothing else; the index takes gave way (5) and still (6)", () => {
    const cams = [{ deviceId: 'a' }];
    assert.equal(C.cleanStart({ cameras: cams }).mode, 'moves');
    assert.equal(C.cleanStart({ cameras: cams, mode: 'stream' }).mode, 'stream');
    for (const bad of ['Stream', 'x', 1, true, '']) assert.ok(C.cleanStart({ cameras: cams, mode: bad }).why, JSON.stringify(bad));
    assert.equal(C.cleanCardStart({ cameras: cams, mode: 'stream' }).mode, 'stream');
    assert.ok(C.cleanCardStart({ cameras: cams, mode: 'evil' }).why);
    const row = { k: 0, n: 3, ts: 1e9, inHand: 1.7e12, capture: null, wall: 1.7e12, w: 1920, h: 1080, key: false, data: null };
    for (const dropped of [5, 6]) assert.ok(C.cleanRow({ ...row, dropped }, 1), String(dropped));
    assert.deepEqual(C.countCodes([{ dropped: 0 }, { dropped: 5 }, { dropped: 6 }, { dropped: 6 }, { dropped: 9 }]), [1, 0, 0, 0, 0, 1, 2]);
});
