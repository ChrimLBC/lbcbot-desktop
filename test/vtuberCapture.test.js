'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('../src/main/vtuberCapture');
const Q = require('../src/renderer/vtuberCaptureQueue');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vtuber-capture-test-')); made.push(d); return d; };
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const modeOf = (f) => (fs.statSync(f).mode & 0o777).toString(8);
/** A row as the capture window sends it, for frame n of camera 0. */
const rowOf = (n, extra = {}) => ({ k: 0, n, ts: 1e9 + n * 33333, inHand: 1.7e12 + n * 33.3 + 0.1234, capture: null, wall: 1.7e12 + n * 33, w: 1920, h: 1080, key: n === 0, dropped: 0, ...extra });

/* ---- Path safety -------------------------------------------------------------------------------------------------------------------- */

test('a session folder comes only from an id of its own shape, straight under the capture folder', () => {
    const root = path.join(os.tmpdir(), 'vc-root');
    const id = C.sessionId(new Date(2026, 11, 10, 9, 5, 7), () => 'a1b2c3');
    assert.equal(id, '20261210-090507-a1b2c3');
    assert.equal(C.sessionDir(root, id), path.join(root, id));
    assert.match(C.sessionId(), /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    for (const bad of ['..', `../${id}`, `${id}/..`, `x/${id}`, '/etc', '20261210-090507-A1B2C3', `${id}\n`, `${id}.json`, '', null, 5, {}]) {
        assert.throws(() => C.sessionDir(root, bad), /session id|capture folder/, JSON.stringify(bad));
    }
});

test('a camera file only for a camera number in range', async () => {
    const dir = tmp();
    for (const k of [-1, 8, 1.5, '0', NaN]) await assert.rejects(C.openCameraFiles(dir, k), /not a camera/, String(k));
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('start options: only cameras by device id, 30 or 60 fps, a bitrate in range; stand-ins only in a check', () => {
    const ok = C.cleanStart({ cameras: [{ deviceId: 'a', fps: 60, path: '/etc/passwd' }, { deviceId: 'b' }] });
    assert.deepEqual(ok, { cameras: [{ k: 0, deviceId: 'a', fps: 60 }, { k: 1, deviceId: 'b' }], bitrate: C.BITRATE.default, front: null, pageOrigin: null, pageClock: null, mode: 'moves' });
    const no = (o, why, allowStandins = false) => assert.ok(C.cleanStart(o, { allowStandins }).why, why);
    no(null, 'nothing');
    no({ cameras: [] }, 'no camera');
    no({ cameras: Array.from({ length: 9 }, (_, i) => ({ deviceId: `d${i}` })) }, 'more than 8');
    no({ cameras: [{ deviceId: 'a' }, { deviceId: 'a' }] }, 'the same camera twice');
    no({ cameras: [{ deviceId: 'a\nb' }] }, 'a control character');
    no({ cameras: [{ deviceId: 'x'.repeat(513) }] }, 'too long');
    no({ cameras: [{ deviceId: 7 }] }, 'not a string');
    no({ cameras: [{ deviceId: 'a', fps: 45 }] }, 'fps 45');
    for (const bitrate of [999999, 50e6 + 1, 1.5e6 + 0.5, '10000000', NaN]) no({ cameras: [{ deviceId: 'a' }], bitrate }, `bitrate ${bitrate}`);
    assert.equal(C.cleanStart({ cameras: [{ deviceId: 'a' }], bitrate: 1e6 }).bitrate, 1e6);
    const standin = { fps: 30, offsetMs: 40, jitterMs: 8 };
    no({ cameras: [{ standin }] }, 'a stand-in outside a check');
    assert.deepEqual(C.cleanStart({ cameras: [{ standin: { ...standin, extra: 1 } }] }, { allowStandins: true }).cameras, [{ k: 0, standin }]);
    no({ cameras: [{ standin: { ...standin, jitterMs: 34 } }] }, 'jitter past a frame', true);
    no({ cameras: [{ standin: { ...standin, fps: 61 } }] }, 'fps past 60', true);
});

test("a row from the capture window: checked, its chunk's bytes taken, everything else dropped", () => {
    const data = Uint8Array.from([0, 0, 0, 1, 0x67, 9]).buffer;
    const r = C.cleanRow({ ...rowOf(0), data, evil: '../x' }, 1);
    assert.deepEqual(Object.keys(r).sort(), ['capture', 'data', 'dropped', 'h', 'inHand', 'k', 'key', 'n', 'ts', 'w', 'wall'].sort());
    assert.deepEqual([...r.data], [0, 0, 0, 1, 0x67, 9]);
    const view = new Uint8Array(Uint8Array.from([1, 2, 3, 4, 5]).buffer, 1, 3);
    assert.deepEqual([...C.cleanRow({ ...rowOf(1), data: view }, 1).data], [2, 3, 4], "a view: its own bytes only");
    assert.equal(C.cleanRow({ ...rowOf(2, { dropped: Q.DROP.queue }), data }, 1).data, null, 'a dropped row carries no bytes');
    assert.equal(C.cleanRow({ ...rowOf(3), data, key: 'yes' }, 1).key, false);
    const no = (m, why) => assert.equal(C.cleanRow(m, 1), null, why);
    no({ ...rowOf(0), k: 1, data }, 'a camera not in the session');
    no({ ...rowOf(0), n: -1, data }, 'n below 0');
    no({ ...rowOf(0), ts: NaN, data }, 'ts not a number');
    no({ ...rowOf(0), ts: 2 ** 60, data }, 'ts past a safe integer');
    no({ ...rowOf(0), capture: 'now', data }, 'capture time not a number');
    no({ ...rowOf(0), w: 20000, data }, 'width past 16384');
    no({ ...rowOf(0), dropped: 7, data }, 'an unknown drop code');
    no(rowOf(0), 'a kept row without bytes');
    no({ ...rowOf(0), data: new ArrayBuffer(0) }, 'a kept row with no bytes');
    no({ ...rowOf(0), data: 'AAAA' }, 'bytes as a string');
    const big = C.cleanRow({ ...rowOf(0), data: new ArrayBuffer(32 * 1024 * 1024 + 1) }, 1);
    assert.deepEqual([big.dropped, big.data], [Q.DROP.main, null], 'a chunk past 32 MB: its row stays, dropped by main');
    no(null, 'nothing');
});

/* ---- The index writer --------------------------------------------------------------------------------------------------------------- */

test('a camera writer: the video, then the rows that name it, each 0600; offsets run on; dropped frames get a row', async () => {
    const dir = tmp();
    const w = await C.openCameraFiles(dir, 0);
    const a = Buffer.from([0, 0, 0, 1, 0x67, 1, 2]), b = Buffer.from([0, 0, 0, 1, 0x41, 3]);
    assert.equal(w.add(rowOf(0), a), Q.DROP.kept);
    assert.equal(w.add(rowOf(1, { dropped: Q.DROP.queue }), null), Q.DROP.queue);
    assert.equal(w.add(rowOf(2), b), Q.DROP.kept);
    assert.equal(w.pending, a.length + b.length);
    const idx = path.join(dir, 'cam-0.idx'), video = path.join(dir, 'cam-0.h264');
    assert.equal(C.parseIndex(fs.readFileSync(idx, 'utf8')).length, 0, 'rows wait for the flush');
    await w.flush();
    assert.equal(w.pending, 0);
    assert.deepEqual(fs.readFileSync(video), Buffer.concat([a, b]));
    const rows = C.parseIndex(fs.readFileSync(idx, 'utf8'));
    assert.deepEqual(rows.map((r) => [r.n, r.offset, r.size, r.key, r.dropped]), [[0, 0, a.length, true, 0], [1, -1, 0, false, 1], [2, a.length, b.length, false, 0]]);
    assert.equal(rows[0].ts, 1e9);
    assert.equal(rows[0].inHand, 1.7e12 + 0.123, 'in-hand to the µs');
    assert.equal(rows[0].capture, null);
    assert.match(fs.readFileSync(idx, 'utf8'), /^# lbcbot-capture index v1.*\nn\toffset\tsize\tkey\tts_us\tin_hand_ms\tcapture_ms\twall_ms\tw\th\tdropped\n/);
    await w.close();
    assert.equal(modeOf(idx), '600');
    assert.equal(modeOf(video), '600');
    assert.equal(w.add(rowOf(3), a), Q.DROP.stop, 'nothing after the close');
    await assert.rejects(C.openCameraFiles(dir, 0), { code: 'EEXIST' }, 'never over a file already there');
});

test("a failed write (a full disk): the index never names the video that didn't land, and the writer says so", async () => {
    const dir = tmp();
    const real = fs.promises;
    let full = false;
    const fsp = {
        open: async (file, flags, mode) => {
            const h = await real.open(file, flags, mode);
            if (!file.endsWith('.h264')) return h;
            return {
                close: () => h.close(),
                writev: async (bufs, pos) => { if (full) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); return h.writev(bufs, pos); },
                write: (...args) => h.write(...args),
            };
        },
    };
    const w = await C.openCameraFiles(dir, 0, { fsp });
    w.add(rowOf(0), Buffer.from([1, 2, 3]));
    await w.flush();
    full = true;
    w.add(rowOf(1), Buffer.from([4, 5]));
    await assert.rejects(w.flush(), { code: 'ENOSPC' });
    assert.equal(w.failed.code, 'ENOSPC');
    await assert.rejects(w.flush(), { code: 'ENOSPC' }, 'it stays failed');
    await w.close();
    const rows = C.parseIndex(fs.readFileSync(path.join(dir, 'cam-0.idx'), 'utf8'));
    assert.deepEqual(rows.map((r) => r.n), [0]);
    assert.equal(fs.statSync(path.join(dir, 'cam-0.h264')).size, 3);
});

test("main's write queue: past its ceiling a chunk is dropped, and so is every chunk after it up to a keyframe; nothing waits", async () => {
    const dir = tmp();
    const w = await C.openCameraFiles(dir, 0, { pendingMax: 100 });
    assert.equal(w.add(rowOf(0), Buffer.alloc(99)), Q.DROP.kept);
    const r = rowOf(1);
    assert.equal(w.add(r, Buffer.alloc(2)), Q.DROP.main);
    assert.equal(r.offset, -1);
    assert.equal(w.add(rowOf(2), Buffer.alloc(1)), Q.DROP.main, 'a P-frame that fits, but its reference is gone');
    assert.equal(w.add(rowOf(3, { dropped: Q.DROP.queue }), null), Q.DROP.queue);
    const flushing = w.flush();
    assert.equal(w.pending, 99, 'bytes being written still count');
    assert.equal(w.add(rowOf(4), Buffer.alloc(2)), Q.DROP.main);
    await flushing;
    assert.equal(w.pending, 0);
    assert.equal(w.add(rowOf(5), Buffer.alloc(1)), Q.DROP.main, 'still no keyframe');
    assert.equal(w.add(rowOf(6, { key: true }), Buffer.alloc(3)), Q.DROP.kept, 'a keyframe that fits starts it again');
    assert.equal(w.add(rowOf(7), Buffer.alloc(1)), Q.DROP.kept);
    const after = await C.openCameraFiles(dir, 1, { pendingMax: 100 });
    assert.equal(after.add(rowOf(0, { k: 1, dropped: Q.DROP.main }), null), Q.DROP.main, "the window's own drop by main (a chunk too big)");
    assert.equal(after.add(rowOf(1, { k: 1 }), Buffer.alloc(1)), Q.DROP.main);
    await Promise.all([w.flush(), after.close()]);
    const rows = C.parseIndex(fs.readFileSync(path.join(dir, 'cam-0.idx'), 'utf8'));
    assert.deepEqual(rows.map((x) => x.dropped), [0, 3, 3, 1, 3, 3, 0, 0]);
    assert.deepEqual(rows.filter((x) => !x.dropped).map((x) => [x.offset, x.size]), [[0, 99], [99, 3], [102, 1]]);
    await w.close();
});

test('a disk that has stalled: past the rows ceiling a row is counted, not kept, and the stream waits for a keyframe', async () => {
    const dir = tmp();
    const w = await C.openCameraFiles(dir, 0, { rowsMax: 2 });
    w.add(rowOf(0), Buffer.alloc(1));
    w.add(rowOf(1), Buffer.alloc(1));
    assert.equal(w.add(rowOf(2), Buffer.alloc(1)), Q.DROP.main);
    assert.equal(w.rowsLost, 1);
    await w.flush();
    assert.equal(w.add(rowOf(3), Buffer.alloc(1)), Q.DROP.main);
    assert.equal(w.add(rowOf(4, { key: true }), Buffer.alloc(1)), Q.DROP.kept);
    await w.close();
});

test("an index cut short (a crash mid-line) reads back without its last part-row", () => {
    const text = C.indexRow({ ...rowOf(0), offset: 0, size: 5 }) + C.indexRow({ ...rowOf(1), offset: 5, size: 2, capture: 1.7e12 + 1 }) + '2\t7\t3\t0\t10000';
    const rows = C.parseIndex(text);
    assert.deepEqual(rows.map((r) => r.n), [0, 1]);
    assert.equal(rows[1].capture, 1.7e12 + 1);
    assert.equal(C.parseIndex('# head\n').length, 0);
});

test('session.json is written whole (beside, then renamed over), 0600, never through a link left at its temporary name', async () => {
    const dir = tmp();
    const target = path.join(tmp(), 'elsewhere');
    fs.writeFileSync(target, 'untouched');
    fs.symlinkSync(target, path.join(dir, 'session.json.tmp'));
    await C.writeSessionJson(dir, { kind: C.SESSION_KIND, v: C.SESSION_V, marks: [] });
    await C.writeSessionJson(dir, { kind: C.SESSION_KIND, v: C.SESSION_V, marks: [], stop: { why: 'stopped' } });
    assert.deepEqual(fs.readdirSync(dir), ['session.json']);
    assert.equal(modeOf(path.join(dir, 'session.json')), '600');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).stop.why, 'stopped');
    assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
});

/* ---- The clock fit ------------------------------------------------------------------------------------------------------------------ */

test('the fit: the least in-hand - camera time; a camera time that goes back starts it again', () => {
    const f = C.makeFit();
    assert.equal(f.offsetMs, null);
    assert.equal(f.map(1000), null);
    const base = 5e6; // µs
    const waits = [5, 3, 7, 3.5];
    const over = waits.map((d, i) => f.add(base + i * 33333, 1000 + (base + i * 33333) / 1000 + d));
    assert.equal(f.offsetMs, 1003);
    assert.deepEqual(over.map((x) => Math.round(x * 1000) / 1000), [0, 0, 4, 0.5], 'each frame against the best so far');
    assert.equal(f.map(base), base / 1000 + 1003);
    assert.equal(f.count, 4);
    f.add(1000, 2000 + 1 + 9);
    assert.equal(f.count, 1, 'the camera reopened: its clock went back');
    assert.equal(f.offsetMs, 2009);
});

/* ---- The disk guard ----------------------------------------------------------------------------------------------------------------- */

test('the disk guard: room for an hour above the floor to start, the floor to go on', async () => {
    assert.equal(C.hourBytes([{ standin: { fps: 30 } }], 10e6), 5635800000, '10 Mbps × 1.25 for an hour, and 100 B an index row');
    assert.equal(C.hourBytes([{ deviceId: 'a' }], 10e6), 5625000000 + 60 * 3600 * 100, 'a camera with fps unset may run at 60');
    assert.equal(C.hourBytes([{ fps: 30 }, { fps: 30 }, { fps: 60 }], 10e6), 3 * 5625000000 + 120 * 3600 * 100);
    assert.equal(C.roomToStart(C.FLOOR_BYTES + 100, 100), true);
    assert.equal(C.roomToStart(C.FLOOR_BYTES + 99, 100), false);
    assert.equal(C.roomToGoOn(C.FLOOR_BYTES), true);
    assert.equal(C.roomToGoOn(C.FLOOR_BYTES - 1), false);
    assert.equal(await C.freeBytes(async () => ({ bavail: 10n, bsize: 4096 }), '/x'), 40960);
});

test('a session never starts without room for an hour, or with a stand-in outside a check; no folder is made', async () => {
    const root = path.join(tmp(), C.CAPTURE_DIR);
    const cap = new C.VtuberCapture({ root, app: { name: 'test', version: '0' }, statfs: async () => ({ bavail: 1, bsize: 1e9 }), BrowserWindow: null, MessageChannelMain: null });
    const r = await cap.start({ cameras: [{ deviceId: 'a' }] });
    assert.equal(r.ok, false);
    assert.match(r.why, /room/);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal(modeOf(root), '700');
    const s = await cap.start({ cameras: [{ standin: { fps: 30, offsetMs: 0, jitterMs: 1 } }] });
    assert.equal(s.ok, false);
    assert.equal(cap.running, false);
    assert.equal(cap.holds({}), false, 'no session: no camera for any page');
    assert.deepEqual(cap.status(), { running: false });
});

/* ---- Back-pressure (the capture window's queue) ------------------------------------------------------------------------------------- */

test("back-pressure: 8 frames in the encoder, then frames are dropped and counted; every frame gets one row, in order", () => {
    const out = [];
    const q = Q.makeCamQueue({ emit: (row, data) => out.push([row.n, row.dropped, data]) });
    const meta = (n) => ({ n, ts: n * 1000 });
    for (let n = 0; n < 8; n += 1) assert.equal(q.offer(meta(n)), true);
    assert.equal(q.offer(meta(8)), false, 'the ninth waits for nothing');
    assert.equal(q.inFlight, 8);
    assert.equal(out.length, 0, "a drop waits behind frames still in the encoder");
    assert.equal(q.chunk(0, true, 'A'), true);
    assert.deepEqual(out.shift(), [0, Q.DROP.kept, 'A']);
    assert.equal(q.chunk(3000, false, 'D'), true, 'frames 1 and 2 never came out');
    assert.deepEqual(out.splice(0), [[1, Q.DROP.encoder, null], [2, Q.DROP.encoder, null], [3, Q.DROP.kept, 'D']]);
    assert.equal(q.chunk(99999, false, 'X'), false);
    assert.equal(q.orphans, 1);
    assert.equal(q.inFlight, 4);
    q.drop(meta(9), Q.DROP.stop);
    q.flush(Q.DROP.stop);
    assert.deepEqual(out.map((x) => x[0]), [4, 5, 6, 7, 8, 9]);
    assert.deepEqual(out.map((x) => x[1]), [4, 4, 4, 4, Q.DROP.queue, Q.DROP.stop]);
    assert.equal(q.inFlight, 0);
    assert.equal(q.waiting, 0);
    q.drop(meta(10), Q.DROP.queue);
    assert.deepEqual(out.pop(), [10, Q.DROP.queue, null], 'nothing ahead: a drop goes out at once');
});

test('the codec level holds the mode; the barcode reads back, and a wrong bit is caught', () => {
    assert.equal(Q.codecFor(1280, 720, 30), 'avc1.64001f');
    assert.equal(Q.codecFor(1920, 1080, 30), 'avc1.640028');
    assert.equal(Q.codecFor(1920, 1080, 60), 'avc1.64002a');
    assert.equal(Q.codecFor(3840, 2160, 30), 'avc1.640033');
    assert.equal(Q.codecFor(3840, 2160, 60), 'avc1.640034');
    for (const [t, n] of [[0, 0], [2 ** 40 - 1, 65535], [123456789012, 4321]]) assert.deepEqual(Q.barcodeRead(Q.barcodeBytes(t, n)), { timeUs: t, count: n });
    const b = Q.barcodeBytes(5e9, 7);
    b[2] ^= 4;
    assert.equal(Q.barcodeRead(b), null);
});
