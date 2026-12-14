'use strict';

/**
 * Made MP4s for CAP-7p's checks (never the app's): a file the way a phone's camera app writes one (ftyp mp42, the samples in an mdat
 * with a sound track's chunks between the video's, the moov at the end, a movie date written when the file closed, 90 kHz video time),
 * from H.264 samples and their times. The options make the files the units need: a variable rate, B-frames (ctts), the moov first, co64,
 * an HEVC entry, a turned picture. Plus the Annex-B splitter the scene uses to take a recorded camera's samples.
 */

const be32 = (x) => { const b = Buffer.alloc(4); b.writeUInt32BE(x >>> 0); return b; };
const be16 = (x) => { const b = Buffer.alloc(2); b.writeUInt16BE(x); return b; };
const be64 = (x) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(x)); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts.flat()); return Buffer.concat([be32(8 + body.length), Buffer.from(type, 'latin1'), body]); };
const fullBox = (type, v, flags, ...parts) => box(type, Buffer.from([v, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);

/** Annex B's NAL units (start codes of 3 or 4 bytes). */
function splitAnnexB(buf) {
    const starts = [];
    for (let i = 0; i + 2 < buf.length; i += 1) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) { starts.push([i, i + 3]); i += 2; }
    }
    return starts.map(([, s], n) => {
        let e = n + 1 < starts.length ? starts[n + 1][0] : buf.length;
        if (n + 1 < starts.length && e > s && buf[e - 1] === 0) e -= 1; // (a 4-byte start code's leading zero)
        return buf.subarray(s, e);
    });
}

/** NAL units as one AVCC sample (lenSize-byte lengths). */
const avccOf = (nals, lenSize = 4) => Buffer.concat(nals.flatMap((n) => { const l = Buffer.alloc(lenSize); l.writeUIntBE(n.length, 0, lenSize); return [l, n]; }));

/** avcC from an SPS and PPS list. */
function makeAvcC({ sps, pps, lenSize = 4 }) {
    const s0 = sps[0];
    return box('avcC', Buffer.from([1, s0[1], s0[2], s0[3], 0xfc | (lenSize - 1), 0xe0 | sps.length]), ...sps.map((x) => [be16(x.length), x]), Buffer.from([pps.length]), ...pps.map((x) => [be16(x.length), x]));
}

const MATRIX = { 0: [1, 0, 0, 1], 90: [0, 1, -1, 0], 180: [-1, 0, 0, -1], 270: [0, -1, 1, 0] };
function matrix(turn = 0) {
    const [a, b, c, d] = MATRIX[turn];
    const fx = (x) => be32(Math.round(x * 65536) | 0);
    return Buffer.concat([fx(a), fx(b), be32(0), fx(c), fx(d), be32(0), be32(0), be32(0), be32(0x40000000)]);
}

/** Run-length table of values: [[count, value]]. */
function runs(values) {
    const out = [];
    for (const v of values) { if (out.length && out[out.length - 1][1] === v) out[out.length - 1][0] += 1; else out.push([1, v]); }
    return out;
}

/**
 * A made MP4. video: { w, h, timescale = 90000, samples: [{ data (AVCC), dur (ticks), cto = 0, key }], avcC (a box) | entryType ('hvc1'
 * with config box `hvcC`), turn }; audio: { timescale, samples: [{ data, dur }] } or null; created: the movie date (s since 1904) or 0;
 * moovFirst, co64, perChunk (video samples a chunk).
 */
