'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SoundPresets, SoundHelper, cleanPreset, presetFromState, planFor, shortName } = require('../src/main/sound');

const id = (n) => `{0.0.0.00000000}.{00000000-0000-0000-0000-00000000000${n}}`;
const MONITOR = id(1), SPEAKER = id(2), HEADPHONES = id(3);
const dev = (n, name) => ({ id: n, name });
const monitor = dev(MONITOR, 'MAG274 (NVIDIA)'), speaker = dev(SPEAKER, 'Studio Speaker (Realtek)'), headphones = dev(HEADPHONES, 'Headphones (WH-1000XM4)');

/** A Windows to change: two devices and headphones that are off, Chrome sent to the speaker, AmaRec on the default (the monitor). */
function windows() {
    const w = {
        devices: [{ ...monitor, connected: true }, { ...speaker, connected: true }, { ...headphones, connected: false }],
        defaults: { console: MONITOR, multimedia: MONITOR, communications: SPEAKER },
        apps: [{ exe: 'amarectv.exe', name: 'AmaRecTV', device: null, volume: 0.25 }, { exe: 'chrome.exe', name: 'Google Chrome', device: SPEAKER, volume: 1 }],
        silent: [], log: [], stop() {},
        async ask(op, a) {
            if (op === 'state') return structuredClone({ devices: w.devices, defaults: w.defaults, apps: w.apps.map((x) => ({ ...x, on: [x.device || w.defaults.multimedia] })), running: [...w.apps, ...w.silent].map((x) => x.exe) });
            w.log.push([op, a.exe || '', a.device, a.volume]);
            if (op === 'defaults') { if (w.broken) throw new Error('Windows refused.'); Object.assign(w.defaults, a); return {}; }
            const app = [...w.apps, ...w.silent].find((x) => x.exe === a.exe);
            if (!app) return { count: 0 };
            const was = app.device;
            if (op === 'route') app.device = a.device;
            else app.volume = a.volume;
            return { count: 1, was };
        },
    };
    return w;
}
function sound(w, kept = {}) {
    const keys = new Map();
    const s = new SoundPresets({
        helper: w, load: () => kept, save: (v) => { kept = structuredClone(v); }, wait: async () => {},
        shortcuts: { register: (k, f) => (keys.has(k) || k === 'Alt+T' ? false : !!keys.set(k, f)), unregister: (k) => keys.delete(k) },
        tell: (title, text) => { s.told = `${title}: ${text}`; },
    });
    return Object.assign(s, { keys, kept: () => kept });
}
const add = (s, more) => { const p = cleanPreset({ name: 'P', output: speaker, ...more }); return s.put(p, s.presets.length).preset.id; };
const appOf = (w, exe) => [...w.apps, ...w.silent].find((a) => a.exe === exe);

test('what is set up now is a preset, calls and all, and using it changes nothing', async () => {
    const w = windows(), s = sound(w);
    const { id: p } = await s.capture();
    const [made] = s.presets;
    assert.equal(made.output.id, MONITOR);
    assert.equal(made.calls.id, SPEAKER);
    assert.deepEqual(made.apps.map((a) => [a.exe, a.device.short]), [['chrome.exe', 'Studio Speaker']]);
    assert.equal(s.status.inUse, p);
    assert.equal((await s.use(p)).ok, true);
    assert.deepEqual(w.log.filter(([op]) => op !== 'defaults'), []);
    assert.deepEqual(w.defaults, windows().defaults);
});

test('a switch moves the apps, sends the others back to the default, and Undo puts it all back', async () => {
    const w = windows(), s = sound(w);
    w.silent.push({ exe: 'quiet.exe', device: MONITOR });
    const p = add(s, { volumes: true, apps: [{ exe: 'AmaRecTV.exe', device: monitor, volume: 0.5 }, { exe: 'quiet.exe', device: null }] });
    const before = structuredClone([w.defaults, w.apps, w.silent]);
    assert.equal((await s.use(p)).ok, true);
    assert.deepEqual(w.defaults, { console: SPEAKER, multimedia: SPEAKER, communications: SPEAKER });
    assert.deepEqual([appOf(w, 'amarectv.exe').device, appOf(w, 'amarectv.exe').volume], [MONITOR, 0.5]);
    assert.equal(appOf(w, 'chrome.exe').device, null);
    assert.equal(appOf(w, 'quiet.exe').device, null);
    assert.equal(s.status.inUse, p);
    assert.equal((await s.undo()).ok, true);
    assert.deepEqual([w.defaults, w.apps, w.silent], before);
    assert.equal(s.status.inUse, null);
    assert.equal((await s.undo()).ok, false);
});

