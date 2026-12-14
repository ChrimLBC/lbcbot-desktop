'use strict';

/**
 * CAP-7p: a phone's own MP4 as one more camera. The reading against ffprobe's own (fixtures made with the ffmpeg command line, never the
 * app's), hostile files, the remux (each sample's NAL units byte-equal, keyframes marked, the file's own times), the refusals, undo, and
 * the own-clock fit on made tracks with a known offset and rate.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const P = require('../src/main/vtuberCapturePhone');
const { parseIndex } = require('../src/main/vtuberCapture');
const M = require('../tools/captureMp4Make');
const C = require('../tools/captureCalib');

const FIX = path.join(__dirname, 'fixtures', 'phone');
const fx = (name) => path.join(FIX, name);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cap7p-'));
const code = async (file) => { try { await P.readMp4(file); return 'ok'; } catch (e) { return e.code; } };

/** A made H.264-ish stream: an SPS, a PPS, and samples of 1-3 NAL units (an IDR every `gop`). */
function madeSamples(n, { gop = 10, dur = 1500, cto = null } = {}) {
    const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1e, 0xab, 0xcd]), pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const samples = [];
    for (let i = 0; i < n; i += 1) {
        const key = i % gop === 0;
        const nals = [Buffer.from([0x09, 0xf0]), Buffer.concat([Buffer.from([key ? 0x65 : 0x41]), crypto.randomBytes(20 + (i % 7) * 13)])];
        samples.push({ data: M.avccOf(nals), dur, key, cto: cto ? cto(i) : 0, nals });
    }
    return { sps, pps, samples, avcC: M.makeAvcC({ sps: [sps], pps: [pps] }) };
}
const SESSION_START = Date.parse('2026-12-14T20:00:00Z');
function made(n = 40, opts = {}, mp4 = {}) {
    const s = madeSamples(n, opts);
    const { video = {}, created = M.mp4Date(SESSION_START + 2000 + (n * 1500) / 90), ...rest } = mp4;
    return { s, buf: M.makeMp4({ video: { w: 64, h: 48, samples: s.samples, avcC: s.avcC, ...video }, created, audio: { timescale: 48000, samples: Array.from({ length: 20 }, () => ({ data: crypto.randomBytes(30), dur: 1024 })) }, ...rest }) };
}
function write(dir, name, buf) { const f = path.join(dir, name); fs.writeFileSync(f, buf); return f; }
/** A finished session folder (root/id) whose start and stop are given. */
function session(root, startMs, stopMs, cams = 2) {
    const id = '20261214-150000-abc123', dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ kind: 'lbcbot-capture', v: 1, id, start: { wall: new Date(startMs).toISOString() }, stop: { wall: new Date(stopMs).toISOString(), why: 'stopped' }, cameras: Array.from({ length: cams }, (_, k) => ({ k, label: `cam ${k}`, state: 'on', kept: 100, video: `cam-${k}.h264`, index: `cam-${k}.idx` })) }));
    return { id, dir };
}

/* ---- Reading ------------------------------------------------------------------------------------------------------------------------- */

test('H.264 at a constant rate: every sample where ffprobe finds it, keyframes and times', async () => {
    const info = await P.readMp4(fx('h264-cfr.mp4'));
    const want = JSON.parse(fs.readFileSync(fx('h264-cfr.json'), 'utf8')).packets;
    const v = info.video, s = v.samples;
    assert.equal(s.n, want.length);
    want.forEach(([pos, size, key, pts], i) => { assert.equal(s.offset[i], pos); assert.equal(s.size[i], size); assert.equal(s.key[i], key); assert.equal(s.pts[i] - s.pts[0], pts - want[0][3]); });
    assert.equal(v.w, 96); assert.equal(v.h, 64); assert.equal(v.fps, 30); assert.equal(v.vfr, 0);
    assert.match(v.codec, /^avc1\.42/);
    assert.equal(info.created, Date.parse('2026-12-14T20:15:12Z'));
    assert.ok(Math.abs(v.durationMs - 2000) < 1);
});