function makeMp4({ video, audio = null, created = 0, moovFirst = false, co64 = false, perChunk = 5, brand = 'mp42' }) {
    const ftyp = box('ftyp', Buffer.from(brand, 'latin1'), be32(0), Buffer.from('isommp42', 'latin1'));
    // Chunks: video then sound, interleaved.
    const vs = video.samples, as = audio ? audio.samples : [];
    const vChunks = [], aChunks = [];
    const perA = audio ? Math.max(1, Math.ceil(as.length / Math.max(1, Math.ceil(vs.length / perChunk)))) : 0;
    for (let i = 0, a = 0; i < vs.length; i += perChunk) {
        vChunks.push(vs.slice(i, i + perChunk));
        if (audio && a < as.length) { aChunks.push(as.slice(a, a + perA)); a += perA; }
    }
    const order = [];
    vChunks.forEach((c, i) => { order.push(['v', i]); if (aChunks[i]) order.push(['a', i]); });
    const build = (mdatAt) => {
        const vOff = [], aOff = [];
        let pos = mdatAt + 8;
        for (const [t, i] of order) {
            const list = t === 'v' ? vChunks[i] : aChunks[i];
            (t === 'v' ? vOff : aOff).push(pos);
            for (const x of list) pos += x.data.length;
        }
        const stco = (offs) => (co64 ? fullBox('co64', 0, 0, be32(offs.length), offs.map(be64)) : fullBox('stco', 0, 0, be32(offs.length), offs.map(be32)));
        const stsc = (chunks) => { const r = []; chunks.forEach((c, i) => { if (!r.length || r[r.length - 1][1] !== c.length) r.push([i + 1, c.length]); }); return fullBox('stsc', 0, 0, be32(r.length), r.flatMap(([f, n]) => [be32(f), be32(n), be32(1)])); };
        const stts = (list) => { const r = runs(list.map((x) => x.dur)); return fullBox('stts', 0, 0, be32(r.length), r.flatMap(([n, d]) => [be32(n), be32(d)])); };
        const stsz = (list) => fullBox('stsz', 0, 0, be32(0), be32(list.length), list.map((x) => be32(x.data.length)));
        const vDur = vs.reduce((s, x) => s + x.dur, 0);
        const ent = video.entryType && video.entryType !== 'avc1'
            ? box(video.entryType, Buffer.alloc(6), be16(1), Buffer.alloc(16), be16(video.w), be16(video.h), be32(0x480000), be32(0x480000), be32(0), be16(1), Buffer.alloc(32), be16(24), be16(0xffff), video.config || box('hvcC', Buffer.alloc(23)))
            : box('avc1', Buffer.alloc(6), be16(1), Buffer.alloc(16), be16(video.w), be16(video.h), be32(0x480000), be32(0x480000), be32(0), be16(1), Buffer.alloc(32), be16(24), be16(0xffff), video.avcC);
        const keys = vs.map((x, i) => (x.key ? i + 1 : 0)).filter(Boolean);
        const ctts = vs.some((x) => x.cto) ? (() => { const r = runs(vs.map((x) => x.cto || 0)); return fullBox('ctts', 0, 0, be32(r.length), r.flatMap(([n, d]) => [be32(n), be32(d)])); })() : Buffer.alloc(0);
        const vStbl = box('stbl', fullBox('stsd', 0, 0, be32(1), ent), stts(vs), ctts, keys.length === vs.length ? Buffer.alloc(0) : fullBox('stss', 0, 0, be32(keys.length), keys.map(be32)), stsc(vChunks), stsz(vs), stco(vOff));
        const ts = video.timescale || 90000;
        const vTrak = box('trak',
            fullBox('tkhd', 0, 3, be32(created), be32(created), be32(1), be32(0), be32(vDur), Buffer.alloc(8), be16(0), be16(0), be16(0), be16(0), matrix(video.turn || 0), be32(video.w * 65536), be32(video.h * 65536)),
            box('mdia', fullBox('mdhd', 0, 0, be32(created), be32(created), be32(ts), be32(vDur), be16(0x55c4), be16(0)), fullBox('hdlr', 0, 0, be32(0), Buffer.from('vide', 'latin1'), Buffer.alloc(12), Buffer.from('VideoHandle\0', 'latin1')),
                box('minf', fullBox('vmhd', 0, 1, Buffer.alloc(8)), box('dinf', fullBox('dref', 0, 0, be32(1), fullBox('url ', 0, 1))), vStbl)));
        let aTrak = Buffer.alloc(0);
        if (audio) {
            const aDur = as.reduce((s, x) => s + x.dur, 0);
            const aEnt = box('mp4a', Buffer.alloc(6), be16(1), Buffer.alloc(8), be16(2), be16(16), be32(0), be32(audio.timescale * 65536));
            aTrak = box('trak',
                fullBox('tkhd', 0, 3, be32(created), be32(created), be32(2), be32(0), be32(Math.round((aDur * ts) / audio.timescale)), Buffer.alloc(8), be16(0), be16(1), be16(0x100), be16(0), matrix(0), be32(0), be32(0)),
                box('mdia', fullBox('mdhd', 0, 0, be32(created), be32(created), be32(audio.timescale), be32(aDur), be16(0x55c4), be16(0)), fullBox('hdlr', 0, 0, be32(0), Buffer.from('soun', 'latin1'), Buffer.alloc(12), Buffer.from('SoundHandle\0', 'latin1')),
                    box('minf', fullBox('smhd', 0, 0, be32(0)), box('dinf', fullBox('dref', 0, 0, be32(1), fullBox('url ', 0, 1))), box('stbl', fullBox('stsd', 0, 0, be32(1), aEnt), stts(as), stsc(aChunks), stsz(as), stco(aOff)))));
        }
        const mvhd = fullBox('mvhd', 0, 0, be32(created), be32(created), be32(ts), be32(vDur), be32(0x10000), be16(0x100), Buffer.alloc(10), matrix(0), Buffer.alloc(24), be32(audio ? 3 : 2));
        return box('moov', mvhd, vTrak, aTrak, box('udta', box('smta', Buffer.from([0, 0, 0, 0]))));
    };
    const media = Buffer.concat(order.flatMap(([t, i]) => (t === 'v' ? vChunks[i] : aChunks[i]).map((x) => x.data)));
    const mdatHead = Buffer.concat([be32(8 + media.length), Buffer.from('mdat', 'latin1')]);
    if (moovFirst) {
        const size = build(0).length;
        const moov = build(ftyp.length + size);
        return Buffer.concat([ftyp, moov, mdatHead, media]);
    }
    return Buffer.concat([ftyp, mdatHead, media, build(ftyp.length)]);
}

/** Seconds since 1904 for a time in ms since 1970. */
const mp4Date = (ms) => Math.floor(ms / 1000) + 2082844800;

module.exports = { box, fullBox, splitAnnexB, avccOf, makeAvcC, makeMp4, mp4Date, be32, be64 };
