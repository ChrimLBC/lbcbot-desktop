#!/usr/bin/env node
'use strict';

/**
 * Checks a packed app before it ships (close-source CS-2): what's in app.asar, and the Electron fuses on the binary.
 *
 *   node tools/pack-verify.js dist/win-unpacked          (Windows: LBCBot.exe beside resources/app.asar)
 *   node tools/pack-verify.js dist/mac-arm64/LBCBot.app  (a Mac build; dist/mac-universal/LBCBot.app for the universal one)
 *   node tools/pack-verify.js dist/linux-unpacked        (Linux: the Electron binary beside resources/app.asar)
 *
 * - every `src/**\/*.js` in the archive is exactly esbuild's minified output of the same file in `src/` (no comments), and the archive
 *   holds the same `.js` files as `src/`, no more and no fewer;
 * - nothing from `tools/`, `test/` or `.pack/`, and no `.map` anywhere (node_modules included);
 * - no loose `app/` folder beside app.asar;
 * - the fuses: RunAsNode, NODE_OPTIONS and the inspect flags off; embedded asar integrity and only-load-from-asar on, in EVERY copy of
 *   the fuse wire in the binary (a universal Mac binary holds one per architecture);
 * - a Mac app: Info.plist's ElectronAsarIntegrity is the hash of app.asar's header as packed, which is what the app checks as it starts.
 *
 * Exits 1 on any failure, after listing every one.
 */
const fs = require('fs');
const path = require('path');
const asar = require('@electron/asar');
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');

// @electron/fuses' FuseState, which its index doesn't export as a value: a fuse is the byte '0' (off) or '1' (on).
const FuseState = { DISABLE: 48, ENABLE: 49 };
const { minifySource } = require('./pack-minify');

const ROOT = path.join(__dirname, '..');

const FUSES = [
    [FuseV1Options.RunAsNode, FuseState.DISABLE, 'RunAsNode off'],
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.DISABLE, 'NODE_OPTIONS off'],
    [FuseV1Options.EnableNodeCliInspectArguments, FuseState.DISABLE, 'inspect flags off'],
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseState.ENABLE, 'asar integrity on'],
    [FuseV1Options.OnlyLoadAppFromAsar, FuseState.ENABLE, 'only load from asar on'],
];

/** The fuse wire's marker in Electron's binary (@electron/fuses' SENTINEL); the wire follows it as a version byte, a length byte, the fuses. */
const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');

/** Every fuse wire in a binary: a universal Mac binary has one per architecture, and @electron/fuses' reader looks at the first only. */
function allFuseWires(file) {
    const buf = fs.readFileSync(file);
    const wires = [];
    for (let i = buf.indexOf(SENTINEL); i !== -1; i = buf.indexOf(SENTINEL, i + 1)) {
        const at = i + SENTINEL.length;
        wires.push(buf.subarray(at + 2, at + 2 + buf[at + 1]));
    }
    return wires;
}

/** The biggest ELF file in a Linux build's folder: Electron's binary, whatever executableName calls it. */
function linuxBinary(abs) {
    let best = null;
    for (const f of fs.readdirSync(abs)) {
        const file = path.join(abs, f);
        const st = fs.statSync(file);
        if (!st.isFile() || (best && st.size <= best.size)) continue;
        const fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(4);
        fs.readSync(fd, head, 0, 4, 0);
        fs.closeSync(fd);
        if (head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) best = { file, size: st.size };
    }
    return best ? best.file : null;
}

function locate(target) {
    const abs = path.resolve(target);
    if (abs.endsWith('.app')) {
        const framework = path.join(abs, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
        return { resources: path.join(abs, 'Contents', 'Resources'), binary: abs, wires: framework, app: abs };
    }
    const exe = fs.readdirSync(abs).find((f) => /\.exe$/i.test(f) && !/^Uninstall/i.test(f));
    if (exe) return { resources: path.join(abs, 'resources'), binary: path.join(abs, exe), wires: path.join(abs, exe) };
    const elf = linuxBinary(abs);
    return { resources: path.join(abs, 'resources'), binary: elf, wires: elf };
}

/** A Mac app's ElectronAsarIntegrity against app.asar's header: sha256 of the header string, as Electron checks it at start. */
function macAsarIntegrity(app, archive) {
    // eslint-disable-next-line global-require
    const { execFileSync } = require('child_process');
    const plist = path.join(app, 'Contents', 'Info.plist');
    const json = JSON.parse(execFileSync('plutil', ['-extract', 'ElectronAsarIntegrity', 'json', '-o', '-', plist]).toString('utf8'));
    const entry = json['Resources/app.asar'];
    const header = asar.getRawHeader(archive).headerString;
    // eslint-disable-next-line global-require
    const hash = require('crypto').createHash('sha256').update(header).digest('hex');
    return { want: entry && entry.hash, algorithm: entry && entry.algorithm, got: hash };
}

function walkJs(dir, rel = '') {
    const out = [];
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const child = path.posix.join(rel, entry.name);
        if (entry.isDirectory()) out.push(...walkJs(dir, child));
        else if (entry.isFile() && entry.name.endsWith('.js')) out.push(child);
    }
    return out;
}

