'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MAX_CAMERAS, INDEX_COLUMNS, sessionDir, indexRow, writeSessionJson } = require('./vtuberCapture');

/**
 * A phone's own video as one more camera of a finished capture session (HANDOFF-vtuber-capture CAP-7p). The phone records with its own
 * camera app (1080p at 60 fps, stabilization off); after the session the MP4 is copied to the PC and the Capture card takes it in.
 *
 * <p>Remuxed, never re-encoded: each H.264 sample's NAL units go into `cam-<k>.h264` as Annex B, byte for byte, with the stream's SPS and
 * PPS (from avcC) before each keyframe that doesn't carry its own, as the recorder's encoder writes them; one `cam-<k>.idx` row a sample, in
 * the file's decode order, its time the file's own (ts_us, the presentation time), so frames at a variable rate stay as they came. Its
 * session times are the file's placed at `phone.placedAt`, a guess from the file's dates (seconds off at best): the camera is marked
 * `clock: 'own'` in session.json, and the offline sync (tools/captureCalib.js clockFit) fits its offset and its clock's rate.
 *
 * <p>The MP4 reading is ours (ISO/IEC 14496-12 boxes, 14496-15 avcC): no library, no ffmpeg. Every size and count is checked against its
 * box and the file before it's used: a box never runs past its parent, a table never promises more entries than its box holds, a sample
 * never sits past the end of the file (a file still copying, or cut short), and the moov is read whole only below a ceiling.
 */

/** Seconds from 1904 (MP4's epoch) to 1970. */
const MP4_EPOCH_S = 2082844800;
/**
 * The reader's ceilings. CAP-7p2: at most 4 SPS and 4 PPS of 1 KB each (a phone writes one SPS of about 20 bytes and one PPS of about 5),
 * since each goes before every keyframe that lacks its own; and what the copy adds to the samples themselves (those parameter sets, the
 * index's rows) at most the file's own size plus `overhead`, so a small file never writes a big one.
 */
const LIMIT = Object.freeze({ depth: 12, boxes: 500000, top: 100000, moov: 64 * 1024 * 1024, samples: 4000000, sample: 64 * 1024 * 1024, sps: 4, pps: 4, paramSet: 1024, overhead: 64 * 1024 * 1024 });
/** An index row's most bytes (11 columns; its widest numbers are about 25 characters). */
const ROW_MAX = 256;
const INDEX_HEAD = `# lbcbot-capture index v1 (a phone's own file, remuxed: ts_us its own presentation time; in_hand_ms its placing + ts)\n${INDEX_COLUMNS.join('\t')}\n`;
/** A video shorter than this share of the session can't be its phone camera. */
const SHORT_SHARE = 0.5;
/** The file's dates against the session's: this much slack for a phone clock or a start a little before or after. */
const APART_SLACK_MS = 120000;
const START_CODE = Buffer.from([0, 0, 0, 1]);
const COPY_BLOCK = 8 * 1024 * 1024;

/** A refusal: `code` names it (the card's line comes from WHY), `detail` is for the log. */
class PhoneError extends Error {
    constructor(code, detail = '') { super(detail || code); this.code = code; this.detail = detail; }
}

const fmtLen = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const fmtWhen = (ms) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fpsLabel = (fps) => (Math.abs(fps - Math.round(fps)) < 0.1 ? String(Math.round(fps)) : fps.toFixed(1));

/** The card's one line for each refusal. */
const WHY = Object.freeze({
    notVideo: () => "That isn't a video the app can read. Pick the phone's MP4.",
    cut: () => 'That video is cut short. Copy it from the phone again.',
    hevc: () => 'That video is HEVC. In the phone’s camera settings turn off High efficiency video, then record again.',
    codec: () => 'That video isn’t H.264. Record with the phone’s own camera app.',
    rotated: () => 'That video is upright. Record with the phone turned sideways.',
    bad: () => "That video's file is damaged. Copy it from the phone again.",
    short: (x) => `That video is ${fmtLen(x.durationMs)}; the session is ${fmtLen(x.sessionMs)}. Pick the one recorded with it.`,
    apart: (x) => `That video was recorded ${fmtWhen(x.when)}, not during this session.`,
    has: () => 'This session has its phone video already.',
    running: () => 'Stop the recording first.',
    busy: () => 'A phone video is being added already.',
    session: () => "Couldn't find that session.",
    full: () => 'Not enough free space on this disk for the copy.',
    failed: () => "Couldn't copy the video. Try again.",
});

/* ---- The MP4's boxes ------------------------------------------------------------------------------------------------------------------- */

