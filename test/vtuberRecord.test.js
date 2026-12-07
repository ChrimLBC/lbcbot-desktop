'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
    makeRecordRing, cleanReading, cleanNames, writeRecord, recordName, RECORD_KIND, RECORD_V, POSE_LEN, HAND_LEN, FACE_TAIL, TIME_KEYS, STATE_KEYS,
    GATE_KEYS,
} = require('../src/main/vtuberRecord');

const NAMES = ['_neutral', 'browDownLeft', 'jawOpen'];

/** A page's reading for frame `n` (as renderer/vtuber.js's readingOf makes it), numbers that aren't round in float32. */
const readingOf = (n, { face = true, pose = true, hands = 1 } = {}) => ({
    n,
    t: Float64Array.from([1000.25 + n * 33.3, 5000.5 + n * 33.3, 1.7e12 + n * 33, 4.56, 640, 480]),
    st: Int8Array.from([face ? 1 : 0, 0, 1, pose ? 1 : 0, 0, -1, 1, hands ? 1 : 0, 1, 0, 0, 1]),
    g: Float32Array.from([10.5, 20.25, 0.3, NaN, NaN, NaN]),
    fr: face ? Float32Array.from({ length: NAMES.length + FACE_TAIL }, (_, i) => (i + n) / 7) : null,
    p: pose ? Float32Array.from({ length: POSE_LEN }, (_, i) => Math.sin(i + n)) : null,
    h: hands ? Float32Array.from({ length: HAND_LEN * hands }, (_, i) => (i % HAND_LEN === HAND_LEN - 2 ? i % 2 : Math.cos(i + n))) : null,
});

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vt-record-'));
const readGz = (file) => JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));

test("the ring keeps the last two minutes' frames in order, at most its count, and the events in force over them", () => {
    const ring = makeRecordRing({ seconds: 120, max: 100 });
    ring.event('start', { arms: true }, 0);
    for (let i = 0; i < 90; i += 1) ring.push({ n: i, at: i * 2000 });
    // 90 frames 2 s apart: the last 120 s are the frames at 58..178 s, 61 of them.
    assert.equal(ring.size, 61);
    const list = ring.entries();
    assert.deepEqual(list.map((e) => e.n), Array.from({ length: 61 }, (_, i) => 29 + i), 'oldest first, none skipped');
    assert.equal(list.at(-1).at - list[0].at, 120_000);
    ring.event('settings', { hands: true }, 100_000);
    ring.event('settings', { hands: false }, 170_000);
    assert.deepEqual(ring.events().map((e) => e.at), [0, 100_000, 170_000], 'the start still in force at the oldest frame');
    for (let i = 90; i < 160; i += 1) ring.push({ n: i, at: i * 2000 });
    assert.deepEqual(ring.events().map((e) => e.at), [170_000], 'what was in force before the oldest frame: only the last');

    // A camera faster than the count: the count holds, newest kept.
    const fast = makeRecordRing({ seconds: 120, max: 50 });
    for (let i = 0; i < 400; i += 1) fast.push({ n: i, at: i * 5 });
    assert.equal(fast.size, 50);
    assert.deepEqual(fast.entries().map((e) => e.n), Array.from({ length: 50 }, (_, i) => 350 + i));
    const copy = fast.entries();
    fast.push({ n: 400, at: 2000 });
    assert.equal(copy.at(-1).n, 399, 'a save holds its own list while the ring goes on');
    fast.clear();
    assert.equal(fast.size, 0);
    assert.deepEqual(fast.events(), []);
    assert.equal(fast.names, null);
});

test("a page's reading is kept only as typed arrays of the right lengths; names only as plain words", () => {
    const ok = readingOf(3);
    assert.ok(cleanReading(ok));
    assert.ok(cleanReading(readingOf(4, { face: false, pose: false, hands: 0 })), 'no face, no pose, no hands');
    assert.ok(cleanReading(readingOf(5, { hands: 2 })));
    const bad = [
        null, [], 'x', { ...ok, n: -1 }, { ...ok, n: 1.5 }, { ...ok, t: Array.from(ok.t) }, { ...ok, t: ok.t.subarray(1) },
        { ...ok, st: Uint8Array.from(ok.st) }, { ...ok, g: new Float32Array(5) }, { ...ok, p: new Float64Array(POSE_LEN) },
        { ...ok, p: new Float32Array(POSE_LEN + 1) }, { ...ok, h: new Float32Array(HAND_LEN * 3) }, { ...ok, fr: new Float32Array(FACE_TAIL) },
        { ...ok, fr: new Float32Array(FACE_TAIL + 65) }, { ...ok, p: 'points' },
        // (A short view of a big buffer: the whole buffer would be kept.)
        { ...ok, p: new Float32Array(new ArrayBuffer(4 * POSE_LEN + 1024), 0, POSE_LEN) }, { ...ok, g: new Float32Array(new ArrayBuffer(64), 8, 6) },
    ];
    for (const r of bad) assert.equal(cleanReading(r), null, JSON.stringify(r && Object.keys(r)));
    assert.deepEqual(cleanNames(NAMES), NAMES);
    for (const n of [[], ['a b'], ['../x'], [1], new Array(65).fill('a'), 'jawOpen']) assert.equal(cleanNames(n), null);
    assert.equal(TIME_KEYS.length, 6);
    assert.equal(STATE_KEYS.length, 12);
    assert.equal(GATE_KEYS.length * 2, 6);
});

