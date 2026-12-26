'use strict';

/**
 * electron-builder's `beforePack` hook: the app ships minified, with no comments and no source maps (close-source CS-2, 12-13).
 *
 * Every file under `src/` is written to `.pack/src/`, and `build.files` packs that folder as `src/` in place of the source. Each `.js` goes
 * through esbuild's `transform` on its own, never a bundle: `require` paths, `__dirname`, the HTML's `<script>` tags and the preloads all
 * stay exactly where they were, and top-level names are left alone (esbuild renames only inside a file's own scopes when no format is
 * set), so a renderer's classic scripts still share their globals. Everything that isn't `.js` is copied as it is (`src/native/sound.cs`
 * without its comments); a `.map` is never copied.
 *
 * `src/` itself is never touched, so a build can't leave a minified working tree behind. `tools/` and `test/` aren't in `build.files` and
 * never reach the package.
 *
 *   node tools/pack-minify.js     the same, by hand (a dry run of the hook)
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, '.pack', 'src');

function walk(dir, rel = '') {
    const out = [];
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const child = path.join(rel, entry.name);
        if (entry.isDirectory()) out.push(...walk(dir, child));
        else if (entry.isFile()) out.push(child);
    }
    return out;
}

function minifySource(code, file) {
    // eslint-disable-next-line global-require
    const esbuild = require('esbuild');
    return esbuild.transformSync(code, {
        loader: 'js',
        minify: true,
        legalComments: 'none',
        sourcemap: false,
        sourcefile: file,
    }).code;
}

/** C# without its comments and blank lines. (A `//` inside a string isn't told apart: sound.cs has none.) */
const stripCSharp = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '').replace(/^\s*\n/gm, '');

function minifyTree({ src = SRC, out = OUT } = {}) {
    fs.rmSync(out, { recursive: true, force: true });
    let minified = 0;
    let copied = 0;
    let before = 0;
    let after = 0;
    for (const rel of walk(src)) {
        if (rel.endsWith('.map')) continue;
        const from = path.join(src, rel);
        const to = path.join(out, rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        if (rel.endsWith('.js')) {
            const code = fs.readFileSync(from, 'utf8');
            const small = minifySource(code, rel);
            fs.writeFileSync(to, small);
            minified += 1;
            before += Buffer.byteLength(code);
            after += Buffer.byteLength(small);
        } else {
            if (rel.endsWith('.cs')) fs.writeFileSync(to, stripCSharp(fs.readFileSync(from, 'utf8')));
            else fs.copyFileSync(from, to);
            copied += 1;
        }
    }
    return { minified, copied, before, after, out };
}

async function beforePack() {
    const r = minifyTree();
    console.log(`  • pack-minify  ${r.minified} .js minified (${Math.round(r.before / 1024)} KB → ${Math.round(r.after / 1024)} KB), ${r.copied} other files copied`);
}

module.exports = beforePack;
module.exports.default = beforePack;
module.exports.minifyTree = minifyTree;
module.exports.minifySource = minifySource;

if (require.main === module) beforePack().catch((e) => { console.error(e); process.exit(1); });