test('a device that is off: nothing changes and it says which; paired again, its name finds it', async () => {
    const w = windows(), s = sound(w);
    const p = add(s, { apps: [{ exe: 'chrome.exe', device: headphones }] });
    s.presets[0].shortcut = 'Alt+1';
    s.holdShortcuts(true);
    s.keys.get('Alt+1')();
    await s.turn(() => {});
    assert.equal(s.told, 'P wasn’t used: WH-1000XM4 isn’t connected. Nothing was changed.');
    assert.deepEqual(w.log, []);
    // (Another output of the same name is not it, while Windows still lists the one it was made with.)
    w.devices.push({ id: id(4), name: headphones.name, connected: true });
    assert.equal((await s.use(p)).ok, false);
    w.devices.splice(2, 1);
    assert.equal((await s.use(p)).ok, true);
    assert.equal(appOf(w, 'chrome.exe').device, id(4));
});

test('Windows refusing the default puts the apps already moved back', async () => {
    const w = windows(), s = sound(w);
    const p = add(s, {});
    w.broken = true;
    w.ask = ((ask) => async (op, a) => { if (op === 'defaults' && w.log.some(([o]) => o === 'defaults')) w.broken = false; return ask(op, a); })(w.ask);
    assert.deepEqual(await s.use(p), { ok: false, error: 'Windows refused.' });
    assert.equal(appOf(w, 'chrome.exe').device, SPEAKER);
    assert.deepEqual(w.defaults, windows().defaults);
});

test('an app that is closed is moved once when it opens, its volume once it plays, and then left alone', async () => {
    const w = windows(), s = sound(w);
    const p = add(s, { volumes: true, apps: [{ exe: 'discord.exe', name: 'Discord', device: monitor, volume: 0.4 }] });
    await s.use(p);
    assert.deepEqual(s.status.waiting, ['Discord']);
    const again = sound(w, s.kept()); // (the app closed and opened since)
    await again.look();
    assert.deepEqual(again.status.waiting, ['Discord']);
    w.silent.push({ exe: 'discord.exe', name: 'Discord', device: null, volume: 1 });
    await again.look();
    assert.equal(appOf(w, 'discord.exe').device, MONITOR);
    assert.deepEqual(again.status.waiting, []);
    w.apps.push(w.silent.pop());
    await again.look();
    assert.equal(appOf(w, 'discord.exe').volume, 0.4);
    assert.deepEqual(again.waiting, []);
    s.stop(); again.stop();
});

test('an app moved as it opened: to headphones paired again, back with Undo, and not for a preset that is gone', async () => {
    const w = windows(), s = sound(w);
    w.devices[2].connected = true;
    const p = add(s, { volumes: true, apps: [{ exe: 'discord.exe', name: 'Discord', device: headphones, volume: 0.4 }] });
    await s.use(p);
    w.devices[2] = { ...headphones, id: id(4), connected: false };
    w.apps.push({ exe: 'discord.exe', name: 'Discord', device: null, volume: 1 });
    await s.look();
    assert.equal(appOf(w, 'discord.exe').device, null);
    w.devices[2].connected = true;
    const gone = s.remove(p);
    await s.look();
    assert.equal(appOf(w, 'discord.exe').device, null);
    s.put(gone.preset, gone.at);
    await s.look(); await s.look();
    assert.deepEqual([appOf(w, 'discord.exe').device, appOf(w, 'discord.exe').volume], [id(4), 0.4]);
    assert.deepEqual(await s.undo(), { ok: true, failed: [] });
    assert.deepEqual([appOf(w, 'discord.exe').device, appOf(w, 'discord.exe').volume], [null, 1]);
    s.stop();
});

test('an app sent somewhere by a preset since deleted goes back to the default with the next one, closed or not', async () => {
    const w = windows(), s = sound(w);
    const a = add(s, { apps: [{ exe: 'chrome.exe', device: monitor }] }), b = add(s, { name: 'Q' });
    await s.use(a);
    s.remove(a);
    const [chrome] = w.apps.splice(1, 1);
    await s.use(b);
    w.apps.push(chrome);
    await s.look();
    assert.equal(chrome.device, null);
    s.stop();
});

test('saving the setup now still sends an earlier preset’s closed app back; one already in place is remembered too', async () => {
    const w = windows(), s = sound(w);
    w.apps[1].device = MONITOR; // (Chrome, by hand, where the preset has it)
    const a = add(s, { apps: [{ exe: 'chrome.exe', device: monitor }] });
    await s.use(a);
    s.remove(a);
    const [chrome] = w.apps.splice(1, 1);
    await s.capture();
    w.apps.push(chrome);
    await s.look();
    assert.equal(chrome.device, null);
    s.stop();
});

