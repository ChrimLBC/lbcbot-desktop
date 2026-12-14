#!/usr/bin/env node
'use strict';

/**
 * The update feeds on Cloudflare R2 (close-source CS-2, 12-13; Linux and the Mac since DP-1): bucket `lbcbot-downloads`, served at
 * https://download.lbcbot.com. Run by the release workflow after electron-builder; the app reads `<base>/win/latest.yml`,
 * `<base>/linux/latest-linux.yml` or `<base>/mac/latest-mac.yml` (src/main/updater.js). Each system's folder has the same layout,
 * with its own feed file (FEEDS) and its own installer: LBCBot-Setup.exe (+ .blockmap), LBCBot.AppImage (its blockmap is inside it),
 * LBCBot.dmg (+ .blockmap). Windows's is shown:
 *
 *   win/<version>/LBCBot-Setup.exe            the installer      public, max-age=31536000, immutable (never replaced)
 *   win/<version>/LBCBot-Setup.exe.blockmap   its blockmap       the same
 *   win/LBCBot-Setup.exe                      the site's button  no-cache
 *   win/latest.yml                            the feed           no-cache, uploaded LAST, naming <version>/LBCBot-Setup.exe
 *
 *   node tools/r2-feed.js publish --prefix win [--dir dist]
 *       checks latest.yml's sha512 and size against the built installer, refuses a version folder that exists already (Cloudflare's
 *       edge may hold the old bytes for a year) or a version older than one in the bucket, uploads the versioned files, checks the
 *       SERVED installer's sha512 and size and every file's Cache-Control, then the fixed installer, then latest.yml, read back as served.
 *   node tools/r2-feed.js prune --prefix win --version <v> [--keep 5] [--expect a,b,c]
 *       keeps the newest <keep> version folders by semver, and always the newest and <v>; anything not named x.y.z is never touched.
 *       --expect: the version folders that must be left (the dry run's check).
 *       A folder that isn't a version is checked to be still there afterwards.
 *   node tools/r2-feed.js seed --prefix test/<run>/win --names 1.2.0,notes   only under test/<run>/{win,linux,mac}: the dry run's fakes
 *   node tools/r2-feed.js delete --prefix test/<run>     only under test/: the dry run's clean-up
 *
 * Credentials come from the environment only (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, R2_ACCOUNT_ID); the endpoint is passed to the AWS
 * CLI through AWS_ENDPOINT_URL, so no account id sits in a command line, and nothing here prints any of them. dist/latest.yml is never
 * changed: the GitHub release (until CS-4) still uploads electron-builder's own, whose url is the bare file name.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BUCKET = process.env.R2_BUCKET || 'lbcbot-downloads';
const PUBLIC_BASE = process.env.R2_PUBLIC_BASE || 'https://download.lbcbot.com';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const NO_CACHE = 'no-cache';
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
/** Each system's feed file, by the prefix's last folder (electron-builder's own names). */
const FEEDS = { win: 'latest.yml', linux: 'latest-linux.yml', mac: 'latest-mac.yml' };

/** The feed file for a prefix (`win`, `test/<run>/linux`, ...). */
function feedName(prefix) {
    const name = FEEDS[String(prefix).split('/').pop()];
    if (!name) throw new Error(`${prefix} is not a win, linux or mac folder`);
    return name;
}

// ---- pure parts (test/r2Feed.test.js) ----

function compareVersions(a, b) {
    const x = VERSION.exec(a).slice(1).map(Number);
    const y = VERSION.exec(b).slice(1).map(Number);
    for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
}

/**
 * Which version folders a prune removes. Only names that are exactly x.y.z count; the rest are never touched. The newest `keep` by semver
 * stay, and so does `current` (the version just published) whatever its rank, so the folder latest.yml names can never be pruned.
 */
function pruneVersions(names, current, keep = 5) {
    if (!VERSION.test(current)) throw new Error(`not a version: ${current}`);
    if (!Number.isInteger(keep) || keep < 1) throw new Error(`keep must be a whole number of at least 1, not ${keep}`);
    const versions = names.filter((n) => VERSION.test(n)).sort(compareVersions).reverse();
    if (!versions.includes(current)) throw new Error(`${current} is not in the bucket: refusing to prune`);
    const kept = new Set([...versions.slice(0, keep), current]);
    return { keep: versions.filter((v) => kept.has(v)), remove: versions.filter((v) => !kept.has(v)) };
}

