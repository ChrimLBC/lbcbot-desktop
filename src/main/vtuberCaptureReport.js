'use strict';

const fs = require('fs');
const path = require('path');
const { parseIndex, LOST_CODES, DROP, SESSION_KIND, MAX_CAMERAS } = require('./vtuberCapture');

/**
 * The quick report after each session (HANDOFF-vtuber-capture CAP-R): no calibration and no full read, so he knows what to fix before
 * the next session. Up to `perCam` keyframes a camera, spread over the session, each decoded alone in a hidden window
 * (renderer/vtuberCaptureReport.js) and read by Pose lite and Hands on the CPU, one every `gapMs`: about 20 s for three cameras, and never
 * much of a PC that may still be streaming (no GPU: that's OBS's). Per camera: how often the trackers see the elbows, the wrists and the
 * hands; the light (its mean, and how much is near black or blown out); the blur (the Laplacian's variance at 320 px); the frames
 * dropped. It goes to `report.json` in the session folder (0600) and, as plain lines, to the card.
 *
 * <p>A keyframe, not every frame: a keyframe decodes alone, so the report never reads the whole video (CAP-3's full read takes minutes).
 * 40 a camera put each share within about ±8 points (a binomial's 95% at 40 samples is ±15 at worst, ±8 at 90%).
 */
const REPORT = Object.freeze({
    perCam: 40, gapMs: 150, timeoutMs: 240000, vis: 0.5,
    /** The plain lines' limits: seen under `seenLow` of the time; light under `lightLow` or over `lightHigh` (mean luma); more than
     *  `brightShare` of the picture blown out; sharpness under `blurLow`; lost frames over `dropShare`. */
    seenLow: 0.6, handsLow: 0.4, lightLow: 70, lightHigh: 190, brightShare: 0.08, blurLow: 20, dropShare: 0.005,
});
const REPORT_FILE = 'report.json', REPORT_KIND = 'lbcbot-capture-report';

/** Up to `n` kept keyframes of one camera's index rows, spread evenly over them. */
function pickKeyframes(rows, n = REPORT.perCam) {
    const keys = rows.filter((r) => r.dropped === DROP.kept && r.key && r.offset >= 0 && r.size > 0);
    if (keys.length <= n) return keys;
    const out = [];
    for (let i = 0; i < n; i += 1) out.push(keys[Math.floor(((i + 0.5) * keys.length) / n)]);
    return out;
}