const printable = (type) => /^[\x20-\x7e]{4}$/.test(type);
/** Text kept printable for a log line (CAP-7p2): a box type or a fourcc is any 4 bytes. */
const esc = (x) => String(x).replace(/[^\x20-\x7e]/g, (c) => { const n = c.charCodeAt(0); return n < 256 ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u${n.toString(16).padStart(4, '0')}`; });

/** A box's children in buf[s, e): [{ type, s (payload), e }]. Each must fit its parent, so a walk always ends. */
function children(buf, s, e, count) {
    const out = [];
    let p = s;
    while (p < e) {
        if (e - p < 8) throw new PhoneError('bad', `a box header cut short at ${p}`);
        let len = buf.readUInt32BE(p), hdr = 8;
        const type = buf.toString('latin1', p + 4, p + 8);
        if (len === 1) {
            if (e - p < 16) throw new PhoneError('bad', `a large box header cut short at ${p}`);
            const big = buf.readBigUInt64BE(p + 8);
            if (big > BigInt(e - p)) throw new PhoneError('bad', `${esc(type)} runs past its parent`);
            len = Number(big); hdr = 16;
        } else if (len === 0) len = e - p;
        if (len < hdr || p + len > e) throw new PhoneError('bad', `${esc(type)} runs past its parent (${len} at ${p})`);
        if ((count.n += 1) > LIMIT.boxes) throw new PhoneError('bad', 'too many boxes');
        out.push({ type, s: p + hdr, e: p + len });
        p += len;
    }
    return out;
}
const kid = (buf, box, type, count) => children(buf, box.s, box.e, count).find((b) => b.type === type) || null;
const kids = (buf, box, type, count) => children(buf, box.s, box.e, count).filter((b) => b.type === type);
/** A full box's payload past version and flags, with at least `need` bytes: { v, p }. */
function full(buf, box, need) {
    if (!box || box.e - box.s < 4 + need) throw new PhoneError('bad', `${box ? box.type : 'a box'} too short`);
    return { v: buf[box.s], p: box.s + 4 };
}
/** A table of `n` entries of `size` bytes from p, inside the box: the count can't promise more than the box holds. */
function table(box, p, n, size, what) {
    if (!(n >= 0) || p + n * size > box.e) throw new PhoneError('bad', `${what} promises ${n} entries past its box`);
    return n;
}

/** The top-level boxes, read by their headers alone: [{ type, start, hdr, len, cut }]. */
async function topBoxes(fh, size) {
    const out = [], head = Buffer.alloc(16);
    let pos = 0;
    while (pos < size) {
        if (out.length >= LIMIT.top) throw new PhoneError('bad', 'too many top-level boxes');
        const want = Math.min(16, size - pos);
        const { bytesRead } = await fh.read(head, 0, want, pos);
        if (bytesRead < 8) { out.push({ type: null, start: pos, cut: true }); break; }
        let len = head.readUInt32BE(0), hdr = 8;
        const type = head.toString('latin1', 4, 8);
        if (!printable(type)) { out.push({ type: null, start: pos, junk: true }); break; }
        if (len === 1) {
            if (bytesRead < 16) { out.push({ type, start: pos, cut: true }); break; }
            const big = head.readBigUInt64BE(8);
            len = big > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(big); hdr = 16;
        } else if (len === 0) len = size - pos;
        if (len < hdr) { out.push({ type, start: pos, junk: true }); break; }
        if (pos + len > size) { out.push({ type, start: pos, hdr, len, cut: true }); break; }
        out.push({ type, start: pos, hdr, len });
        pos += len;
    }
    return out;
}

/** avcC (14496-15 §5.3.3.1): the profile, its compatibility and level, the NAL length size, and the SPS and PPS. */
function parseAvcC(buf, box) {
    const b = buf.subarray(box.s, box.e);
    if (b.length < 7 || b[0] !== 1) throw new PhoneError('bad', 'avcC: not version 1');
    const lenSize = (b[4] & 3) + 1;
    if (lenSize === 3) throw new PhoneError('bad', 'avcC: a 3-byte NAL length');
    let p = 5;
    const sets = (n) => {
        const list = [];
        for (let i = 0; i < n; i += 1) {
            if (p + 2 > b.length) throw new PhoneError('bad', 'avcC: a parameter set cut short');
            const len = b.readUInt16BE(p); p += 2;
            if (!len || p + len > b.length) throw new PhoneError('bad', 'avcC: a parameter set past its box');
            if (len > LIMIT.paramSet) throw new PhoneError('notVideo', `avcC: a parameter set of ${len} bytes`);
            list.push(Buffer.from(b.subarray(p, p + len))); p += len;
        }
        return list;
    };
    const nSps = b[p++] & 31;
    if (nSps > LIMIT.sps) throw new PhoneError('notVideo', `avcC: ${nSps} SPS`);
    const sps = sets(nSps);
    if (p >= b.length) throw new PhoneError('bad', 'avcC: no PPS count');
    const nPps = b[p++];
    if (nPps > LIMIT.pps) throw new PhoneError('notVideo', `avcC: ${nPps} PPS`);
    const pps = sets(nPps);
    if (!sps.length || !pps.length) throw new PhoneError('bad', 'avcC: no SPS or no PPS');
    const hex = (x) => x.toString(16).padStart(2, '0');
    return { profile: b[1], compat: b[2], level: b[3], lenSize, sps, pps, codec: `avc1.${hex(b[1])}${hex(b[2])}${hex(b[3])}` };
}

/** tkhd's matrix as a turn in degrees (0, 90, 180, 270), and its width and height. */
function tkhdOf(buf, box) {
    const { v, p } = full(buf, box, 0);
    const at = p + (v === 1 ? 32 : 20) + 16; // (times and ids, then reserved, layer, group, volume, reserved)
    if (at + 44 > box.e) throw new PhoneError('bad', 'tkhd too short');
    const a = buf.readInt32BE(at) / 65536, b = buf.readInt32BE(at + 4) / 65536;
    const turn = ((Math.round((Math.atan2(b, a) * 180) / Math.PI / 90) * 90) % 360 + 360) % 360;
    return { turn, w: buf.readUInt32BE(at + 36) / 65536, h: buf.readUInt32BE(at + 40) / 65536 };
}

/** A track's sample table: each sample's file offset, size, keyframe, decode and presentation ticks. */
function samplesOf(buf, stbl, count, fileSize) {
    const box = (t) => kid(buf, stbl, t, count);
    // Sizes.
    let n, sizeOf;
    const stsz = box('stsz'), stz2 = box('stz2');
    if (stsz) {
        const { p } = full(buf, stsz, 8);
        const fixed = buf.readUInt32BE(p);
        n = buf.readUInt32BE(p + 4);
        if (n > LIMIT.samples) throw new PhoneError('bad', `${n} samples`);
        if (!fixed) table(stsz, p + 8, n, 4, 'stsz');
        sizeOf = fixed ? () => fixed : (i) => buf.readUInt32BE(p + 8 + i * 4);
    } else if (stz2) {
        const { p } = full(buf, stz2, 8);
        const field = buf[p + 3];
        n = buf.readUInt32BE(p + 4);
        if (n > LIMIT.samples) throw new PhoneError('bad', `${n} samples`);
        if (![4, 8, 16].includes(field)) throw new PhoneError('bad', `stz2 field ${field}`);
        table(stz2, p + 8, Math.ceil((n * field) / 8), 1, 'stz2');
        sizeOf = field === 16 ? (i) => buf.readUInt16BE(p + 8 + i * 2) : field === 8 ? (i) => buf[p + 8 + i] : (i) => (buf[p + 8 + (i >> 1)] >> ((i & 1) ? 0 : 4)) & 15;
    } else throw new PhoneError('bad', 'no sample sizes');
    if (!n) throw new PhoneError('bad', 'no samples');
    // Chunk offsets.
    const stco = box('stco'), co64 = box('co64');
    let chunks;
    if (stco) {
        const { p } = full(buf, stco, 4);
        const m = table(stco, p + 4, buf.readUInt32BE(p), 4, 'stco');
        if (m > LIMIT.samples) throw new PhoneError('bad', `${m} chunks`);
        chunks = Float64Array.from({ length: m }, (_, i) => buf.readUInt32BE(p + 4 + i * 4));
    } else if (co64) {
        const { p } = full(buf, co64, 4);
        const m = table(co64, p + 4, buf.readUInt32BE(p), 8, 'co64');
        if (m > LIMIT.samples) throw new PhoneError('bad', `${m} chunks`);
        chunks = Float64Array.from({ length: m }, (_, i) => { const x = buf.readBigUInt64BE(p + 4 + i * 8); return x > BigInt(fileSize) ? Infinity : Number(x); });
    } else throw new PhoneError('bad', 'no chunk offsets');
    // Samples to chunks.
    const stsc = box('stsc');
    if (!stsc) throw new PhoneError('bad', 'no stsc');
    const sc = full(buf, stsc, 4), runs = table(stsc, sc.p + 4, buf.readUInt32BE(sc.p), 12, 'stsc');
    const offset = new Float64Array(n), size = new Uint32Array(n);
    let i = 0;
    for (let r = 0; r < runs && i < n; r += 1) {
        const q = sc.p + 4 + r * 12, first = buf.readUInt32BE(q), per = buf.readUInt32BE(q + 4);
        const next = r + 1 < runs ? buf.readUInt32BE(q + 12) : chunks.length + 1;
        if (first < 1 || next <= first || per < 1 || per > n) throw new PhoneError('bad', `stsc run ${r}: ${first} ${per} ${next}`);
        for (let c = first; c < next && c <= chunks.length && i < n; c += 1) {
            let at = chunks[c - 1];
            for (let k = 0; k < per && i < n; k += 1) { offset[i] = at; size[i] = sizeOf(i); at += size[i]; i += 1; }
        }
    }
    if (i < n) throw new PhoneError('bad', `the chunks hold ${i} of ${n} samples`);
    // Decode times.
    const stts = box('stts');
    if (!stts) throw new PhoneError('bad', 'no stts');
    const tt = full(buf, stts, 4), tn = table(stts, tt.p + 4, buf.readUInt32BE(tt.p), 8, 'stts');
    const dts = new Float64Array(n);
    let t = 0;
    i = 0;
    for (let r = 0; r < tn && i < n; r += 1) {
        const cnt = buf.readUInt32BE(tt.p + 4 + r * 8), delta = buf.readUInt32BE(tt.p + 8 + r * 8);
        for (let k = 0; k < cnt && i < n; k += 1) { dts[i] = t; t += delta; i += 1; }
    }
    if (i < n) throw new PhoneError('bad', `stts times ${i} of ${n} samples`);
    const lastDelta = n > 1 ? dts[n - 1] - dts[n - 2] : 0;
    // Presentation offsets (B-frames).
    const pts = Float64Array.from(dts);
    const ctts = box('ctts');
    if (ctts) {
        const ct = full(buf, ctts, 4), cn = table(ctts, ct.p + 4, buf.readUInt32BE(ct.p), 8, 'ctts');
        i = 0;
        for (let r = 0; r < cn && i < n; r += 1) {
            const cnt = buf.readUInt32BE(ct.p + 4 + r * 8), off = buf.readInt32BE(ct.p + 8 + r * 8); // (signed in v0 too: muxers write negative offsets there)
            for (let k = 0; k < cnt && i < n; k += 1) { pts[i] += off; i += 1; }
        }
    }
    // Keyframes (no stss: every sample is one).
    const key = new Uint8Array(n);
    const stss = box('stss');
    if (stss) {
        const ss = full(buf, stss, 4), kn = table(stss, ss.p + 4, buf.readUInt32BE(ss.p), 4, 'stss');
        for (let r = 0; r < kn; r += 1) { const x = buf.readUInt32BE(ss.p + 4 + r * 4); if (x >= 1 && x <= n) key[x - 1] = 1; }
    } else key.fill(1);
    let past = 0, bytes = 0;
    for (let j = 0; j < n; j += 1) {
        if (size[j] > LIMIT.sample) throw new PhoneError('bad', `sample ${j}: ${size[j]} bytes`);
        if (!(offset[j] + size[j] <= fileSize)) past += 1;
        bytes += size[j];
    }
    return { n, offset, size, key, dts, pts, lastDelta, past, bytes };
}

/**
 * The phone's MP4 read: { size, brands, created (ms since 1970, or null), video: { codec, avc, w, h, turn, timescale, durationMs, fps,
 * vfr, keys, samples } }, or a PhoneError (notVideo, cut, hevc, codec, rotated, bad). The file is never read whole: its top-level boxes by
 * their headers, then the moov alone.
 */
async function readMp4(file) {
    const { fh, st } = await openFile(file);
    try { return await readFrom(fh, st.size); } finally { await fh.close(); }
}

/**
 * The picked file opened for reading, once (CAP-7p2): looked at first, and anything but a regular file refused before it's opened (a named
 * pipe would hang the read); opened without blocking, and refused unless the handle is the very file looked at. { fh, st }.
 */
async function openFile(file) {
    const first = await fs.promises.stat(file);
    if (!first.isFile()) throw new PhoneError('notVideo', 'not a regular file');
    const fh = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    try {
        const st = await fh.stat();
        if (!st.isFile() || st.dev !== first.dev || st.ino !== first.ino) throw new PhoneError('notVideo', 'not the file looked at');
        return { fh, st };
    } catch (e) { await fh.close().catch(() => {}); throw e; }
}

/** Refuses a file whose size or date moved since it was opened: still being copied in, or changed between the passes (CAP-7p2). */
async function unchanged(fh, st, when) {
    const now = await fh.stat();
    if (now.size !== st.size || now.mtimeMs !== st.mtimeMs) throw new PhoneError('cut', `the file changed ${when}`);
}

/** readMp4's reading, of a file already open; `size` is its size when it was opened. */
async function readFrom(fh, size) {
    const top = await topBoxes(fh, size);
    const known = top.filter((b) => b.type);
    if (!known.length || !['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide'].includes(known[0].type)) throw new PhoneError('notVideo', 'no ftyp');
    if (!known.some((b) => b.type === 'ftyp' || b.type === 'moov')) throw new PhoneError('notVideo', 'no ftyp or moov');
    const moovBox = top.find((b) => b.type === 'moov');
    if (!moovBox || moovBox.cut) {
        if (top.some((b) => b.cut) || known.some((b) => b.type === 'mdat')) throw new PhoneError('cut', moovBox ? 'moov cut short' : 'no moov');
        throw new PhoneError('notVideo', 'no moov');
    }
    if (moovBox.len > LIMIT.moov) throw new PhoneError('bad', `moov of ${moovBox.len} bytes`);
    const ftyp = top.find((b) => b.type === 'ftyp' && !b.cut);
    let brands = [];
    if (ftyp && ftyp.len >= 16 && ftyp.len <= 4096) {
        const fb = Buffer.alloc(ftyp.len - ftyp.hdr);
        await fh.read(fb, 0, fb.length, ftyp.start + ftyp.hdr);
        for (let p = 0; p + 4 <= fb.length; p += 4) if (p !== 4) brands.push(fb.toString('latin1', p, p + 4));
        brands = brands.filter(printable);
    }
    const buf = Buffer.alloc(moovBox.len);
    const { bytesRead } = await fh.read(buf, 0, moovBox.len, moovBox.start);
    if (bytesRead !== moovBox.len) throw new PhoneError('cut', 'moov read short');
    const count = { n: 0 };
    const moov = { type: 'moov', s: moovBox.hdr, e: moovBox.len };
    // The movie's date.
    let created = null;
    const mvhd = kid(buf, moov, 'mvhd', count);
    if (mvhd) {
        const { v, p } = full(buf, mvhd, v8(buf, mvhd) ? 28 : 16);
        const sec = v === 1 ? Number(buf.readBigUInt64BE(p)) : buf.readUInt32BE(p);
        created = dateOf(sec);
    }
    // The video track (the first; any sound or data tracks are left as they are).
    let video = null, other = null;
    for (const trak of kids(buf, moov, 'trak', count)) {
        const mdia = kid(buf, trak, 'mdia', count), hdlr = mdia && kid(buf, mdia, 'hdlr', count);
        if (!hdlr) continue;
        const handler = buf.toString('latin1', full(buf, hdlr, 8).p + 4, full(buf, hdlr, 8).p + 8);
        if (handler !== 'vide') continue;
        const minf = kid(buf, mdia, 'minf', count), stbl = minf && kid(buf, minf, 'stbl', count), stsd = stbl && kid(buf, stbl, 'stsd', count);
        const mdhd = kid(buf, mdia, 'mdhd', count);
        if (!stsd || !mdhd) throw new PhoneError('bad', 'a video track with no stsd or mdhd');
        const sd = full(buf, stsd, 4);
        const entries = children(buf, sd.p + 4, stsd.e, count);
        if (!entries.length) throw new PhoneError('bad', 'stsd has no entry');
        const ent = entries[0], fourcc = ent.type;
        if (['hvc1', 'hev1', 'dvh1', 'dvhe'].includes(fourcc)) throw new PhoneError('hevc', fourcc);
        if (!['avc1', 'avc3'].includes(fourcc)) { other = esc(fourcc); continue; }
        if (ent.e - ent.s < 78) throw new PhoneError('bad', 'avc1 entry too short');
        const ew = buf.readUInt16BE(ent.s + 24), eh = buf.readUInt16BE(ent.s + 26);
        const avcCBox = children(buf, ent.s + 78, ent.e, count).find((b) => b.type === 'avcC');
        if (!avcCBox) throw new PhoneError('bad', 'no avcC');
        const avc = parseAvcC(buf, avcCBox);
        const md = full(buf, mdhd, v8(buf, mdhd) ? 28 : 16);
        const timescale = buf.readUInt32BE(md.p + (md.v === 1 ? 16 : 8));
        if (!timescale) throw new PhoneError('bad', 'mdhd timescale 0');
        const tk = kid(buf, trak, 'tkhd', count);
        const turn = tk ? tkhdOf(buf, tk).turn : 0;
        const s = samplesOf(buf, stbl, count, size);
        if (s.past) throw new PhoneError('cut', `${s.past} of ${s.n} samples past the end`);
        // (CAP-7p2: samples that overlap, or name the same bytes again, would copy more than the file holds.)
        if (s.bytes > size) throw new PhoneError('notVideo', `its samples add up to ${s.bytes} bytes, past the file's ${size}`);
        video = { fourcc, codec: avc.codec, avc, w: ew, h: eh, turn, timescale, samples: s };
        break;
    }
    if (!video) {
        if (other) throw new PhoneError('codec', other);
        throw new PhoneError('notVideo', 'no video track');
    }
    if (video.turn === 90 || video.turn === 270) throw new PhoneError('rotated', `turned ${video.turn}°`);
    if (!(video.w > 0 && video.h > 0)) throw new PhoneError('bad', 'no picture size');
    // Its times: microseconds of presentation, each sample's own; the rate from the middle gap.
    const s = video.samples, us = new Float64Array(s.n);
    for (let i = 0; i < s.n; i += 1) us[i] = Math.round((s.pts[i] * 1e6) / video.timescale);
    const sorted = Float64Array.from(us).sort();
    for (let i = 1; i < s.n; i += 1) if (sorted[i] === sorted[i - 1]) throw new PhoneError('bad', 'two samples at one time');
    const gaps = [];
    for (let i = 1; i < s.n; i += 1) gaps.push(sorted[i] - sorted[i - 1]);
    gaps.sort((a, b) => a - b);
    const mid = gaps.length ? gaps[gaps.length >> 1] : 1e6 / 30;
    const fps = Math.round((1e6 / mid) * 100) / 100;
    const vfr = gaps.length ? gaps.filter((g) => Math.abs(g - mid) > 0.02 * mid).length / gaps.length : 0;
    const durationMs = (sorted[s.n - 1] - sorted[0] + ((s.lastDelta * 1e6) / video.timescale || mid)) / 1000;
    let keys = 0;
    for (let i = 0; i < s.n; i += 1) keys += s.key[i];
    Object.assign(video, { us, fps, vfr: Math.round(vfr * 1000) / 1000, durationMs, keys, first: sorted[0] });
    return { size, brands, created, video };
}
/** Whether a full box is version 1 (64-bit times). */
function v8(buf, box) { return box.e - box.s >= 1 && buf[box.s] === 1; }
/** An MP4 date (seconds since 1904) as ms since 1970; a phone that wrote seconds since 1970 is read as such; 0, or past 2100, is no date. */
function dateOf(sec) {
    if (!(sec > 0) || !Number.isFinite(sec)) return null;
    const ms = (sec - MP4_EPOCH_S) * 1000;
    const fair = (x) => x > Date.UTC(2000, 0, 1) && x < Date.UTC(2100, 0, 1);
    if (fair(ms)) return ms;
    const unix = sec * 1000; // (some muxers wrote 1970's seconds)
    return fair(unix) ? unix : null;
}