test('H.264 at a variable rate with B-frames: presentation times as ffprobe gives them, gaps kept', async () => {
    const info = await P.readMp4(fx('h264-vfr.mp4'));
    const want = JSON.parse(fs.readFileSync(fx('h264-vfr.json'), 'utf8')).packets;
    const v = info.video, s = v.samples;
    assert.equal(s.n, want.length);
    const shift = s.pts[0] - want[0][3];
    want.forEach(([pos, size, key, pts], i) => { assert.equal(s.offset[i], pos); assert.equal(s.size[i], size); assert.equal(s.key[i], key); assert.equal(s.pts[i] - shift, pts); });
    assert.equal(v.fps, 60);
    assert.ok(v.vfr > 0, 'the dropped stretches show as a variable rate');
    const us = Array.from(v.us).sort((a, b) => a - b);
    assert.ok(us.some((x, i) => i && x - us[i - 1] > 100000), 'a gap of 8 frames stays a gap');
});

test('refused: HEVC, cut off (moov at the end or the start), not a video, sound only', async () => {
    assert.equal(await code(fx('hevc.mp4')), 'hevc');
    assert.equal(await code(fx('cut.mp4')), 'cut');
    assert.equal(await code(fx('faststart-cut.mp4')), 'cut');
    assert.equal(await code(fx('not-video.txt')), 'notVideo');
    assert.equal(await code(fx('audio.m4a')), 'notVideo');
    const dir = tmp();
    assert.equal(await code(write(dir, 'empty.mp4', Buffer.alloc(0))), 'notVideo');
    assert.equal(await code(write(dir, 'zeros.mp4', Buffer.alloc(4096))), 'notVideo');
    assert.equal(await code(write(dir, 'random.mp4', crypto.randomBytes(4096))), 'notVideo');
    assert.equal(await code(write(dir, 'hvc1.mp4', made(10, {}, { video: { entryType: 'hvc1' } }).buf)), 'hevc');
    assert.equal(await code(write(dir, 'turned.mp4', made(10, {}, { video: { turn: 90 } }).buf)), 'rotated');
    assert.equal(await code(write(dir, 'vp9.mp4', made(10, {}, { video: { entryType: 'vp09', config: M.box('vpcC', Buffer.alloc(12)) } }).buf)), 'codec');
});

/** The made file with one 4-byte field patched: the first `type` box inside the moov, `at` bytes into its payload. */
function patched(buf, type, at, value, big = false) {
    const out = Buffer.from(buf);
    const moov = out.lastIndexOf(Buffer.from('moov'));
    const i = out.indexOf(Buffer.from(type), moov);
    assert.ok(i > 0, type);
    if (big) out.writeBigUInt64BE(BigInt(value), i + 4 + at); else out.writeUInt32BE(value >>> 0, i + 4 + at);
    return out;
}

test('hostile sizes, counts and offsets are refused, never followed', async () => {
    const dir = tmp(), { buf } = made(30);
    assert.equal(await code(write(dir, 'ok.mp4', buf)), 'ok');
    const cases = {
        'trak past moov': [patched(buf, 'trak', -8, 0xfffffff0), 'bad'],
        'box of 4 bytes': [patched(buf, 'mdia', -8, 4), 'bad'],
        'largesize past moov': [(() => { const b = patched(buf, 'udta', -8, 1); return b; })(), 'bad'],
        'stsz count huge': [patched(buf, 'stsz', 8, 0x7fffffff), 'bad'],
        'stsz table past its box': [patched(buf, 'stsz', 8, 5000), 'bad'],
        'stco count past its box': [patched(buf, 'stco', 4, 0x10000000), 'bad'],
        'stco offset past the end': [patched(buf, 'stco', 8, 0xfffffff0), 'cut'],
        'stsc first chunk 0': [patched(buf, 'stsc', 8, 0), 'bad'],
        'stts count past its box': [patched(buf, 'stts', 4, 0x20000000), 'bad'],
        'mdhd timescale 0': [patched(buf, 'mdhd', 12, 0), 'bad'],
        'avcC 3-byte lengths': [(() => { const b = Buffer.from(buf); const i = b.indexOf(Buffer.from('avcC')); b[i + 4 + 4] = 0xfe; return b; })(), 'bad'],
        'avcC SPS past its box': [(() => { const b = Buffer.from(buf); const i = b.indexOf(Buffer.from('avcC')); b.writeUInt16BE(0xffff, i + 4 + 6); return b; })(), 'bad'],
    };
    for (const [name, [b, want]] of Object.entries(cases)) assert.equal(await code(write(dir, 'x.mp4', b)), want, name);
    // Many empty boxes in the moov: a ceiling, not a hang.
    const many = Buffer.concat([M.box('ftyp', Buffer.from('mp42\0\0\0\0isom')), M.box('moov', Array.from({ length: P.LIMIT.boxes + 10 }, () => M.box('free')))]);
    assert.equal(await code(write(dir, 'many.mp4', many)), 'bad');
});

