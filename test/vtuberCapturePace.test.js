'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { exposureFor, makePace } = require('../src/renderer/vtuberCapturePace');

const C920 = { exposureMode: ['continuous', 'manual'], exposureTime: { min: 2.44, max: 2500, step: 1 } };

/** A camera whose pace is rate(state) frames a second, driven for `sec`; the acts it was told, by second. */
function drive(sec, rate, { onAct = () => {}, settable = true } = {}) {
    const pace = makePace({ fps: 30 }), said = [], cam = { set: false };
    for (let ts = 0; ts < sec * 1e6; ts += 1e6 / rate(cam, ts / 1e6)) {
        const p = pace.frame(Math.round(ts));
        if (!p) continue;
        said.push(p);
        if (p.act === 'set') { if (settable) cam.set = true; else pace.set(false); }
        if (p.act === 'back') cam.set = false;
        onAct(cam, p);
    }
    return { said, cam, acts: said.map((p) => p.act).filter(Boolean) };
}

test('the exposure: a power of two of a second that fits the rate, or none where it cannot be set', () => {
    assert.strictEqual(exposureFor(30, C920), 156); // 1/64 s: -6 in Windows' steps
    assert.strictEqual(exposureFor(60, C920), 78);
    assert.strictEqual(Math.trunc(Math.log2(exposureFor(30, C920) / 1e4)), -6);
    assert.strictEqual(exposureFor(30, {}), null);
    assert.strictEqual(exposureFor(30, { ...C920, exposureMode: ['continuous'] }), null);
    assert.strictEqual(exposureFor(30, { ...C920, exposureTime: { min: 400, max: 2500 } }), null);
});

test('a camera at its rate is left alone', () => {
    const r = drive(30, () => 29.7);
    assert.deepStrictEqual(r.acts, []);
    assert.ok(r.said.every((p) => !p.slow));
});

test('a slow camera is set once, and is no longer slow', () => {
    const r = drive(30, (cam) => (cam.set ? 30 : 17.8));
    assert.deepStrictEqual(r.acts, ['set']);
    assert.strictEqual(r.said.at(-1).slow, false);
});

test('a hiccup, short stalls, or frames lost on the way never change a healthy camera', () => {
    for (const gap of [200e3, 400e3, 500e3, 2e6]) {
        const pace = makePace({ fps: 30 });
        for (let i = 0, ts = 0; i < 900; i += 1) { ts += i === 200 || i === 420 ? gap : 1e6 / 30; const p = pace.frame(Math.round(ts)); assert.ok(!p || !p.act, `${gap}`); }
    }
    const pace = makePace({ fps: 30 });
    for (let i = 0; i < 900; i += 1) { if (i % 4 === 3) continue; const p = pace.frame(Math.round((i * 1e6) / 30)); assert.ok(!p || !p.act); }
});

test('timestamps in steps of 16 ms, as his C920 gives them, read as slow', () => {
    const pace = makePace({ fps: 30 }), acts = [];
    for (let i = 0; i < 100; i += 1) { const p = pace.frame(Math.floor((i * 56) / 16) * 16000); if (p && p.act) acts.push(p.act); }
    assert.strictEqual(acts[0], 'set');
});

test('once it has helped, a slow spell later never puts the old exposure back', () => {
    const r = drive(60, (cam, t) => (t > 20 && t < 30 ? 15 : cam.set ? 30 : 17.9));
    assert.ok(!r.acts.includes('back'));
    assert.strictEqual(r.cam.set, true);
    assert.strictEqual(r.said.at(-1).slow, false);
});

test('faster but not yet at its rate: the short exposure stays', () => {
    const r = drive(60, (cam) => (cam.set ? 24 : 17));
    assert.deepStrictEqual(r.acts, ['set']);
    assert.strictEqual(r.cam.set, true);
    assert.strictEqual(r.said.at(-1).slow, true);
});

test('no faster for it: the exposure it had back, and never set again', () => {
    const r = drive(60, () => 18);
    assert.deepStrictEqual(r.acts, ['set', 'back']);
    assert.strictEqual(r.cam.set, false);
    assert.strictEqual(r.said.at(-1).slow, true);
});

test('a camera another program sets back is set again, three times at most', () => {
    const r = drive(200, (cam, t) => { if (cam.set && t - (cam.at || (cam.at = t)) > 20) { cam.set = false; cam.at = 0; } return cam.set ? 30 : 16; });
    assert.deepStrictEqual(r.acts, ['set', 'set', 'set']);
});

test("one that can't be set is said to be slow, and asked once", () => {
    const r = drive(30, () => 18, { settable: false });
    assert.deepStrictEqual(r.acts, ['set']);
    assert.strictEqual(r.said.at(-1).slow, true);
});