/** A line that is only a comment, or a source-map pointer: neither should survive the minifier. */
const COMMENT_LINE = /^\s*(\/\/|\/\*)/m;

async function verify(target) {
    let wiresChecked = 0;
    let asarIntegrity = false;
    const failures = [];
    const fail = (m) => failures.push(m);
    const { resources, binary, wires: wireFile, app } = locate(target);
    const archive = path.join(resources, 'app.asar');
    if (!fs.existsSync(archive)) return [`no app.asar at ${archive}`];
    if (fs.existsSync(path.join(resources, 'app'))) fail('a loose app/ folder sits beside app.asar');

    const entries = asar.listPackage(archive, { isPack: false }).map((p) => p.replace(/\\/g, '/').replace(/^\//, ''));
    for (const p of entries) {
        if (/^(tools|test|\.pack)(\/|$)/.test(p)) fail(`packed: ${p}`);
        if (p.endsWith('.map')) fail(`source map packed: ${p}`);
    }

    const sourceJs = walkJs(path.join(ROOT, 'src')).sort();
    const packedJs = entries.filter((p) => p.startsWith('src/') && p.endsWith('.js')).map((p) => p.slice(4)).sort();
    const missing = sourceJs.filter((p) => !packedJs.includes(p));
    const extra = packedJs.filter((p) => !sourceJs.includes(p));
    if (missing.length) fail(`not packed: ${missing.join(', ')}`);
    if (extra.length) fail(`packed but not in src/: ${extra.join(', ')}`);

    let checked = 0;
    for (const rel of sourceJs.filter((p) => packedJs.includes(p))) {
        // The archive's own separator: on Windows `src/main/x.js` isn't found, `src\\main\\x.js` is.
        const packed = asar.extractFile(archive, path.join('src', ...rel.split('/'))).toString('utf8');
        const expected = minifySource(fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8'), rel);
        if (packed !== expected) fail(`src/${rel} is not the minified source`);
        else if (COMMENT_LINE.test(packed) || packed.includes('sourceMappingURL')) fail(`src/${rel} still has a comment`);
        else checked += 1;
    }

    if (!binary) fail('no app executable found');
    else {
        const wire = await getCurrentFuseWire(binary);
        for (const [fuse, want, label] of FUSES) {
            if (wire[fuse] !== want) fail(`fuse ${label}: got ${String.fromCharCode(wire[fuse] || 63)}`);
        }
        const every = fs.existsSync(wireFile) ? allFuseWires(wireFile) : [];
        if (!every.length) fail(`no fuse wire found in ${wireFile}`);
        every.forEach((w, n) => {
            for (const [fuse, want, label] of FUSES) {
                if (w[fuse] !== want) fail(`fuse ${label} in wire ${n + 1} of ${every.length}: got ${String.fromCharCode(w[fuse] || 63)}`);
            }
        });
        wiresChecked = every.length;
    }
    if (app && process.platform === 'darwin') {
        const integrity = macAsarIntegrity(app, archive);
        if (integrity.algorithm !== 'SHA256' || integrity.want !== integrity.got) {
            fail(`Info.plist's asar integrity (${integrity.algorithm} ${integrity.want}) is not app.asar's header (${integrity.got})`);
        } else asarIntegrity = true;
    }
    return { failures, checked, entries: entries.length, wiresChecked, asarIntegrity };
}

if (require.main === module) {
    const target = process.argv[2];
    if (!target) {
        console.error('usage: node tools/pack-verify.js <dist/win-unpacked | dist/linux-unpacked | dist/mac-*/LBCBot.app>');
        process.exit(2);
    }
    verify(target).then((r) => {
        if (Array.isArray(r)) r = { failures: r, checked: 0, entries: 0 };
        for (const f of r.failures) console.log(`FAIL ${f}`);
        console.log(`${r.failures.length ? 'FAILED' : 'ok'}: ${r.checked} minified .js matched, ${r.entries} archive entries, ${FUSES.length} fuses checked`
            + ` in ${r.wiresChecked} fuse wire(s)${r.asarIntegrity ? ', asar integrity matches Info.plist' : ''}`);
        process.exit(r.failures.length ? 1 : 0);
    }, (e) => { console.error(e); process.exit(1); });
}

module.exports = { verify };