/* ---- Taking it in ------------------------------------------------------------------------------------------------------------------- */

/** The session's camera k read back: each kept row's NAL units (Annex B), and its key and time. */
function readBack(dir, k) {
    const rows = parseIndex(fs.readFileSync(path.join(dir, `cam-${k}.idx`), 'utf8'));
    const video = fs.readFileSync(path.join(dir, `cam-${k}.h264`));
    return rows.map((r) => ({ ...r, nals: M.splitAnnexB(video.subarray(r.offset, r.offset + r.size)) }));
}
/** A sample's NAL units straight from the file at ffprobe's place (4-byte lengths), independent of the app's reading. */
function sourceNals(file, pos, size) {
    const b = fs.readFileSync(file).subarray(pos, pos + size), out = [];
    for (let p = 0; p < b.length;) { const len = b.readUInt32BE(p); out.push(b.subarray(p + 4, p + 4 + len)); p += 4 + len; }
    return out;
}

for (const name of ['h264-cfr', 'h264-vfr']) {
    test(`remux of ${name}: each sample's NAL units byte-equal, keys marked, times its own, the camera marked own-clock; undo`, async () => {
        const root = tmp(), file = fx(`${name}.mp4`);
        const { id, dir } = session(root, Date.parse('2026-12-14T20:15:09Z'), Date.parse('2026-12-14T20:15:12Z'));
        const said = [];
        const r = await P.addPhoneVideo({ root, id, file, onProgress: (x) => said.push(x) });
        assert.equal(r.ok, true, r.why);
        assert.equal(r.k, 2);
        assert.equal(said[said.length - 1].phase, 'done');
        const want = JSON.parse(fs.readFileSync(fx(`${name}.json`), 'utf8')).packets;
        const got = readBack(dir, 2);
        assert.equal(got.length, want.length);
        const info = await P.readMp4(file);
        got.forEach((row, i) => {
            const [pos, size, key, pts] = want[i];
            const src = sourceNals(file, pos, size);
            const body = key ? row.nals.slice(row.nals.length - src.length) : row.nals;
            if (key) assert.ok(row.nals.length >= src.length + 2 && (row.nals[0][0] & 31) === 7 && (row.nals[1][0] & 31) === 8, 'SPS and PPS before a keyframe');
            else assert.equal(row.nals.length, src.length);
            body.forEach((nal, j) => assert.ok(nal.equals(src[j]), `sample ${i} NAL ${j}`));
            assert.equal(row.key, key === 1);
            assert.ok(Math.abs(row.ts - got[0].ts - ((pts - want[0][3]) * 1e6) / info.video.timescale) <= 1, `sample ${i} time`);
            assert.equal(row.ts, info.video.us[i]);
        });
        const doc = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
        const cam = doc.cameras.find((c) => c.k === 2);
        assert.equal(cam.clock, 'own');
        assert.equal(cam.phone.file, `${name}.mp4`);
        assert.equal(cam.phone.bytes, fs.statSync(file).size);
        assert.equal(cam.phone.sha256, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        assert.deepEqual([cam.phone.width, cam.phone.height], [96, 64]);
        assert.equal(cam.codec, info.video.codec);
        assert.match(r.line, /^Phone added: 96×64, (30|60) fps, 0:02$/);
        assert.deepEqual(fs.readdirSync(dir).sort(), ['cam-2.h264', 'cam-2.idx', 'session.json']);
        // A second one is refused; undo puts the session back as it was.
        assert.equal((await P.addPhoneVideo({ root, id, file })).code, 'has');
        assert.equal((await P.removePhoneVideo({ root, id, k: 2 })).ok, true);
        assert.deepEqual(fs.readdirSync(dir), ['session.json']);
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).cameras.length, 2);
        const last = await P.lastSession(root);
        assert.equal(last.id, id); assert.equal(last.phone, null); assert.equal(last.cameras, 2);
    });
}

