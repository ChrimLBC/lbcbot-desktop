'use strict';

/* The Capture card's contracts (CAP-2): what main takes from the page, the prompter's marks, the thumbs, the live record and the move list. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const C = require('../src/main/vtuberCapture');
const L = require('../src/main/vtuberLive');
const { MOVES, MOVES_ID } = require('../src/main/vtuberCaptureMoves');
const { STATE_KEYS } = require('../src/main/vtuberRecord');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-card-test-')); made.push(d); return d; };
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/* ---- Who may ask ---------------------------------------------------------------------------------------------------------------------- */

test("only the window's own page asks: its top frame at its own file URL", () => {
    const page = '/app/src/renderer/index.html', url = `file://${page}`;
    const wc = { id: 1 };
    const ev = (over = {}) => ({ sender: wc, senderFrame: { parent: null, url }, ...over });
    const at = (u) => C.fromPage(ev({ senderFrame: { parent: null, url: u } }), wc, page);
    assert.equal(C.fromPage(ev(), wc, page), true);
    assert.equal(at('file:///app/src/renderer/index%2Ehtml'), true, 'the same file, its name escaped');
    assert.equal(at('file://evil.example/app/src/renderer/index.html'), false, 'a file URL with a host');
    assert.equal(at('file:///app/src/renderer/index.html.evil'), false, 'a name it starts');
    assert.equal(at('not a url'), false);
    assert.equal(C.fromPage(ev({ senderFrame: { parent: null, url: `${url}#vtuber` } }), wc, page), true, 'a hash is the same page');
    assert.equal(C.fromPage(ev({ sender: { id: 2 } }), wc, page), false, 'another window');
    assert.equal(C.fromPage(ev({ senderFrame: { parent: {}, url } }), wc, page), false, 'a frame inside the page');
    assert.equal(C.fromPage(ev({ senderFrame: { parent: null, url: 'https://example.com/' } }), wc, page), false, 'navigated away');
    assert.equal(C.fromPage(ev({ senderFrame: { parent: null, url: `${url}?x=1` } }), wc, page), false, 'a query is another page');
    assert.equal(C.fromPage(ev({ senderFrame: { parent: null, url: 'file:///app/src/renderer/vtuberCapture.html' } }), wc, page), false, 'another file');
    assert.equal(C.fromPage(ev({ senderFrame: null }), wc, page), false, 'a frame gone');
    assert.equal(C.fromPage(null, wc, page), false);
    assert.equal(C.fromPage(ev(), null, page), false);
});

/* ---- Record from the card ------------------------------------------------------------------------------------------------------------- */

test("the card's Record: devices by id or offered stand-ins by number; nothing else of the page's is kept", () => {
    const offered = [{ fps: 30, offsetMs: 0, jitterMs: 1 }, { fps: 60, offsetMs: 40, jitterMs: 4 }];
    const t0 = Date.now();
    const ok = C.cleanCardStart({ cameras: [{ deviceId: 'abc', fps: 60, path: '/etc' }, { standin: 1, fps: 5 }], front: 0, pageOrigin: 1.7e12, pageNow: 1.7e12 + 5, bitrate: 1, dir: '/x' }, offered);
    const wall = ok.pageClock && ok.pageClock.wall;
    assert.ok(wall >= t0 && wall <= Date.now(), "the page's clock stamped with main's as it came");
    assert.deepEqual(ok, { cameras: [{ deviceId: 'abc' }, { standin: { fps: 60, offsetMs: 40, jitterMs: 4 } }], front: 0, pageOrigin: 1.7e12, mode: 'moves', pageClock: { now: 1.7e12 + 5, wall } });
    assert.notEqual(ok.cameras[1].standin, offered[1], 'a copy, not the offered object');
    assert.deepEqual(C.cleanCardStart({ cameras: [{ deviceId: 'a' }] }), { cameras: [{ deviceId: 'a' }], front: null, pageOrigin: null, mode: 'moves', pageClock: null });
    const no = (raw, why, off = offered) => assert.ok(C.cleanCardStart(raw, off).why, why);
    no(null, 'nothing');
    no([], 'an array');
    no({ cameras: [] }, 'no camera');
    no({ cameras: 'a' }, 'not a list');
    no({ cameras: Array.from({ length: 9 }, (_, i) => ({ deviceId: `d${i}` })) }, 'more than 8');
    no({ cameras: [{ standin: 0 }] }, 'a stand-in none offered', []);
    no({ cameras: [{ standin: 2 }] }, 'a stand-in past the offered');
    no({ cameras: [{ standin: '0' }] }, 'a stand-in by string');
    no({ cameras: [{ standin: { fps: 30 } }] }, "a stand-in's own numbers");
    no({ cameras: [{ deviceId: '' }] }, 'an empty id');
    no({ cameras: [{ deviceId: 'a\u0000b' }] }, 'a control character');
    no({ cameras: [{ deviceId: 'x'.repeat(513) }] }, 'too long');
    no({ cameras: [null] }, 'a null camera');
    no({ cameras: [{ deviceId: 'a' }], front: 1 }, 'a front past the list');
    no({ cameras: [{ deviceId: 'a' }], front: '0' }, 'a front by string');
    no({ cameras: [{ deviceId: 'a' }], pageOrigin: 'now' }, 'a clock not a number');
    no({ cameras: [{ deviceId: 'a' }], pageOrigin: Infinity }, 'a clock not finite');
    no({ cameras: [{ deviceId: 'a' }], pageNow: '1' }, "the page's now not a number");
});