/** Folders newer than `version`: publishing under one would move the feed backwards. */
function newerThan(names, version) {
    return names.filter((n) => VERSION.test(n) && compareVersions(n, version) > 0);
}

/**
 * electron-builder's latest.yml with its installer moved into the version's folder: `url:` and `path:` become `<version>/<file>`, resolved
 * against the feed's folder (`win/`). Only those lines change; the sha512s, size and date stay byte for byte. Checked by parsing it back.
 */
function r2LatestYml(text, yaml) {
    const info = yaml.load(text);
    const version = String(info.version);
    const file = String(info.path);
    if (!VERSION.test(version)) throw new Error(`latest.yml version is not x.y.z: ${version}`);
    // Every file the feed names (the Mac's names two dmgs, one per architecture), each a bare file name.
    const names = [...new Set([file, ...(info.files || []).map((f) => String(f.url))])];
    for (const n of names) if (!n || n.includes('/')) throw new Error(`latest.yml names a file that is not a bare file name: ${n}`);
    let out = text;
    for (const n of names) {
        const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const line = new RegExp(`^(\\s*(?:-\\s+)?(?:url|path):\\s*)${escaped}\\s*$`, 'gm');
        out = out.replace(line, `$1${version}/${n}`);
    }
    const back = yaml.load(out);
    const urls = (back.files || []).map((f) => f.url);
    if (back.path !== `${version}/${file}` || !urls.length || urls.some((u, i) => u !== `${version}/${info.files[i].url}`)) {
        throw new Error('latest.yml rewrite did not take');
    }
    if (back.sha512 !== info.sha512 || JSON.stringify(back.files.map((f) => [f.sha512, f.size]))
        !== JSON.stringify(info.files.map((f) => [f.sha512, f.size]))) throw new Error('latest.yml rewrite changed a checksum');
    const primary = info.files.find((f) => String(f.url) === file) || info.files[0];
    return {
        text: out, version, file, sha512: info.sha512, size: primary.size,
        files: info.files.map((f) => ({ file: String(f.url), sha512: f.sha512, size: f.size })),
    };
}

// ---- the bucket ----