test('Undo says nothing of an app the switch never moved, and a volume refused does not stop it', async () => {
    const w = windows(), s = sound(w);
    const p = add(s, { volumes: true, apps: [{ exe: 'amarectv.exe', name: 'AmaRecTV', device: null, volume: 0.5 }] });
    await s.use(p);
    w.apps.shift();
    w.ask = ((ask) => async (op, a) => { if (op === 'volume') throw new Error('no'); return ask(op, a); })(w.ask);
    assert.deepEqual(await s.undo(), { ok: true, failed: [] });
    assert.deepEqual(w.defaults, windows().defaults);
    assert.equal(s.status.inUse, null);
});

test('an Undo Windows refuses can be tried again', async () => {
    const w = windows(), s = sound(w);
    const p = add(s, {});
    await s.use(p);
    w.broken = true;
    assert.equal((await s.undo()).ok, false);
    assert.equal(s.status.inUse, p);
    w.broken = false;
    assert.equal((await s.undo()).ok, true);
    assert.deepEqual(w.defaults, windows().defaults);
});

test('a shortcut switches, is one preset’s only, and says when another app has it', async () => {
    const w = windows(), s = sound(w);
    const a = add(s, { shortcut: 'Control+Alt+1' }), b = add(s, { name: 'Q', output: monitor, shortcut: 'Control+Alt+1' });
    assert.deepEqual(s.presets.map((p) => p.shortcut), ['', 'Control+Alt+1']);
    s.keys.get('Control+Alt+1')();
    await s.turn(() => {});
    assert.equal(s.status.inUse, b);
    s.put({ ...s.presets[0], shortcut: 'Alt+T' });
    assert.deepEqual(s.status.taken, [a]);
    s.holdShortcuts(false);
    s.put({ ...s.presets[0], name: 'Saved while recording' });
    assert.deepEqual(s.status.taken, [a]);
    assert.equal(s.keys.size, 0);
    s.holdShortcuts(true);
    assert.equal(s.keys.size, 1);
});

test('a changed preset is no longer in use, a renamed one is; a deleted one goes back where it was', async () => {
    const w = windows(), s = sound(w);
    const a = add(s, {});
    add(s, { name: 'Q' });
    await s.use(a);
    s.put({ ...s.presets[0], name: 'Renamed' });
    assert.equal(s.status.inUse, a);
    s.put({ ...s.presets[0], output: monitor });
    assert.equal(s.status.inUse, null);
    const gone = s.remove(a);
    s.put(gone.preset, gone.at);
    assert.deepEqual(s.presets.map((p) => p.name), ['Renamed', 'Q']);
    // The default moved in Windows' own settings since.
    await s.use(a);
    assert.equal((await s.read()).inUse, a);
    w.defaults.multimedia = SPEAKER;
    assert.equal((await s.read()).inUse, null);
});

test('what is saved is checked', () => {
    assert.equal(cleanPreset({ name: 'x' }), null);
    assert.equal(cleanPreset({ output: { id: 'x' } }), null);
    const p = cleanPreset({ id: '../x', name: ' ', output: speaker, shortcut: 'A', apps: [{ exe: 'C:\\a.exe' }, { exe: 'A.exe', volume: 9 }, { exe: 'a.exe' }, null] });
    assert.deepEqual([p.name, p.shortcut, p.apps], ['Preset', '', [{ exe: 'a.exe', name: 'a', device: null, volume: null }]]);
    assert.match(p.id, /^[\w-]+$/);
    assert.deepEqual([shortName('Headphones (WH-1000XM4)'), shortName('Studio Speaker (Realtek)'), shortName('TV')], ['WH-1000XM4', 'Studio Speaker', 'TV']);
    assert.equal(presetFromState({ devices: [], defaults: {}, apps: [] }, 'x'), null);
    assert.deepEqual(planFor(p, { devices: [], apps: [] }), { missing: ['Studio Speaker'] });
});

test('the helper reads this Windows, and says no to what it does not know', { skip: process.platform !== 'win32' || !!process.env.CI }, async () => {
    const h = new SoundHelper();
    try {
        const state = await h.ask('state').catch((e) => { throw new Error(`The helper did not start: ${e.message}`); });
        assert.ok(Array.isArray(state.devices) && Array.isArray(state.apps) && state.running.includes('powershell.exe'));
        await assert.rejects(h.ask('nonsense'), /Unknown request/);
    } finally { h.stop(); }
});