test("start's front and page clock: a camera on the list, and a clock after 1970 and not a day ahead of main's", () => {
    const now = 1.7e12;
    const ok = C.cleanStart({ cameras: [{ deviceId: 'a' }, { deviceId: 'b' }], front: 1, pageOrigin: now - 5000 }, { now });
    assert.equal(ok.front, 1);
    assert.equal(ok.pageOrigin, now - 5000);
    assert.equal(C.cleanStart({ cameras: [{ deviceId: 'a' }] }, { now }).front, null);
    assert.ok(C.cleanStart({ cameras: [{ deviceId: 'a' }], front: 1 }, { now }).why);
    assert.ok(C.cleanStart({ cameras: [{ deviceId: 'a' }], front: -1 }, { now }).why);
    // (An app open for days, the Mac asleep at night: its page's clock reads days behind, and is still its clock.)
    assert.equal(C.cleanStart({ cameras: [{ deviceId: 'a' }], pageOrigin: now - 3 * 24 * 3600e3 }, { now }).pageOrigin, now - 3 * 24 * 3600e3);
    assert.ok(C.cleanStart({ cameras: [{ deviceId: 'a' }], pageOrigin: now + 25 * 3600e3 }, { now }).why, 'a day ahead');
    for (const bad of [NaN, 0, -5]) assert.ok(C.cleanStart({ cameras: [{ deviceId: 'a' }], pageOrigin: bad }, { now }).why, String(bad));
    const pageClock = { now: now - 100, wall: now - 2, x: 1 };
    assert.deepEqual(C.cleanStart({ cameras: [{ deviceId: 'a' }], pageClock }, { now }).pageClock, { now: now - 100, wall: now - 2 });
    for (const bad of [{ now: 'x', wall: now }, { now, wall: NaN }, 5, { now }]) assert.ok(C.cleanStart({ cameras: [{ deviceId: 'a' }], pageClock: bad }, { now }).why, JSON.stringify(bad));
});


/* ---- The prompter's marks ------------------------------------------------------------------------------------------------------------- */

const capWith = (moves = MOVES) => {
    const cap = new C.VtuberCapture({ root: tmp(), moves, movesId: MOVES_ID, BrowserWindow: null, MessageChannelMain: null });
    let writes = 0;
    cap.writeJson = async () => { writes += 1; };
    cap.s = { marks: [], ending: null, cameras: [], bad: 0 };
    return { cap, writes: () => writes };
};