function aws(args, { json = false } = {}) {
    const account = process.env.R2_ACCOUNT_ID;
    if (!account) throw new Error('R2_ACCOUNT_ID is not set');
    try {
        const out = execFileSync('aws', args, {
            env: {
                ...process.env,
                AWS_ENDPOINT_URL: `https://${account}.r2.cloudflarestorage.com`,
                AWS_DEFAULT_REGION: 'auto',
                // Recent AWS CLIs send CRC checksums R2 may refuse; only when an operation needs one.
                AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
                AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required',
                AWS_PAGER: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer: 64 * 1024 * 1024,
        }).toString('utf8');
        return json ? (out.trim() ? JSON.parse(out) : {}) : out;
    } catch (e) {
        // The CLI's own stderr only: the args hold no secret, and the endpoint (with the account id) lives in the env.
        // A connection error spells out the endpoint: take the account id out rather than lean on GitHub's masking.
        const why = ((e.stderr && e.stderr.toString('utf8').trim()) || e.message).split(account).join('<account>');
        throw new Error(`aws ${args[0]} ${args[1]} failed: ${why}`);
    }
}

function listFolders(prefix) {
    const r = aws(['s3api', 'list-objects-v2', '--bucket', BUCKET, '--prefix', `${prefix}/`, '--delimiter', '/', '--output', 'json'], { json: true });
    return (r.CommonPrefixes || []).map((p) => p.Prefix.slice(prefix.length + 1).replace(/\/$/, ''));
}

function folderHasObjects(key) {
    const r = aws(['s3api', 'list-objects-v2', '--bucket', BUCKET, '--prefix', key, '--max-items', '1', '--output', 'json'], { json: true });
    return (r.Contents || []).length > 0;
}

function put(file, key, cacheControl, contentType) {
    aws(['s3', 'cp', file, `s3://${BUCKET}/${key}`, '--cache-control', cacheControl, '--content-type', contentType, '--no-progress', '--only-show-errors']);
    console.log(`  up   ${key}  (${cacheControl})`);
}

// ---- served ----

async function served(url, { hash = false } = {}) {
    const res = await fetch(url, { headers: { 'user-agent': 'lbcbot-release-check' }, redirect: 'error' });
    if (res.status !== 200) throw new Error(`${url} answered ${res.status}`);
    const h = crypto.createHash('sha512');
    let size = 0;
    const chunks = [];
    for await (const chunk of res.body) {
        size += chunk.length;
        if (hash) h.update(chunk);
        else chunks.push(chunk);
    }
    return {
        cacheControl: res.headers.get('cache-control'),
        cacheStatus: res.headers.get('cf-cache-status'),
        contentType: res.headers.get('content-type'),
        size,
        sha512: hash ? h.digest('base64') : null,
        body: hash ? null : Buffer.concat(chunks),
    };
}

/** Cloudflare can answer a moment's 5xx, or a 404 it cached for a few minutes before the upload: try again before failing. */
async function retried(what, fn, waits = [15, 30, 45, 60]) {
    for (let i = 0; ; i += 1) {
        try {
            return await fn();
        } catch (e) {
            if (i >= waits.length) throw e;
            console.log(`  ..   ${what}: ${e.message}; again in ${waits[i]} s`);
            await new Promise((r) => { setTimeout(r, waits[i] * 1000); });
        }
    }
}

/** The Cache-Control the object is stored with in the bucket: what this script set. */
function storedCacheControl(key) {
    return aws(['s3api', 'head-object', '--bucket', BUCKET, '--key', key, '--output', 'json'], { json: true }).CacheControl;
}

/**
 * The served Cache-Control. An immutable file must be served exactly so. A no-cache one is stored no-cache (checked in the bucket),
 * but the zone's Browser Cache TTL (4 h, seen in the 12-13 dry run) rewrites a shorter header to `max-age=14400` for browsers;
 * Cloudflare's edge still doesn't keep it (never a cache HIT, and the body is checked to be the one just uploaded), and the updater asks
 * for latest.yml with a fresh `?noCache=` query each time. So for no-cache: no-cache, or that rewrite, never a HIT.
 */
function expectCacheControl(s, want, url, key) {
    if (want === NO_CACHE) {
        const stored = storedCacheControl(key);
        if (stored !== NO_CACHE) throw new Error(`${key} is stored with Cache-Control "${stored}", want "${NO_CACHE}"`);
        const rewritten = /^max-age=(\d+)$/.exec(s.cacheControl || '');
        if (s.cacheControl !== NO_CACHE && !(rewritten && Number(rewritten[1]) <= 14400)) {
            throw new Error(`${url}: Cache-Control is "${s.cacheControl}", want "${NO_CACHE}" (or the zone's max-age=14400 at most)`);
        }
        if (/^hit$/i.test(s.cacheStatus || '')) throw new Error(`${url}: served from Cloudflare's cache (${s.cacheStatus})`);
        return;
    }
    if (s.cacheControl !== want) throw new Error(`${url}: Cache-Control is "${s.cacheControl}", want "${want}"`);
}

async function checkServedFile(url, key, { sha512, size, cacheControl }) {
    const s = await retried(url, async () => {
        const r = await served(url, { hash: true });
        if (r.size !== size || r.sha512 !== sha512) throw new Error(`served ${r.size} bytes that don't match latest.yml (${size})`);
        return r;
    });
    expectCacheControl(s, cacheControl, url, key);
    console.log(`  ok   ${url}  ${s.size} bytes, sha512 matches, ${s.cacheControl} (cf ${s.cacheStatus})`);
}

function sha512File(file) {
    return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}

// ---- commands ----

async function publish({ prefix, dir }) {
    // eslint-disable-next-line global-require
    const yaml = require('js-yaml');
    const feedFile = feedName(prefix);
    const builtYml = fs.readFileSync(path.join(dir, feedFile), 'utf8');
    // Linux's feed names the AppImage and the .deb; the AppImages out there check files[0], so it must be the AppImage
    // (tools/linux-feed-order.js puts it there after the build).
    if (feedFile === FEEDS.linux) {
        const raw = yaml.load(builtYml) || {};
        const first = Array.isArray(raw.files) && raw.files[0];
        if (raw.path !== 'LBCBot.AppImage' || !first || String(first.url) !== 'LBCBot.AppImage' || raw.sha512 !== first.sha512) {
            throw new Error(`${feedFile} must name LBCBot.AppImage first (path ${raw.path}): run tools/linux-feed-order.js on it`);
        }
    }
    const feed = r2LatestYml(builtYml, yaml);
    const { version } = feed;
    // Each file the feed names, with its blockmap: Windows's differential download needs it beside the installer; an AppImage
    // carries its own inside it.
    const items = feed.files.map((f) => {
        const installer = path.join(dir, f.file);
        const blockmap = fs.existsSync(`${installer}.blockmap`) ? `${installer}.blockmap` : null;
        if (!blockmap && feedFile === FEEDS.win) throw new Error(`no blockmap at ${installer}.blockmap`);
        if (fs.statSync(installer).size !== f.size || sha512File(installer) !== f.sha512) {
            throw new Error(`${f.file} doesn't match ${feedFile}'s sha512 and size`);
        }
        return { ...f, installer, blockmap };
    });
    console.log(`publish ${version} to ${prefix}/ (${feedFile}'s sha512 and size match ${items.map((f) => `${f.file}, ${f.size} bytes`).join('; ')})`);

    const base = `${PUBLIC_BASE}/${prefix}`;
    const folders = listFolders(prefix);
    if (folders.includes(version)) {
        // A re-run of a tag whose publish finished (say the GitHub step failed after it): another build of this version is the feed
        // already. Leave it, once it is checked as served, so the re-run can go on to the GitHub release.
        const live = await served(`${base}/${feedFile}`).catch(() => null);
        const liveInfo = live && yaml.load(live.body.toString('utf8'));
        if (liveInfo && String(liveInfo.version) === version) {
            const named = new URL(liveInfo.path, `${base}/`).href;
            await checkServedFile(named, `${prefix}/${String(liveInfo.path)}`, { sha512: liveInfo.sha512, size: liveInfo.files[0].size, cacheControl: IMMUTABLE });
            console.log(`  ok   ${prefix}/ already serves ${version} (an earlier run's build): left as it is`);
            return;
        }
    }
    const newer = newerThan(folders, version);
    if (newer.length) throw new Error(`${prefix}/ already has newer versions (${newer.join(', ')}): the feed would move backwards`);
    if (folders.includes(version) || folderHasObjects(`${prefix}/${version}/`)) {
        throw new Error(`${prefix}/${version}/ exists already. Versioned files never change (the edge may cache them for a year): tag a new version`);
    }

    for (const { file, installer, blockmap, sha512, size } of items) {
        put(installer, `${prefix}/${version}/${file}`, IMMUTABLE, 'application/octet-stream');
        if (blockmap) put(blockmap, `${prefix}/${version}/${file}.blockmap`, IMMUTABLE, 'application/octet-stream');
        await checkServedFile(`${base}/${version}/${file}`, `${prefix}/${version}/${file}`, { sha512, size, cacheControl: IMMUTABLE });
        if (blockmap) {
            const bm = await retried('blockmap', () => served(`${base}/${version}/${file}.blockmap`));
            if (bm.size !== fs.statSync(blockmap).size) throw new Error('the served blockmap differs from the built one');
            expectCacheControl(bm, IMMUTABLE, `${base}/${version}/${file}.blockmap`);
        }
    }

    // The fixed files (the site's buttons, the Mac's Download), each the newest.
    for (const { file, installer, sha512, size } of items) {
        put(installer, `${prefix}/${file}`, NO_CACHE, 'application/octet-stream');
        await checkServedFile(`${base}/${file}`, `${prefix}/${file}`, { sha512, size, cacheControl: NO_CACHE });
    }

    // Last: only now does the feed name the new version, and every file it names is already served. Checked for a newer version
    // once more: a second tag's run may have finished while this one uploaded.
    const newerNow = newerThan(listFolders(prefix), version);
    if (newerNow.length) throw new Error(`${newerNow.join(', ')} arrived while this ran: ${feedFile} left alone`);
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-feed-')), feedFile);
    fs.writeFileSync(tmp, feed.text);
    put(tmp, `${prefix}/${feedFile}`, NO_CACHE, 'text/yaml; charset=utf-8');
    const y = await retried(feedFile, async () => {
        const r = await served(`${base}/${feedFile}`);
        if (r.body.toString('utf8') !== feed.text) throw new Error(`${base}/${feedFile} is not the file just uploaded`);
        return r;
    });
    expectCacheControl(y, NO_CACHE, `${base}/${feedFile}`, `${prefix}/${feedFile}`);
    const named = new URL(yaml.load(feed.text).path, `${base}/`).href;
    if (named !== `${base}/${version}/${feed.file}`) throw new Error(`${feedFile} names ${named}, not the checked file`);
    console.log(`  ok   ${base}/${feedFile} names ${version}, served as uploaded, ${y.cacheControl} (stored no-cache, cf ${y.cacheStatus})`);
}

function prune({ prefix, version, keep, expect }) {
    const before = listFolders(prefix);
    const others = before.filter((n) => !VERSION.test(n)).sort();
    const { keep: kept, remove } = pruneVersions(before, version, keep);
    for (const v of remove) {
        aws(['s3', 'rm', `s3://${BUCKET}/${prefix}/${v}/`, '--recursive', '--only-show-errors']);
        console.log(`  rm   ${prefix}/${v}/`);
    }
    console.log(`prune ${prefix}/: kept ${kept.join(', ')}; removed ${remove.length ? remove.join(', ') : 'nothing'}`);
    if (expect) {
        const left = listFolders(prefix).filter((n) => VERSION.test(n)).sort(compareVersions);
        const want = expect.split(',').sort(compareVersions);
        if (JSON.stringify(left) !== JSON.stringify(want)) throw new Error(`after the prune: ${left.join(', ')}; expected ${want.join(', ')}`);
        console.log(`  ok   left exactly ${left.join(', ')}`);
    }
    if (remove.length) {
        const othersAfter = listFolders(prefix).filter((n) => !VERSION.test(n)).sort();
        if (JSON.stringify(othersAfter) !== JSON.stringify(others)) throw new Error(`a folder that isn't a version changed: ${others} → ${othersAfter}`);
    }
}

/** The dry run's fake folders: one small object in each, only under test/. */
function seed({ prefix, names }) {
    if (!/^test\/[\w.-]+\/(win|linux|mac)$/.test(prefix)) throw new Error(`seed is only for test/<run>/{win,linux,mac}, not ${prefix}`);
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-seed-')), 'seed.txt');
    fs.writeFileSync(tmp, 'a stand-in version folder for the dry run\n');
    for (const n of names.split(',')) put(tmp, `${prefix}/${n}/seed.txt`, NO_CACHE, 'text/plain');
}

function remove({ prefix }) {
    if (!/^test\/[\w.-]+$/.test(prefix)) throw new Error(`delete is only for test/<run>, not ${prefix}`);
    aws(['s3', 'rm', `s3://${BUCKET}/${prefix}/`, '--recursive', '--only-show-errors']);
    if (folderHasObjects(`${prefix}/`)) throw new Error(`${prefix}/ still has objects`);
    console.log(`  rm   ${prefix}/ (empty now)`);
}

function parseArgs(argv) {
    const o = { cmd: argv[0], dir: 'dist', keep: 5 };
    for (let i = 1; i < argv.length; i += 2) {
        const k = argv[i].replace(/^--/, '');
        o[k] = k === 'keep' ? Number(argv[i + 1]) : argv[i + 1];
    }
    if (!o.prefix || /^\/|\/$|\.\./.test(o.prefix)) throw new Error('--prefix is required, with no leading or trailing slash');
    return o;
}

if (require.main === module) {
    (async () => {
        const o = parseArgs(process.argv.slice(2));
        if (o.cmd === 'publish') await publish(o);
        else if (o.cmd === 'prune') prune(o);
        else if (o.cmd === 'delete') remove(o);
        else if (o.cmd === 'seed') seed(o);
        else throw new Error(`unknown command ${o.cmd}`);
    })().catch((e) => { console.error(`r2-feed: ${e.message}`); process.exit(1); });
}

module.exports = { compareVersions, pruneVersions, newerThan, r2LatestYml, feedName, FEEDS, IMMUTABLE, NO_CACHE };