/* ---- Where the file sits on the session's clock ------------------------------------------------------------------------------------ */

/** A phone's own file name as its start (Samsung: YYYYMMDD_HHMMSS, the phone's local time), in this computer's time zone; or null. */
function nameStart(name) {
    const m = /(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/.exec(String(name || ''));
    if (!m) return null;
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
    return new Date(y, mo - 1, d, h, mi, s).getTime();
}

/**
 * The file's first frame on the session's clock (ms since 1970: the session clock is the capture window's timeOrigin + now): from its
 * name (the phone's own start), its movie date as the end (Android's muxer writes it when the file closes) or as the start; the one that
 * overlaps the session most, the name first on a tie. { at, by, overlap } or { at: null } when the file has no date.
 */
function placeFile({ name, created, durationMs, start, stop }) {
    const cands = [];
    const byName = nameStart(name);
    if (byName != null) cands.push({ at: byName, by: 'name' });
    if (created != null) { cands.push({ at: created - durationMs, by: 'end' }); cands.push({ at: created, by: 'start' }); }
    if (!cands.length) return { at: null, by: 'none', overlap: null };
    for (const c of cands) c.overlap = Math.min(stop, c.at + durationMs) - Math.max(start, c.at);
    let best = cands[0];
    for (const c of cands) if (c.overlap > best.overlap + 1000) best = c;
    return best;
}

/** The session's start and stop (ms since 1970) from session.json. */
function spanOf(doc) {
    const a = doc && doc.start && Date.parse(doc.start.wall), b = doc && doc.stop && Date.parse(doc.stop.wall);
    return Number.isFinite(a) && Number.isFinite(b) && b > a ? { start: a, stop: b } : null;
}

/** Refuses a file that can't be this session's: much shorter, or recorded at another time. Returns the placing. */
function checkFits(info, doc, name) {
    const span = spanOf(doc);
    if (!span) throw new PhoneError('session', 'no start or stop');
    const sessionMs = span.stop - span.start, durationMs = info.video.durationMs;
    if (durationMs < SHORT_SHARE * sessionMs) throw new PhoneError('short', JSON.stringify({ durationMs, sessionMs }));
    const place = placeFile({ name, created: info.created, durationMs, ...span });
    if (place.at != null && !(place.overlap > -APART_SLACK_MS)) throw new PhoneError('apart', JSON.stringify({ when: place.at }));
    if (place.at == null) Object.assign(place, { at: span.start, by: 'none' });
    return place;
}

/* ---- The copy ------------------------------------------------------------------------------------------------------------------------ */

/**
 * One sample's AVCC bytes as Annex B: each NAL unit as it is behind a start code, the stream's SPS and PPS first on a keyframe that has
 * none of its own. Throws on a NAL length past the sample.
 */
function annexB(data, lenSize, key, paramSets) {
    const nals = [];
    let p = 0, hasSps = false, hasPps = false;
    while (p < data.length) {
        if (p + lenSize > data.length) throw new PhoneError('bad', 'a NAL length cut short');
        const len = data.readUIntBE(p, lenSize);
        p += lenSize;
        if (!len || p + len > data.length) throw new PhoneError('bad', 'a NAL past its sample');
        const nal = data.subarray(p, p + len);
        if ((nal[0] & 31) === 7) hasSps = true;
        if ((nal[0] & 31) === 8) hasPps = true;
        nals.push(nal);
        p += len;
    }
    // (Both missing, the usual case: SPS and PPS first. Only the PPS missing: it goes just before the first slice, after the sample's own
    // SPS; only the SPS missing: it goes first, before the sample's PPS.)
    const parts = [], type = (x) => x[0] & 31;
    let pps = key && !hasPps ? paramSets.filter((ps) => type(ps) === 8) : [];
    if (key && !hasSps) { for (const ps of [...paramSets.filter((x) => type(x) === 7), ...pps]) parts.push(START_CODE, ps); pps = []; }
    for (const nal of nals) {
        if (pps.length && type(nal) >= 1 && type(nal) <= 5) { for (const ps of pps) parts.push(START_CODE, ps); pps = []; }
        parts.push(START_CODE, nal);
    }
    for (const ps of pps) parts.push(START_CODE, ps);
    return Buffer.concat(parts);
}

/** sha256 of the open file's first `size` bytes (its size when opened), read in blocks, with progress. */
async function hashFile(fh, size, onBytes, signal) {
    const h = crypto.createHash('sha256'), buf = Buffer.allocUnsafe(COPY_BLOCK);
    let pos = 0;
    while (pos < size) {
        if (signal && signal.aborted) throw new PhoneError('failed', 'stopped');
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
        if (!bytesRead) throw new PhoneError('cut', 'the file ended early');
        h.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
        onBytes(bytesRead);
    }
    return h.digest('hex');
}

/** The lowest camera number free in the session (not named and no files of its own). */
async function freeCamera(dir, doc) {
    const used = new Set((doc.cameras || []).map((c) => c.k));
    for (let k = 0; k < MAX_CAMERAS; k += 1) {
        if (used.has(k)) continue;
        const taken = await Promise.all(['h264', 'idx'].map((x) => fs.promises.stat(path.join(dir, `cam-${k}.${x}`)).then(() => true, () => false)));
        if (!taken.some(Boolean)) return k;
    }
    return null;
}

const busy = new Set();

/**
 * What the copy writes at most (CAP-7p2), counted before it starts: { bytes, overhead }. Each NAL's length field becomes a 4-byte start
 * code, so a sample grows at most 5 / (lenSize + 1) times (all its NAL units of one byte; never with 4-byte lengths, a phone's); every
 * keyframe may get every parameter set; one index row a sample. `overhead` is what isn't the samples: the parameter sets and the index.
 */
function outBound(v) {
    const s = v.samples;
    const ps = [...v.avc.sps, ...v.avc.pps].reduce((a, x) => a + START_CODE.length + x.length, 0);
    const overhead = v.keys * ps + INDEX_HEAD.length + s.n * ROW_MAX;
    return { overhead, bytes: Math.ceil((s.bytes * 5) / (v.avc.lenSize + 1)) + overhead };
}

/**
 * Adds the phone's MP4 to finished session `id` under `root` as one more camera: checks it, copies its samples (cam-<k>.h264 + .idx,
 * written as .part and renamed when whole), then names it in session.json with its own clock. onProgress({ phase, done (0-1) }).
 * Returns { ok: true, k, camera, line } or { ok: false, code, why }.
 */
async function addPhoneVideo({ root, id, file, onProgress = () => {}, signal = null, log = () => {}, running = false, freeBytes = null, writeCap = null }) {
    if (running) return refuse('running');
    if (busy.has(id)) return refuse('busy');
    busy.add(id);
    let dir, parts = [], fh = null;
    try {
        try { dir = sessionDir(root, id); } catch { return refuse('session'); }
        const doc = await readDoc(dir);
        if (!doc || !doc.stop) return refuse('session');
        if ((doc.cameras || []).some((c) => c.clock === 'own')) return refuse('has');
        const name = path.basename(String(file || ''));
        // (CAP-7p2: one handle for the parse, the hash and the copy; the file's size and date checked unchanged after each.)
        let info, st;
        try { ({ fh, st } = await openFile(file)); info = await readFrom(fh, st.size); } catch (e) {
            if (e instanceof PhoneError) { log(`phone video refused: ${e.code} (${esc(e.detail)})`); return refuse(e.code, e.detail); }
            if (e && ['ENOENT', 'EISDIR', 'EACCES', 'ENOTDIR', 'ELOOP'].includes(e.code)) return refuse('notVideo', e.code);
            throw e;
        }
        let place;
        try { place = checkFits(info, doc, name); } catch (e) {
            if (e instanceof PhoneError) { log(`phone video refused: ${e.code} (${esc(e.detail)})`); return refuse(e.code, e.detail); }
            throw e;
        }
        await unchanged(fh, st, 'after it was read');
        const v = info.video, s = v.samples;
        // (A recorded session's clock is ms since 1970; a render scene's starts at 0, its clock.origin the wall at 0: the placing in its terms.)
        const base = doc.scene && doc.clock && Number.isFinite(doc.clock.origin) ? doc.clock.origin : 0;
        // (CAP-7p2: the free space is checked against what the copy really writes; the copy stops past that count; and what it adds to the
        // samples is held to the file's own size.)
        const most = outBound(v);
        if (most.overhead > info.size + LIMIT.overhead) throw new PhoneError('notVideo', `the copy would add ${most.overhead} bytes to a file of ${info.size}`);
        if (freeBytes != null) { const free = await freeBytes(dir); if (Number.isFinite(free) && free < most.bytes * 1.05 + 64 * 1024 * 1024) return refuse('full'); }
        const cap = Number.isFinite(writeCap) ? writeCap : most.bytes; // (writeCap: tests only, the guard's own check)
        const k = await freeCamera(dir, doc);
        if (k == null) return refuse('has', 'no camera number free');
        const total = info.size + s.bytes;
        let done = 0, lastSaid = 0;
        const tick = (phase, bytes) => {
            done += bytes;
            const now = Date.now();
            if (now - lastSaid >= 200) { lastSaid = now; onProgress({ phase, done: Math.min(1, done / total) }); }
        };
        onProgress({ phase: 'hash', done: 0 });
        const sha256 = await hashFile(fh, st.size, (b) => tick('hash', b), signal);
        await unchanged(fh, st, 'while it was hashed');
        // The copy: decode order, each sample's bytes read where the table says.
        const videoFile = path.join(dir, `cam-${k}.h264`), indexFile = path.join(dir, `cam-${k}.idx`);
        parts = [`${videoFile}.part`, `${indexFile}.part`];
        await Promise.all(parts.map((p) => fs.promises.rm(p, { force: true })));
        let out = null, idx = null, written = 0;
        try {
            out = await fs.promises.open(parts[0], 'wx', 0o600);
            idx = await fs.promises.open(parts[1], 'wx', 0o600);
            const params = [...v.avc.sps, ...v.avc.pps];
            let pend = [], pendBytes = 0, rows = INDEX_HEAD, idxBytes = INDEX_HEAD.length;
            // (Past its count the copy stops and is refused; its .part files are removed below.)
            const room = (more) => { if (written + idxBytes + more > cap) throw new PhoneError('notVideo', `the copy ran past its count of ${cap} bytes`); };
            room(0);
            const flush = async () => {
                if (pendBytes) { await out.write(Buffer.concat(pend, pendBytes)); pend = []; pendBytes = 0; }
                if (rows) { await idx.write(rows); rows = ''; }
            };
            const buf = Buffer.allocUnsafe(Math.max(1, maxOf(s.size)));
            for (let i = 0; i < s.n; i += 1) {
                if (signal && signal.aborted) throw new PhoneError('failed', 'stopped');
                const ts = v.us[i], at = place.at - base + (ts - v.first) / 1000;
                if (!s.size[i]) {
                    const row = indexRow({ n: i, offset: -1, size: 0, key: false, ts, inHand: at, capture: null, wall: at, w: v.w, h: v.h, dropped: 2 });
                    room(row.length); rows += row; idxBytes += row.length;
                    continue;
                }
                const { bytesRead } = await fh.read(buf, 0, s.size[i], s.offset[i]);
                if (bytesRead !== s.size[i]) throw new PhoneError('cut', `sample ${i} read short`);
                const chunk = annexB(buf.subarray(0, s.size[i]), v.avc.lenSize, !!s.key[i], params);
                const row = indexRow({ n: i, offset: written, size: chunk.length, key: !!s.key[i], ts, inHand: at, capture: null, wall: at, w: v.w, h: v.h, dropped: 0 });
                room(chunk.length + row.length);
                rows += row; idxBytes += row.length;
                pend.push(chunk); pendBytes += chunk.length; written += chunk.length;
                tick('copy', s.size[i]);
                if (pendBytes >= COPY_BLOCK) await flush();
            }
            await flush();
            await out.sync(); await idx.sync();
        } finally { await Promise.all([out, idx].map((h) => (h ? h.close().catch(() => {}) : null))); }
        await unchanged(fh, st, 'while it was copied');
        // Named in session.json only once both files are whole (read again: the latest doc).
        const now = await readDoc(dir);
        if (!now || (now.cameras || []).some((c) => c.clock === 'own' || c.k === k)) return refuse('has');
        const fps = v.fps;
        const camera = {
            k, label: 'Phone video', asked: null, got: { width: v.w, height: v.h, frameRate: Math.round(fps) }, codec: v.codec, hardware: null, state: 'on', why: null,
            video: `cam-${k}.h264`, index: `cam-${k}.idx`, frames: s.n, kept: s.n, dropped: 0, leftOut: { gaveWay: 0, still: 0 }, lost: 0, bytes: written,
            fit: { offsetMs: null, frames: 0 }, still: [],
            clock: 'own',
            phone: {
                file: name, bytes: info.size, sha256, width: v.w, height: v.h, fps, vfr: v.vfr, durationMs: Math.round(v.durationMs), keys: v.keys, fourcc: v.fourcc,
                brands: info.brands, created: info.created != null ? new Date(info.created).toISOString() : null,
                placedAt: Math.round(place.at * 1000) / 1000, placedBy: place.by, added: new Date().toISOString(),
                note: 'keeps its own clock: its index times are the file\'s (ts_us), placed at placedAt (ms since 1970, a guess from the file\'s name or date, seconds off); the offline sync fits its offset and rate',
            },
        };
        // The files take their names, then session.json names them; a failure in between takes both back out (a retry starts clean).
        try {
            await fs.promises.rename(parts[0], videoFile);
            await fs.promises.rename(parts[1], indexFile);
            await writeSessionJson(dir, { ...now, cameras: [...now.cameras, camera] });
            parts = [];
        } catch (e) {
            parts = [videoFile, indexFile, `${videoFile}.part`, `${indexFile}.part`]; // (free before: freeCamera found no file of k's)
            throw e;
        }
        log(`phone video added to ${id} as camera ${k}: ${v.w}x${v.h} ${fps} fps, ${s.n} frames, ${Math.round(v.durationMs)} ms, placed by ${place.by}`);
        onProgress({ phase: 'done', done: 1 });
        return { ok: true, k, camera, line: addedLine(camera) };
    } catch (e) {
        if (e instanceof PhoneError) { log(`phone video refused: ${e.code} (${esc(e.detail)})`); return refuse(e.code, e.detail); }
        log(`phone video failed: ${e && e.code === 'ENOSPC' ? 'disk full' : esc(e && e.message)}`);
        return refuse(e && e.code === 'ENOSPC' ? 'full' : 'failed');
    } finally {
        await Promise.all(parts.map((p) => fs.promises.rm(p, { force: true }).catch(() => {})));
        if (fh) await fh.close().catch(() => {});
        busy.delete(id);
    }
}
const maxOf = (a) => { let m = 0; for (let i = 0; i < a.length; i += 1) if (a[i] > m) m = a[i]; return m; };

/** "Phone added: 1920×1080, 60 fps, 15:12". */
const addedLine = (c) => `Phone added: ${c.phone.width}×${c.phone.height}, ${fpsLabel(c.phone.fps)} fps, ${fmtLen(c.phone.durationMs)}`;

function refuse(code, detail = '') {
    let x = {};
    try { x = detail && detail[0] === '{' ? JSON.parse(detail) : {}; } catch { x = {}; }
    return { ok: false, code, why: (WHY[code] || WHY.failed)(x) };
}

async function readDoc(dir) {
    try { return JSON.parse(await fs.promises.readFile(path.join(dir, 'session.json'), 'utf8')); } catch { return null; }
}

/** Undo: the phone camera's files and its entry gone; the session as it was before. */
async function removePhoneVideo({ root, id, k, log = () => {} }) {
    let dir;
    try { dir = sessionDir(root, id); } catch { return refuse('session'); }
    // (CAP-7p2: Undo takes the add's busy mark, claimed before its first wait: a second press while the first runs is turned away.)
    if (busy.has(id)) return refuse('busy');
    busy.add(id);
    try {
        const doc = await readDoc(dir);
        const cam = doc && (doc.cameras || []).find((c) => c.k === k && c.clock === 'own');
        if (!cam) return refuse('session');
        await writeSessionJson(dir, { ...doc, cameras: doc.cameras.filter((c) => c !== cam) });
        await Promise.all(['h264', 'idx'].map((x) => fs.promises.rm(path.join(dir, `cam-${k}.${x}`), { force: true })));
        log(`phone video removed from ${id} (camera ${k})`);
        return { ok: true };
    } finally { busy.delete(id); }
}

/**
 * At startup (CAP-7p2): the .part files an add left when the app closed mid-copy (cam-<k>.h264.part, cam-<k>.idx.part), removed. Only
 * regular files of exactly that name, only in folders straight under root whose names pass sessionDir's id check (never a link to one),
 * and never in a session an add is working on. Returns how many.
 */
async function sweepParts(root, log = () => {}) {
    let ids;
    try { ids = (await fs.promises.readdir(root)).filter((x) => SESSION_ID.test(x)); } catch { return 0; }
    let n = 0;
    for (const id of ids) {
        if (busy.has(id)) continue;
        let dir;
        try { dir = sessionDir(root, id); } catch { continue; }
        const ds = await fs.promises.lstat(dir).catch(() => null);
        if (!ds || !ds.isDirectory()) continue;
        const names = await fs.promises.readdir(dir).catch(() => []);
        for (const name of names) {
            const m = PART_RE.exec(name);
            if (!m || Number(m[1]) >= MAX_CAMERAS) continue;
            const f = path.join(dir, name), fst = await fs.promises.lstat(f).catch(() => null);
            if (!fst || !fst.isFile()) continue;
            await fs.promises.rm(f, { force: true }).then(() => { n += 1; }, () => {});
        }
    }
    if (n) log(`removed ${n} unfinished phone video file${n === 1 ? '' : 's'}`);
    return n;
}
const SESSION_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const PART_RE = /^cam-(\d{1,2})\.(?:h264|idx)\.part$/;

/** The newest finished session (by its id, which is its start), for the card's row: { id, startMs, ms, cameras, phone } or null. */
async function lastSession(root, runningId = null) {
    let ids;
    try { ids = (await fs.promises.readdir(root)).filter((x) => /^\d{8}-\d{6}-[0-9a-f]{6}$/.test(x) && x !== runningId).sort().reverse(); } catch { return null; }
    for (const id of ids.slice(0, 10)) {
        const doc = await readDoc(path.join(root, id));
        const span = spanOf(doc);
        if (!span) continue;
        const phone = (doc.cameras || []).find((c) => c.clock === 'own' && c.phone);
        return {
            id, startMs: span.start, ms: span.stop - span.start, cameras: (doc.cameras || []).filter((c) => c.kept > 0).length, // (CAP-7p2: the phone counts)
            phone: phone ? { k: phone.k, line: addedLine(phone) } : null,
        };
    }
    return null;
}

module.exports = { PhoneError, WHY, LIMIT, SHORT_SHARE, APART_SLACK_MS, readMp4, parseAvcC, annexB, nameStart, placeFile, checkFits, addPhoneVideo, removePhoneVideo, lastSession, addedLine, fmtLen, dateOf, outBound, sweepParts };
