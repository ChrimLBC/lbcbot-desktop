'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const { pruneVersions, newerThan, r2LatestYml, compareVersions, feedName } = require('../tools/r2-feed');

// electron-builder 26's latest.yml for an NSIS build, as it writes it.
const BUILT = `version: 1.3.24
files:
  - url: LBCBot-Setup.exe
    sha512: q1w2e3r4t5y6u7i8o9p0+/AAAA==
    size: 151234567
path: LBCBot-Setup.exe
sha512: q1w2e3r4t5y6u7i8o9p0+/AAAA==
releaseDate: '2026-12-13T12:00:00.000Z'
`;

test('latest.yml for R2 names the installer inside its version folder, and nothing else changes', () => {
    const r = r2LatestYml(BUILT, yaml);
    assert.equal(r.version, '1.3.24');
    assert.equal(r.file, 'LBCBot-Setup.exe');
    assert.equal(r.size, 151234567);
    assert.equal(r.text, BUILT.replace('  - url: LBCBot-Setup.exe', '  - url: 1.3.24/LBCBot-Setup.exe')
        .replace('path: LBCBot-Setup.exe', 'path: 1.3.24/LBCBot-Setup.exe'));
    // Resolved the way electron-updater's generic provider does: against the feed folder with a trailing slash.
    assert.equal(new URL(yaml.load(r.text).path, 'https://download.lbcbot.com/win/').href,
        'https://download.lbcbot.com/win/1.3.24/LBCBot-Setup.exe');
});

test('a latest.yml that is not the expected shape is refused, not half-rewritten', () => {
    assert.throws(() => r2LatestYml(BUILT.replace('version: 1.3.24', 'version: 1.3.24-beta'), yaml), /not x\.y\.z/);
    assert.throws(() => r2LatestYml(BUILT.replace('path: LBCBot-Setup.exe', 'path: sub/LBCBot-Setup.exe'), yaml), /bare file name/);
    // A url line the rewrite can't recognise leaves a file entry pointing at the bare name: refused.
    assert.throws(() => r2LatestYml(BUILT.replace('  - url: LBCBot-Setup.exe', '  - url: "LBCBot-Setup.exe"'), yaml), /did not take/);
});

test('versions compare by number, not as text', () => {
    assert.ok(compareVersions('1.3.10', '1.3.9') > 0);
    assert.ok(compareVersions('2.0.0', '1.99.99') > 0);
    assert.equal(compareVersions('1.3.24', '1.3.24'), 0);
});

test('the prune keeps the newest five by semver: a text sort would keep 1.3.2 and drop 1.3.10', () => {
    const r = pruneVersions(['1.2.0', '1.3.2', '1.3.9', '1.3.10', '1.3.11', '1.3.23', '1.3.24'], '1.3.24', 5);
    assert.deepEqual(r.keep, ['1.3.24', '1.3.23', '1.3.11', '1.3.10', '1.3.9']);
    assert.deepEqual(r.remove, ['1.3.2', '1.2.0']);
});

test('the prune never touches the newest, the version just published, or a folder that is not a version', () => {
    // An older tag published again (it would be refused by publish, but the prune must hold on its own).
    const r = pruneVersions(['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0', '2.0.0', 'notes', '1.6.0-beta'], '1.0.0', 5);
    assert.ok(r.keep.includes('2.0.0'));
    assert.ok(r.keep.includes('1.0.0'));
    assert.deepEqual(r.remove, ['1.1.0']);
    assert.ok(!r.remove.includes('notes') && !r.remove.includes('1.6.0-beta'));
    // Fewer than five: nothing goes.
    assert.deepEqual(pruneVersions(['1.3.24', '1.3.23'], '1.3.24').remove, []);
});

test('the prune refuses when the version just published is not listed, or keep is nonsense', () => {
    assert.throws(() => pruneVersions(['1.3.22', '1.3.23'], '1.3.24'), /not in the bucket/);
    assert.throws(() => pruneVersions([], '1.3.24'), /not in the bucket/);
    assert.throws(() => pruneVersions(['1.3.24'], '1.3.24', 0), /keep/);
    assert.throws(() => pruneVersions(['1.3.24'], '1.3.24', Number.NaN), /keep/);
});

test('publishing under a newer folder is caught', () => {
    assert.deepEqual(newerThan(['1.3.23', '1.3.25', 'x', '1.4.0'], '1.3.24'), ['1.3.25', '1.4.0']);
    assert.deepEqual(newerThan(['1.3.23', '1.3.24'], '1.3.24'), []);
});

test('each system\'s folder has its own feed file, and nothing else is a feed folder', () => {
    assert.equal(feedName('win'), 'latest.yml');
    assert.equal(feedName('linux'), 'latest-linux.yml');
    assert.equal(feedName('mac'), 'latest-mac.yml');
    assert.equal(feedName('test/123-1/linux'), 'latest-linux.yml');
    assert.throws(() => feedName('test/123-1'), /not a win, linux or mac folder/);
});

test('the Mac feed names two dmgs: each moves into the version folder, checksums untouched', () => {
    const text = 'version: 1.3.27\nfiles:\n  - url: LBCBot-x64.dmg\n    sha512: xx\n    size: 2\n  - url: LBCBot-arm64.dmg\n    sha512: aa\n    size: 1\npath: LBCBot-x64.dmg\nsha512: xx\nreleaseDate: \'2026-12-13T00:00:00.000Z\'\n';
    const r = r2LatestYml(text, yaml);
    const back = yaml.load(r.text);
    assert.deepEqual(back.files.map((f) => f.url), ['1.3.27/LBCBot-x64.dmg', '1.3.27/LBCBot-arm64.dmg']);
    assert.equal(back.path, '1.3.27/LBCBot-x64.dmg');
    assert.deepEqual(r.files, [{ file: 'LBCBot-x64.dmg', sha512: 'xx', size: 2 }, { file: 'LBCBot-arm64.dmg', sha512: 'aa', size: 1 }]);
    assert.equal(r.size, 2);
});