test('a mark: a move on the list starts, ending the one open; null ends it; each mark written', () => {
    const { cap, writes } = capWith();
    const t = Date.now();
    assert.deepEqual(cap.mark(1, t, 'button'), { ok: true, marks: 1, open: 1 });
    assert.deepEqual(cap.mark(2, t + 8000, 'timer'), { ok: true, marks: 2, open: 2 });
    assert.deepEqual(cap.mark(null, t + 9000, 'pause'), { ok: true, marks: 2, open: null });
    assert.deepEqual(cap.mark(2, t + 12000, 'button'), { ok: true, marks: 3, open: 2 });
    assert.deepEqual(cap.mark(1, t + 13000, 'back'), { ok: true, marks: 4, open: 1 });
    assert.deepEqual(cap.s.marks.slice(0, 3), [
        { move: 1, start: t, end: t + 8000, by: 'button', endBy: 'timer' },
        { move: 2, start: t + 8000, end: t + 9000, by: 'timer', endBy: 'pause' },
        { move: 2, start: t + 12000, end: t + 13000, by: 'button', endBy: 'back' },
    ]);
    assert.equal(writes(), 0, 'not a write a mark: the next tick writes them');
    assert.equal(cap.s.dirty, true);
    assert.equal(cap.status().open, 1);
});

test('a mark is refused: no session, a move not on the list, a time out of reach or before the last mark', () => {
    const { cap } = capWith();
    const t = Date.now();
    for (const m of [0, 49, 1.5, '1', true, undefined]) assert.equal(cap.mark(m, t).ok, false, String(m));
    for (const at of [NaN, Infinity, '1', null, 0, t + 25 * 3600e3]) assert.equal(cap.mark(1, at).ok, false, String(at));
    assert.equal(cap.mark(1, t, 'evil').ok, true);
    assert.equal(cap.s.marks[0].by, 'key', 'an unknown "by" is kept as a key');
    assert.equal(cap.mark(2, t - 1).ok, false, 'before the open move started');
    assert.equal(cap.mark(null, t + 100).ok, true);
    assert.deepEqual(cap.mark(null, t + 50), { ok: true, marks: 1, open: null }, 'an end with nothing open: nothing to do');
    assert.equal(cap.mark(3, t + 50).ok, false, 'before the last end');
    assert.equal(cap.s.marks.length, 1);
    cap.s.ending = Promise.resolve();
    assert.equal(cap.mark(2, t + 200).ok, false, 'a session ending');
    cap.s = null;
    assert.deepEqual(cap.mark(2, t + 300), { ok: false, why: 'not recording' });
});

test('marks stop at their ceiling; an end still lands', () => {
    const { cap } = capWith();
    const t = Date.now();
    for (let i = 0; i < C.MARKS_MAX; i += 1) cap.mark(1 + (i % 48), t + i);
    assert.equal(cap.s.marks.length, C.MARKS_MAX);
    assert.equal(cap.mark(1, t + C.MARKS_MAX).ok, false);
    assert.equal(cap.s.marks[C.MARKS_MAX - 1].end, t + C.MARKS_MAX, 'the open one was ended');
    assert.equal(cap.mark(null, t + C.MARKS_MAX + 1).ok, true);
});

test("session.json's page clock: the gap between the page's clock and the capture window's, each against main's as it came", () => {
    const { cap } = capWith();
    const s = { ...cap.s, id: 'x', cameras: [], pageClock: { now: 1000, wall: 6000 }, capClock: { now: 2000.5, wall: 2001 } };
    // (The page 5000 behind main's wall, the capture window 0.5 behind: session ms = page ms + 4999.5.)
    assert.equal(cap.session(s).clock.page.offsetMs, 4999.5);
    assert.equal(cap.session({ ...s, capClock: null }).clock.page.offsetMs, null, 'not measured');
});

/* ---- The thumbs --------------------------------------------------------------------------------------------------------------------- */

test("a thumb: a JPEG's bytes from a camera that's on, at most one per camera per 200 ms, passed on as is", () => {
    const got = [];
    const cap = new C.VtuberCapture({ root: tmp(), onThumb: (k, d) => got.push([k, d]), BrowserWindow: null, MessageChannelMain: null });
    const s = { cameras: [{ k: 0, state: 'on' }, { k: 1, state: 'failed' }], bad: 0 };
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).buffer;
    cap.onMessage(s, { type: 'thumb', k: 0, data: jpeg });
    assert.equal(got.length, 1);
    assert.equal(got[0][0], 0);
    assert.deepEqual([...got[0][1]], [0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    cap.onMessage(s, { type: 'thumb', k: 0, data: jpeg });
    assert.equal(got.length, 1, 'too soon after the last');
    assert.equal(s.bad, 0, 'too soon is not bad');
    const bad = [
        { k: 1, data: jpeg }, { k: 2, data: jpeg }, { k: '0', data: jpeg }, { k: 0, data: 'ffd8' }, { k: 0, data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]).buffer },
        { k: 0, data: new Uint8Array(3).buffer }, { k: 0, data: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(C.THUMB_MAX)]) },
    ];
    for (const m of bad) cap.onMessage(s, { type: 'thumb', ...m });
    assert.equal(s.bad, bad.length);
    assert.equal(got.length, 1);
});