test('a keyframe that carries its own SPS gets no second one', () => {
    const sps = Buffer.from([0x67, 1, 2]), pps = Buffer.from([0x68, 3]), idr = Buffer.from([0x65, 9, 9]);
    const out = M.splitAnnexB(P.annexB(M.avccOf([sps, pps, idr]), 4, true, [sps, pps]));
    assert.deepEqual(out.map((n) => n[0]), [0x67, 0x68, 0x65]);
    assert.throws(() => P.annexB(Buffer.from([0, 0, 0, 9, 1, 2]), 4, false, []), /past its sample/);
    // One with its SPS but not its PPS gets the PPS alone, after its SPS; one with its PPS only gets the SPS first.
    assert.deepEqual(M.splitAnnexB(P.annexB(M.avccOf([Buffer.from([0x09, 0xf0]), sps, idr]), 4, true, [sps, pps])).map((n) => n[0]), [0x09, 0x67, 0x68, 0x65]);
    assert.deepEqual(M.splitAnnexB(P.annexB(M.avccOf([pps, idr]), 4, true, [sps, pps])).map((n) => n[0]), [0x67, 0x68, 0x65]);
});

test('dates past 2100 are no date; a negative composition offset in a version-0 ctts is read signed', async () => {
    assert.equal(P.dateOf(M.mp4Date(Date.UTC(2150, 0, 1))), null);
    assert.equal(P.dateOf(Number.MAX_SAFE_INTEGER), null);
    assert.equal(P.dateOf(M.mp4Date(SESSION_START)), SESSION_START);
    const dir0 = tmp(), { buf } = made(20, { cto: (i) => (i % 2 ? -1500 : 1500) });
    const v = (await P.readMp4(write(dir0, 'neg.mp4', buf))).video;
    const pts = Array.from(v.samples.pts);
    assert.ok(Math.max(...pts) - Math.min(...pts) < 40 * 1500, 'no offset read as 4 billion ticks');
    fs.rmSync(dir0, { recursive: true });
});