const median = (xs) => {
    const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const mean = (xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const pct = (x) => `${Math.round(x * 100)}%`;

/** A sample from the report's window checked: { k, n, elbowL, elbowR, wristL, wristR, hands, luma, dark, bright, sharp } or null. */
function cleanSample(m, cameraKs) {
    if (!m || typeof m !== 'object' || !cameraKs.has(m.k) || !Number.isInteger(m.n) || m.n < 0) return null;
    const b = ['elbowL', 'elbowR', 'wristL', 'wristR'];
    if (!b.every((x) => typeof m[x] === 'boolean') || !Number.isInteger(m.hands) || m.hands < 0 || m.hands > 2) return null;
    const f = ['luma', 'dark', 'bright', 'sharp'];
    if (!f.every((x) => typeof m[x] === 'number' && Number.isFinite(m[x]) && m[x] >= 0)) return null;
    return { k: m.k, n: m.n, elbowL: m.elbowL, elbowR: m.elbowR, wristL: m.wristL, wristR: m.wristR, hands: m.hands, luma: m.luma, dark: m.dark, bright: m.bright, sharp: m.sharp };
}

/** A camera's name in the report's words: "Camera 2" (counted from 1, as the card shows them). */
const camName = (k) => `Camera ${k + 1}`;

/**
 * The report from the session's cameras (session.json's: k, label, frames, kept, dropped, leftOut) and the samples read: per camera the
 * shares seen (elbows and wrists: both sides averaged; hands: of two), the light's medians, the sharpness' median, the drops; and the
 * plain lines, the problems first.
 */
function summarise(cameras, samples, { session = null } = {}) {
    const out = [];
    const lines = [];
    for (const c of cameras) {
        const mine = samples.filter((x) => x.k === c.k);
        const both = (l, r) => (mine.length ? mean(mine.map((x) => ((x[l] ? 1 : 0) + (x[r] ? 1 : 0)) / 2)) : null);
        const frames = Number.isInteger(c.frames) ? c.frames : 0;
        const lost = Number.isInteger(c.dropped) ? c.dropped : 0;
        const kept = Number.isInteger(c.kept) ? c.kept : frames;
        const cam = {
            k: c.k, label: typeof c.label === 'string' ? c.label : '', samples: mine.length,
            seen: { elbows: r2(both('elbowL', 'elbowR')), wrists: r2(both('wristL', 'wristR')), hands: r2(mine.length ? mean(mine.map((x) => x.hands / 2)) : null) },
            light: { luma: r2(median(mine.map((x) => x.luma))), dark: r2(median(mine.map((x) => x.dark))), bright: r2(median(mine.map((x) => x.bright))) },
            sharp: r2(median(mine.map((x) => x.sharp))),
            // (Of the frames meant to be kept: the ones the give-way or the still gate left out on purpose don't water it down.)
            frames, dropped: lost, dropShare: kept + lost ? Math.round((lost / (kept + lost)) * 10000) / 10000 : 0,
            leftOut: c.leftOut && typeof c.leftOut === 'object' ? { gaveWay: c.leftOut.gaveWay | 0, still: c.leftOut.still | 0 } : { gaveWay: 0, still: 0 },
        };
        out.push(cam);
        const name = camName(c.k);
        const bad = [];
        if (!mine.length) {
            bad.push(frames ? "couldn't be read" : 'recorded nothing');
        } else {
            const parts = [];
            if (cam.seen.elbows < REPORT.seenLow) parts.push(`elbows ${pct(cam.seen.elbows)}`);
            if (cam.seen.wrists < REPORT.seenLow) parts.push(`wrists ${pct(cam.seen.wrists)}`);
            if (cam.seen.hands < REPORT.handsLow) parts.push(`hands ${pct(cam.seen.hands)}`);
            if (parts.length) bad.push(`sees your ${parts.join(', ')} of the time: move it back or higher so your arms stay in the picture`);
            if (cam.light.luma < REPORT.lightLow) bad.push('is dark: put more light on you');
            else if (cam.light.luma > REPORT.lightHigh) bad.push('is very bright: less light, or turn its exposure down');
            if (cam.light.bright > REPORT.brightShare) bad.push('has a blown-out patch (a window or a lamp in view)');
            if (cam.sharp < REPORT.blurLow) bad.push('looks soft: check its focus, or add light so it blurs less');
        }
        if (cam.dropShare > REPORT.dropShare) bad.push(`dropped ${lost} frames (${(cam.dropShare * 100).toFixed(1)}%)`);
        if (bad.length) lines.push({ k: c.k, ok: false, text: `${name} ${bad.join('; ')}.` });
        else lines.push({ k: c.k, ok: true, text: `${name} is good: elbows ${pct(cam.seen.elbows)}, wrists ${pct(cam.seen.wrists)}, hands ${pct(cam.seen.hands)}.` });
    }
    // (The times it eased off: each step up, not the gentle start or the steps back.)
    let gave = 0, was = 0;
    for (const x of (session && session.giveWay && Array.isArray(session.giveWay.steps) ? session.giveWay.steps : [])) {
        if (!x || !Number.isInteger(x.level)) continue;
        if (x.level > was && x.start !== true) gave += 1;
        was = x.level;
    }
    if (gave) lines.push({ k: null, ok: true, text: `Recording eased off ${gave} time${gave === 1 ? '' : 's'} to keep the stream smooth.` });
    lines.sort((a, b) => Number(a.ok) - Number(b.ok));
    return { cameras: out, lines };
}

/** report.json, written beside and renamed over (0600). */
async function writeReport(file, doc, { fsp = fs.promises } = {}) {
    const tmp = `${file}.tmp`;
    await fsp.rm(tmp, { force: true });
    await fsp.writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fsp.rename(tmp, file);
}

/** What the report reads of a session folder: session.json and each camera's picked keyframes, or { why }. */
async function planReport(dir, { perCam = REPORT.perCam, fsp = fs.promises } = {}) {
    let session;
    try { session = JSON.parse(await fsp.readFile(path.join(dir, 'session.json'), 'utf8')); } catch { return { why: 'no session.json' }; }
    if (!session || session.kind !== SESSION_KIND || !Array.isArray(session.cameras)) return { why: 'not a session' };
    const cameras = [], plan = [];
    for (const c of session.cameras) {
        if (!c || !Number.isInteger(c.k) || c.k < 0 || c.k >= MAX_CAMERAS || typeof c.codec !== 'string' || !/^avc1\.[0-9a-f]{6}$/i.test(c.codec)) continue;
        let rows;
        try { rows = parseIndex(await fsp.readFile(path.join(dir, `cam-${c.k}.idx`), 'utf8')); } catch { continue; }
        // (Counts from the index itself: the same for a session that crashed.)
        const lost = rows.filter((r) => LOST_CODES.includes(r.dropped)).length;
        cameras.push({ k: c.k, label: c.label, codec: c.codec, frames: rows.length, kept: rows.filter((r) => r.dropped === DROP.kept).length, dropped: lost, leftOut: c.leftOut || null });
        for (const r of pickKeyframes(rows, perCam)) plan.push({ k: c.k, n: r.n, offset: r.offset, size: r.size, codec: c.codec });
    }
    // (Cameras taken in turn, one frame each: a report cut short by its time still has every camera.)
    plan.sort((a, b) => (a.n - b.n) || (a.k - b.k));
    return { dir, session, cameras, plan };
}

/**
 * The report's runs, one at a time. `deps`: BrowserWindow, MessageChannelMain, html, preload, log; onDone(id, report) with the report
 * (lines and per camera) or null.
 */
class CaptureReport {
    constructor(deps) {
        this.deps = { log: () => {}, ...deps };
        this.chain = Promise.resolve();
    }

    /** Report on `dir` (a session folder main made, or a check's scene); `out`: where report.json goes (the folder's own by default). */
    run({ id, dir, out = null }) {
        const next = this.chain.then(() => this.once(id, dir, out || path.join(dir, REPORT_FILE)));
        this.chain = next.catch(() => {});
        return next;
    }

    async once(id, dir, outFile) {
        const t0 = Date.now();
        const p = await planReport(dir);
        if (p.why) { this.deps.log(`Capture report ${id}: ${p.why}`); return this.done(id, null); }
        const samples = [];
        let why = null;
        if (p.plan.length) {
            try {
                why = await this.read(p, samples);
            } catch (e) {
                why = e.message;
            }
        }
        const sum = summarise(p.cameras, samples, { session: p.session });
        const doc = {
            kind: REPORT_KIND, v: 1, id, made: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 100) / 10, ...(why ? { why } : {}),
            how: `Pose lite + Hands (MediaPipe, CPU, image mode) on up to ${REPORT.perCam} keyframes a camera; seen: visibility >= ${REPORT.vis} and inside the picture; light and sharpness at 320 px`,
            ...sum, samples,
        };
        try { await writeReport(outFile, doc); } catch (e) { this.deps.log(`Capture report ${id}: not written: ${e.code || e.message}`); }
        return this.done(id, { lines: sum.lines, cameras: sum.cameras, seconds: doc.seconds, ...(why ? { why } : {}) });
    }

    done(id, report) {
        if (this.deps.onDone) { try { this.deps.onDone(id, report); } catch (e) { this.deps.log(`Capture report: ${e.message}`); } }
        return report;
    }

    /** The hidden window reads `p.plan`, one keyframe at a time, into `samples`. Answers why it stopped early, or null. */
    read(p, samples) {
        const { BrowserWindow, MessageChannelMain } = this.deps;
        const ks = new Set(p.cameras.map((c) => c.k));
        return new Promise((resolve) => {
            let i = 0, over = false;
            // (One open file a camera's video, for the run.)
            const files = new Map();
            const fileOf = async (k) => {
                if (!files.has(k)) files.set(k, await fs.promises.open(path.join(p.dir, `cam-${k}.h264`), 'r'));
                return files.get(k);
            };
            const win = new BrowserWindow({
                show: false, width: 320, height: 240, title: 'LBCBot capture report', skipTaskbar: true, paintWhenInitiallyHidden: false,
                webPreferences: { preload: this.deps.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
            });
            const finish = async (why) => {
                if (over) return;
                over = true;
                clearTimeout(timer);
                for (const fh of files.values()) await fh.close().catch(() => {});
                try { port1.close(); } catch { /* closed */ }
                if (!win.isDestroyed()) win.destroy();
                resolve(why);
            };
            const timer = setTimeout(() => finish(`out of time after ${samples.length} frames`), REPORT.timeoutMs);
            win.webContents.on('will-navigate', (e) => e.preventDefault());
            win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            win.webContents.on('render-process-gone', () => finish('the report window went away'));
            const { port1, port2 } = new MessageChannelMain();
            const next = async () => {
                if (over) return;
                if (i >= p.plan.length) { finish(null); return; }
                const f = p.plan[i];
                i += 1;
                const buf = Buffer.alloc(f.size);
                try {
                    const fh = await fileOf(f.k);
                    const { bytesRead } = await fh.read(buf, 0, f.size, f.offset);
                    if (bytesRead !== f.size) throw new Error('short read');
                } catch (e) {
                    this.deps.log(`Capture report: frame ${f.k}/${f.n} unreadable: ${e.code || e.message}`);
                    next();
                    return;
                }
                if (over) return;
                port1.postMessage({ type: 'frame', k: f.k, n: f.n, codec: f.codec, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
            };
            port1.on('message', (e) => {
                const m = e.data;
                if (over || !m || typeof m !== 'object') return;
                if (m.type === 'next') next();
                else if (m.type === 'sample') { const x = cleanSample(m, ks); if (x) samples.push(x); }
                else if (m.type === 'failed') finish(typeof m.why === 'string' ? m.why.slice(0, 200) : 'failed');
            });
            port1.start();
            win.loadFile(this.deps.html).then(() => {
                if (over || win.isDestroyed()) return;
                win.webContents.postMessage('vtuber-capture-port', null, [port2]);
                port1.postMessage({ type: 'start', gapMs: REPORT.gapMs, vis: REPORT.vis });
            }).catch((e) => finish(`the report window didn't load: ${e.message}`));
        });
    }
}

module.exports = { REPORT, REPORT_FILE, REPORT_KIND, pickKeyframes, summarise, cleanSample, planReport, writeReport, CaptureReport, median };