/* ---- The live record ---------------------------------------------------------------------------------------------------------------- */

/** A kept frame as main's vtuber.js holds it (frame n; a face's 4 names' worth of readings). */
const entryOf = (n) => ({
    n, at: 1000 + n * 33.3, t: [500 + n * 33.3, 400 + n * 33.3, 1.7e12 + n * 33, 4.5, 640, 360], result: 'face', frame: { n },
    st: STATE_KEYS.map(() => 0), g: new Float32Array(6), fr: new Float32Array(4 + 21).fill(0.25),
});

test('the live record: a header with the page clock, every frame and event, read back whole; 0600, never over a file', async () => {
    const dir = tmp();
    const live = await L.openLiveRecord(dir, { id: 'sess', pageOrigin: 1.7e12, app: { name: 't' } });
    const names = ['a', 'b', 'c', 'd'];
    live.event('start', { camera: 'x' }, 900);
    for (let n = 0; n < 50; n += 1) assert.equal(live.add(entryOf(n), names), true);
    live.add(entryOf(50), ['a', 'b', 'c', 'e']);
    await live.flush();
    await live.close();
    assert.equal(live.add(entryOf(51), names), false, 'closed');
    const file = path.join(dir, L.LIVE_FILE);
    assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
    const r = L.readLive(fs.readFileSync(file));
    assert.equal(r.header.kind, L.LIVE_KIND);
    assert.equal(r.header.v, L.LIVE_V);
    assert.equal(r.header.pageOrigin, 1.7e12);
    assert.equal(r.header.id, 'sess');
    assert.equal(r.frames.length, 51);
    assert.equal(r.frames[0].page, 500);
    assert.equal(r.frames[0].face.s.length, 4, 'the face read with its names');
    assert.deepEqual(r.events.map((e) => e.ev), ['start', 'names', 'names']);
    assert.equal(live.frames, 51);
    assert.equal(live.events, 3);
    await assert.rejects(L.openLiveRecord(dir, {}), /EEXIST/);
});

test('a live record cut short (a crash after a flush) reads to its last whole line', async () => {
    const dir = tmp();
    const live = await L.openLiveRecord(dir, { id: 'x', pageOrigin: 1 });
    for (let n = 0; n < 20; n += 1) live.add(entryOf(n), ['a', 'b', 'c', 'd']);
    await live.flush();
    await new Promise((r) => setTimeout(r, 50));
    const buf = fs.readFileSync(path.join(dir, L.LIVE_FILE));
    await live.close();
    const r = L.readLive(buf);
    assert.equal(r.frames.length, 20, 'everything up to the flush');
    const cut = L.readLive(buf.subarray(0, buf.length - 7));
    assert.ok(cut.header && cut.frames.length <= 20 && cut.frames.length >= 15, `${cut.frames.length} frames from a cut file`);
    assert.throws(() => zlib.gunzipSync(buf), /unexpected end/, 'a plain read would refuse it');
});

test("the live record never waits: past its ceiling a frame is counted lost", async () => {
    const dir = tmp();
    const live = await L.openLiveRecord(dir, { id: 'x' }, { pendingMax: 1, level: 0 });
    live.add(entryOf(0), null);
    for (let n = 1; n < 10; n += 1) live.add(entryOf(n), null);
    assert.ok(live.lost >= 1, `lost ${live.lost}`);
    assert.equal(live.frames + live.lost, 10);
    await live.close();
});

