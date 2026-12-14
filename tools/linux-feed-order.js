#!/usr/bin/env node
/**
 * Puts the AppImage first in a built latest-linux.yml (DP-2b).
 *
 *   node tools/linux-feed-order.js dist/latest-linux.yml
 *
 * electron-builder writes one feed naming the AppImage and the .deb, in whichever order the builds finished, and points `path`
 * and `sha512` at the first. The AppImages already out there (1.3.27 and older) check a downloaded update against `files[0]`, and
 * the bucket's publish checks `path`, so both must be the AppImage. The .deb only reads `version` from the feed (notify-only).
 * Nothing else in the file changes; it fails if the feed names no AppImage.
 */
const fs = require('fs');
const yaml = require('js-yaml');

const APPIMAGE = 'LBCBot.AppImage';

function appImageFirst(info) {
    const files = Array.isArray(info && info.files) ? info.files : [];
    const app = files.find((f) => f && String(f.url) === APPIMAGE);
    if (!app) throw new Error(`the feed names no ${APPIMAGE}`);
    return { ...info, files: [app, ...files.filter((f) => f !== app)], path: app.url, sha512: app.sha512 };
}

if (require.main === module) {
    const file = process.argv[2];
    if (!file) { console.error('usage: node tools/linux-feed-order.js <latest-linux.yml>'); process.exit(2); }
    const info = appImageFirst(yaml.load(fs.readFileSync(file, 'utf8')));
    fs.writeFileSync(file, yaml.dump(info, { lineWidth: -1 }));
    console.log(`${file}: ${info.files.map((f) => f.url).join(', ')}; path ${info.path}`);
}

module.exports = { appImageFirst, APPIMAGE };