test('a failure after the copy (session.json not written) takes the camera\'s files back out; a retry then works', async () => {
    const root = tmp(), dir0 = tmp();
    const { buf } = made(120);
    const file = write(dir0, '20261214_150001.mp4', buf);
    const s = session(root, SESSION_START + 500, SESSION_START + 2500);
    const real = fs.promises.writeFile;
    fs.promises.writeFile = async (f, ...rest) => { if (String(f).endsWith('session.json.tmp')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return real(f, ...rest); };
    let r;
    try { r = await P.addPhoneVideo({ root, id: s.id, file }); } finally { fs.promises.writeFile = real; }
    assert.equal(r.ok, false);
    assert.equal(r.code, 'failed');
    assert.deepEqual(fs.readdirSync(s.dir).sort(), ['session.json']);
    const again = await P.addPhoneVideo({ root, id: s.id, file });
    assert.equal(again.ok, true);
    assert.equal(again.k, 2);
    assert.deepEqual(fs.readdirSync(s.dir).sort(), ['cam-2.h264', 'cam-2.idx', 'session.json']);
    fs.rmSync(root, { recursive: true }); fs.rmSync(dir0, { recursive: true });
});

test('refused against the session: much shorter, another day; a NAL past its sample leaves nothing behind', async () => {
    const root = tmp(), dir0 = tmp();
    const { buf } = made(40); // (2/3 s at 60 fps, dated to end 2 s after the session's start)
    const file = write(dir0, '20261214_150001.mp4', buf);
    const long = session(root, SESSION_START, SESSION_START + 10000);
    const r1 = await P.addPhoneVideo({ root, id: long.id, file });
    assert.equal(r1.code, 'short');
    assert.match(r1.why, /^That video is 0:01; the session is 0:10\./);
    fs.rmSync(path.join(root, long.id), { recursive: true });
    const s = session(root, SESSION_START + 86400000, SESSION_START + 86400000 + 900);
    const other = write(dir0, 'phone.mp4', buf);
    const r2 = await P.addPhoneVideo({ root, id: s.id, file: other });
    assert.equal(r2.code, 'apart');
    assert.match(r2.why, /^That video was recorded Dec 1[45], .* not during this session\.$/);
    // A sample whose NAL length runs past it: refused at the copy, no part file left.
    fs.rmSync(path.join(root, s.id), { recursive: true });
    const s2 = session(root, SESSION_START + 1500, SESSION_START + 2300);
    const bad = Buffer.from(buf), at = bad.indexOf(Buffer.from([0, 0, 0, 2, 0x09, 0xf0]));
    bad.writeUInt32BE(0x00ffffff, at + 6);
    const r3 = await P.addPhoneVideo({ root, id: s2.id, file: write(dir0, 'bad.mp4', bad) });
    assert.equal(r3.code, 'bad');
    assert.deepEqual(fs.readdirSync(path.join(root, s2.id)), ['session.json']);
    assert.equal((await P.addPhoneVideo({ root, id: s2.id, file: fx('not-video.txt') })).code, 'notVideo');
    assert.equal((await P.addPhoneVideo({ root, id: s2.id, file: path.join(dir0, 'missing.mp4') })).code, 'notVideo');
    assert.equal((await P.addPhoneVideo({ root, id: '../x', file })).code, 'session');
});

test('the file placed by its name, else its date as the end (Android writes it at the close), else as the start', () => {
    const start = Date.parse('2026-12-14T20:00:00Z'), stop = start + 600000, durationMs = 600000;
    const name = (ms) => { const d = new Date(ms), p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.mp4`; };
    const byName = P.placeFile({ name: name(start - 3000), created: start - 3000 + durationMs, durationMs, start, stop });
    assert.deepEqual([byName.by, byName.at], ['name', start - 3000]);
    assert.equal(P.placeFile({ name: name(start + 5000), created: null, durationMs, start, stop }).by, 'name');
    const end = P.placeFile({ name: 'x.mp4', created: start + 2000 + durationMs, durationMs, start, stop });
    assert.deepEqual([end.by, end.at], ['end', start + 2000]);
    assert.equal(P.placeFile({ name: 'x.mp4', created: start - 1000, durationMs, start, stop }).by, 'start');
    assert.equal(P.placeFile({ name: 'x.mp4', created: null, durationMs, start, stop }).by, 'none');
    assert.equal(P.dateOf(0), null);
    assert.equal(P.dateOf(Math.floor(start / 1000)), start, 'seconds since 1970 read as such');
});

/* ---- The own clock ------------------------------------------------------------------------------------------------------------------ */

/** Made readings of one motion seen by two cameras: the front on the session's clock, the other on its own (offset, ppm), 10 minutes. */
function clockScene({ offsetMs, ppm, minutes = 10, fps = [30, 60], seed = 3 }) {
    const rnd = C.rng(seed), bursts = [];
    for (let t = 0; t < minutes * 60000; t += 700 + rnd() * 2500) bursts.push({ t, d: 200 + rnd() * 900, a: [rnd() - 0.5, rnd() - 0.5], j: Math.floor(rnd() * 7) });
    const pos = (j, t) => { let x = 0, y = 0; for (const b of bursts) { if (b.j !== j && j !== 0) continue; const u = Math.min(1, Math.max(0, (t - b.t) / b.d)); const s = u * u * (3 - 2 * u); x += b.a[0] * s * 200; y += b.a[1] * s * 200; } return [x, y]; };
    const S0 = 1.8e12, rate = ppm * 1e-6;
    const make = (k, f, own) => {
        const n = Math.floor(minutes * 60 * f), J = C.JOINTS, at = new Float64Array(n), p = new Float32Array(n * J * 2), ok = new Uint8Array(n * J);
        for (let i = 0; i < n; i += 1) {
            const tOwn = (i * 1000) / f; // (its own clock)
            const truth = own ? tOwn / (1 + rate) : tOwn; // (session ms from the start)
            at[i] = S0 + (own ? tOwn - offsetMs : tOwn);
            for (const [jj, j] of C.SYNC_JOINTS.map((x, q) => [q, x])) { const [x, y] = pos(jj, truth); p[(i * J + j) * 2] = 500 + x; p[(i * J + j) * 2 + 1] = 400 + y; ok[i * J + j] = 1; }
            for (const [j, x] of [[11, 420], [12, 580]]) { p[(i * J + j) * 2] = x; p[(i * J + j) * 2 + 1] = 300; ok[i * J + j] = 1; }
        }
        return { k, n, J, at, pos: p, ok, dt: 1000 / f, fps: f, w: 1920, h: 1080 };
    };
    return [make(0, fps[0], false), make(1, fps[1], true)];
}

test('own clock: a 2.4 s offset and +60 ppm recovered by motion; the re-timed track sits at one offset', () => {
    const tracks = clockScene({ offsetMs: 2400, ppm: 60 });
    const fit = C.clockFit(tracks, 1);
    // (The camera placed 2.4 s early: its times read 2.4 s less than the front's at its start, drifting +60 ppm.)
    const startD = fit.d0 + fit.rate * (tracks[0].at[0] - fit.pivot);
    assert.ok(Math.abs(startD + 2400) < 1, `offset at the start ${startD}`);
    assert.ok(Math.abs(fit.rate * 1e6 - 60) < 2, `ppm ${fit.rate * 1e6}`);
    const m = C.clockOfLine(fit.d0, fit.rate, fit.pivot), tr = C.retimed(tracks[1], m);
    assert.equal(fit.line.rateUsed, true);
    // Every frame of the re-timed track sits at its true front time (within 1 ms).
    let worst = 0;
    for (let i = 0; i < tr.n; i += 997) { const truth = tracks[0].at[0] + ((i * 1000) / 60) / (1 + 60e-6); worst = Math.max(worst, Math.abs(tr.at[i] - truth)); }
    assert.ok(worst < 1, `worst ${worst} ms`);
    // A camera on the session's clock: rate 0, its offset as it is.
    const plain = clockScene({ offsetMs: 0, ppm: 0 }), f2 = C.clockFit(plain, 1);
    assert.ok(Math.abs(f2.rate * 1e6) < 1 && Math.abs(f2.d0) < 1);
});

test('own clock maps compose, and the default sync never sees a window', () => {
    const a = C.clockOfLine(-2400, 60e-6, 5e5), b = C.clockOfLine(1.5, -3e-6, 5e5), ab = C.clockThen(a, b);
    for (const t of [0, 3e5, 9e5]) assert.ok(Math.abs(C.clockAt(ab, t) - C.clockAt(b, C.clockAt(a, t))) < 1e-6);
    const [r, c] = clockScene({ offsetMs: 0, ppm: 0, minutes: 1 });
    assert.deepEqual(C.pairsWith(r, c, 0, {}), C.pairsWith(r, c, 0, { from: -Infinity, to: Infinity }));
});