test('the live record never hangs: a write error, or a disk that stops taking writes, and its flush and close still return', async () => {
    const { Writable } = require('node:stream');
    // (An output that fails its second write, as a full disk does.)
    let n = 0;
    const failing = new Writable({ write(chunk, enc, cb) { n += 1; if (n >= 2) { const e = new Error('no space'); e.code = 'ENOSPC'; cb(e); } else cb(); } });
    const a = await L.openLiveRecord('/nowhere', { id: 'x' }, { fsp: { open: async () => ({ createWriteStream: () => failing }) }, waitMs: 2000 });
    await a.flush();
    for (let i = 0; i < 50; i += 1) a.event('x', { pad: 'y'.repeat(2000) + i }, i);
    await a.flush();
    await new Promise((r) => setImmediate(r));
    assert.equal(a.failed && a.failed.code, 'ENOSPC');
    let t = Date.now();
    await a.close();
    assert.ok(Date.now() - t < 1000, 'closed at once');
    assert.equal(a.add(entryOf(0), null), false, 'nothing taken after');
    // (An output that never finishes a write: each wait gives up after waitMs.)
    const stuck = new Writable({ write() { /* never calls back */ } });
    const b = await L.openLiveRecord('/nowhere', { id: 'y' }, { fsp: { open: async () => ({ createWriteStream: () => stuck }) }, waitMs: 150, closeWaitMs: 300, level: 0 });
    for (let i = 0; i < 20; i += 1) b.event('x', { pad: 'z'.repeat(20000) + i }, i);
    t = Date.now();
    await b.flush();
    assert.equal(b.slow, 1, 'a slow flush is counted');
    assert.equal(b.failed, null, 'a slow flush never ends the record (review CAP-3 step 0)');
    assert.equal(b.event('x', {}, 99), true, 'still taking lines');
    await b.flush();
    assert.equal(b.slow, 1, 'a flush while one runs returns at once');
    await b.close();
    assert.ok(Date.now() - t < 1500, `flush and close gave up (${Date.now() - t} ms)`);
    assert.ok(b.failed, 'the close said so');
});

/* ---- The move list and the disk ------------------------------------------------------------------------------------------------------- */

test('the move list: 48 moves numbered in order, each with words and seconds; about a quarter-hour, frozen', () => {
    assert.equal(MOVES.length, 48);
    MOVES.forEach((m, i) => {
        assert.equal(m.n, i + 1);
        assert.ok(typeof m.text === 'string' && m.text.length > 5);
        assert.ok(Number.isInteger(m.s) && m.s >= 5 && m.s <= 300);
    });
    const total = MOVES.reduce((a, m) => a + m.s, 0);
    assert.ok(total >= 13 * 60 && total <= 17 * 60, `${total} s`);
    assert.equal(MOVES[0].text, MOVES[47].text, 'starts and ends on the claps');
    assert.ok(Object.isFrozen(MOVES) && Object.isFrozen(MOVES[0]));
});

test("the disk for the card: what's free, hours above the floor, and whether an hour fits", async () => {
    const floor = 1e9;
    const cap = new C.VtuberCapture({ root: tmp(), floor, statfs: async () => ({ bavail: 30, bsize: 1e9 }), BrowserWindow: null, MessageChannelMain: null });
    const one = await cap.room(1);
    assert.equal(one.free, 30e9);
    assert.equal(one.hour, C.hourBytes([{ fps: 30 }], C.BITRATE.default));
    assert.ok(Math.abs(one.hours - (29e9 / one.hour)) < 1e-9);
    assert.equal(one.canStart, true);
    const nine = await cap.room(9);
    assert.equal(nine.hour, C.hourBytes(Array.from({ length: 8 }, () => ({ fps: 30 })), C.BITRATE.default), 'at most 8 cameras');
    const low = new C.VtuberCapture({ root: tmp(), floor, statfs: async () => ({ bavail: 2, bsize: 1e9 }), BrowserWindow: null, MessageChannelMain: null });
    assert.equal((await low.room(1)).canStart, false);
    const broken = new C.VtuberCapture({ root: tmp(), floor, statfs: async () => { throw new Error('no'); }, BrowserWindow: null, MessageChannelMain: null });
    assert.deepEqual(await broken.room(1), { free: null, floor, hour: one.hour, hours: null, canStart: false });
});