test('a save writes one gzipped JSON of the frames, its header, and every reading exactly as float32; never over another file', async () => {
    const dir = tmpDir();
    const entries = [];
    for (let i = 0; i < 130; i += 1) {
        const r = cleanReading(readingOf(i, { face: i % 10 !== 0, hands: i % 3 }));
        entries.push({ ...r, at: 50_000 + i * 33.3, result: i % 4 ? 'sent' : 'capped', rtt: i % 4 ? 2.25 : null, frame: { v: 2, hy: i, al: 0.5 } });
    }
    let yields = 0;
    const now = new Date(2026, 11, 7, 10, 6, 3);
    const header = { app: { version: '1.3.18', platform: 'win32' }, settings: { arms: true, hands: false, smile: false, calibration: null }, delegate: 'GPU' };
    const got = await writeRecord({ dir, header, entries, names: NAMES, events: [{ at: 1, kind: 'start' }], now, yieldNow: async () => { yields += 1; } });
    assert.equal(path.dirname(got.file), dir);
    assert.equal(path.basename(got.file), 'vtuber-20261207-100603.json.gz');
    assert.equal(recordName(now), 'vtuber-20261207-100603.json.gz');
    assert.equal(got.frames, 130);
    assert.ok(yields >= 3, 'the write gives way between chunks');
    if (process.platform !== 'win32') assert.equal(fs.statSync(got.file).mode & 0o777, 0o600, 'only the person can read it');

    const rec = readGz(got.file);
    assert.equal(rec.kind, RECORD_KIND);
    assert.equal(rec.v, RECORD_V);
    assert.equal(rec.app.version, '1.3.18');
    assert.equal(rec.delegate, 'GPU');
    assert.deepEqual(rec.settings, header.settings);
    assert.deepEqual(rec.names, NAMES);
    assert.deepEqual(rec.span, { frames: 130, seconds: 4.296, first: 0, last: 129 });
    assert.deepEqual(rec.results, { capped: 33, sent: 97 });
    assert.deepEqual(rec.fields.state, STATE_KEYS);
    assert.equal(rec.frames.length, 130);

    // The round trip: each number read back is the float32 the page sent, NaN as null; the frame as sent, as it was.
    const back32 = (list) => Float32Array.from(list.flat(Infinity).map((x) => (x === null ? NaN : x)));
    const same = (a, b, what) => {
        assert.equal(a.length, b.length, what);
        for (let i = 0; i < a.length; i += 1) assert.ok(Object.is(a[i], b[i]) || (Number.isNaN(a[i]) && Number.isNaN(b[i])), `${what} [${i}] ${a[i]} vs ${b[i]}`);
    };
    rec.frames.forEach((f, i) => {
        const e = entries[i];
        assert.equal(f.n, e.n);
        assert.equal(f.result, e.result);
        assert.deepEqual(f.frame, e.frame);
        assert.equal(f.rttMs, e.rtt === null ? undefined : 2.25);
        assert.equal(f.camera, Math.round(e.t[1] * 1000) / 1000);
        assert.equal(f.w, 640);
        STATE_KEYS.forEach((k, j) => assert.equal(f.state[k], e.st[j]));
        same(back32([f.gate.l, f.gate.r]), e.g, 'gate');
        if (e.fr) same(back32([f.face.s, f.face.m, [f.face.lip], f.face.box]), e.fr, 'face');
        else assert.equal(f.face, null);
        same(back32([f.pose.img, f.pose.world]), e.p, 'pose');
        if (e.h) {
            const flat = f.hands.flatMap((h) => [h.img, h.world, [h.label === 'Right' ? 1 : 0], [h.score]]);
            same(back32(flat), e.h, 'hands');
        } else assert.equal(f.hands, null);
    });

    // The same second again: a new file beside it, the first untouched.
    const before = fs.readFileSync(got.file);
    const again = await writeRecord({ dir, header, entries: entries.slice(0, 2), names: NAMES, now, yieldNow: async () => {} });
    assert.equal(path.basename(again.file), 'vtuber-20261207-100603-2.json.gz');
    assert.deepEqual(fs.readFileSync(got.file), before);
    assert.equal(readGz(again.file).frames.length, 2);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a save that fails partway ends with its error, leaves no part of a file, and the next save works', async () => {
    const dir = tmpDir();
    const entries = Array.from({ length: 200 }, (_, i) => ({ ...cleanReading(readingOf(i)), at: i * 33, result: 'sent', frame: { v: 1 } }));
    const { Writable } = require('node:stream');
    let chunks = 0;
    // A disk that fills up after the first chunks.
    const full = () => new Writable({ write(_c, _e, cb) { chunks += 1; cb(chunks > 2 ? Object.assign(new Error('no space left'), { code: 'ENOSPC' }) : null); } });
    const now = new Date(2026, 11, 7, 12, 0, 0);
    await assert.rejects(writeRecord({ dir, header: {}, entries, names: NAMES, now, yieldNow: async () => {}, sink: full }), /no space left/);
    assert.deepEqual(fs.readdirSync(dir), [], 'the part written is removed');
    const got = await writeRecord({ dir, header: {}, entries, names: NAMES, now, yieldNow: async () => {} });
    assert.equal(readGz(got.file).frames.length, 200);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("a face whose shapes don't match the names is left out of the file, not misread", async () => {
    const dir = tmpDir();
    const r = cleanReading(readingOf(1));
    const got = await writeRecord({ dir, header: {}, entries: [{ ...r, at: 0, result: 'sent', frame: null }], names: ['a', 'b'], yieldNow: async () => {} });
    assert.equal(readGz(got.file).frames[0].face, null);
    fs.rmSync(dir, { recursive: true, force: true });
});
