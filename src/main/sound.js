'use strict';

/**
 * The Sound page's main half: presets of Windows' output devices and volume mixer, switched with one click, a shortcut or the tray.
 *
 * A preset says where sound goes by default, where calls go (Windows keeps that apart), and which apps go somewhere of their own. Every
 * other app this knows of follows the default, so switching from one preset to another never leaves an app where the last one put it.
 *
 * Windows is read and changed by a small helper (src/native/sound.cs) that runs only while it's needed. Windows itself keeps an app's
 * device once it's set; it can only be set while the app is open, so an app that isn't waits here and is moved the first time it's seen.
 * An app is known by its file name: Discord's folder changes with every update.
 *
 * Presets are this computer's (its devices, its apps), in the app's settings file; nothing is sent to LBCBot.
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validHotkey } = require('./vtuber');

const MAX_PRESETS = 30;
const MAX_APPS = 60;
const IDLE_MS = 20000;
const ANSWER_MS = 15000;
const WATCH_MS = 5000;
/** The same with only apps going back to the default left: nobody is waiting to hear those. */
const WATCH_SLOW_MS = 60000;
/** How long an app sent somewhere is remembered: one not opened in this long is taken as gone. */
const SENT_KEPT_MS = 60 * 24 * 3600 * 1000;
/** After a move, Windows takes a moment to open the app's sound on the new device: its volume is set there after this. */
const SETTLE_MS = 700;
const DEVICE_ID = /^\{[0-9.]{1,30}\}\.\{[0-9a-f-]{36}\}$/i;
const EXE = /^[^\\/:*?"<>|]{1,120}\.exe$/;

const text = (v, most) => (typeof v === 'string' ? v.trim().slice(0, most) : '');

// ---- What a preset is -------------------------------------------------------------------------------------------------

const named = (id, name) => ({ id, name, short: shortName(name) });

/** { id, name, short (what the page calls it) }, or null for the default device. */
function cleanDevice(raw) {
    return raw && typeof raw === 'object' && DEVICE_ID.test(raw.id || '') ? named(raw.id, text(raw.name, 200) || 'Unknown device') : null;
}

/** A preset as kept: `{ id, name, output, calls (null: as `output`), volumes, apps: [{ exe, name, device (null: the default), volume }], shortcut }`. Null when it can't be one. */
function cleanPreset(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const output = cleanDevice(r.output);
    if (!output) return null;
    const seen = new Set();
    const apps = (Array.isArray(r.apps) ? r.apps : []).map((a) => {
        const exe = text(a && a.exe, 125).toLowerCase();
        if (!EXE.test(exe) || seen.has(exe)) return null;
        seen.add(exe);
        const volume = typeof a.volume === 'number' && a.volume >= 0 && a.volume <= 1 ? Math.round(a.volume * 100) / 100 : null;
        return { exe, name: text(a.name, 120) || exe.replace(/\.exe$/, ''), device: cleanDevice(a.device), volume };
    }).filter(Boolean).slice(0, MAX_APPS);
    return {
        id: /^[\w-]{1,64}$/.test(r.id || '') ? r.id : randomUUID(),
        name: text(r.name, 60) || 'Preset',
        output,
        calls: cleanDevice(r.calls),
        volumes: r.volumes === true,
        apps,
        shortcut: validHotkey(r.shortcut) ? r.shortcut : '',
    };
}

const cleanPresets = (raw) => (Array.isArray(raw) ? raw : []).map(cleanPreset).filter(Boolean).slice(0, MAX_PRESETS);

/** "Studio Speaker (Realtek USB2.0 Audio)" is "Studio Speaker"; a headset's kind says less than its name: "Headphones (WH-1000XM4)" is "WH-1000XM4". */
function shortName(name) {
    const m = /^(.*?)\s*\((.+)\)$/.exec(name || '');
    if (!m) return name || '';
    return /^(speakers?|headphones?|headset|headset earphone|digital output)$/i.test(m[1]) ? m[2] : m[1];
}

/** Windows as it is now, as a preset: the apps with a device of their own, and with nothing else to remember, none. */
function presetFromState(state, name) {
    const deviceOf = (id) => state.devices.find((d) => d.id === id) || null;
    const { multimedia, console: main, communications } = state.defaults;
    const output = deviceOf(multimedia || main);
    if (!output) return null;
    return cleanPreset({
        name,
        output,
        calls: communications && communications !== output.id ? deviceOf(communications) : null,
        volumes: false,
        apps: state.apps.filter((a) => a.device).map((a) => ({ exe: a.exe, name: a.name, device: deviceOf(a.device), volume: a.volume >= 0 ? a.volume : null })).filter((a) => a.device),
    });
}

/** The device as Windows has it now: by its id, or, for one Windows no longer knows (headphones paired again), the only one of its name. */
function findDevice(state, device) {
    const byId = state.devices.find((d) => d.id === device.id);
    if (byId) return byId;
    const named = state.devices.filter((d) => d.name === device.name);
    return named.length === 1 ? named[0] : null;
}

/**
 * What using `preset` takes: `{ missing: [names] }` when a device it needs isn't connected, or
 * `{ defaults, targets: [{ exe, name, device (or null), volume (or null) }] }`. `known`: more apps that go back to the default when it doesn't list them.
 */
function planFor(preset, state, known = []) {
    const missing = new Set();
    const idOf = (device) => {
        if (!device) return null;
        const found = findDevice(state, device);
        if (!found || !found.connected) { missing.add(shortName(device.name)); return null; }
        return named(found.id, found.name);
    };
    const output = idOf(preset.output);
    const calls = preset.calls ? idOf(preset.calls) : output;
    const targets = preset.apps.map((a) => ({ exe: a.exe, name: a.name, device: idOf(a.device), volume: preset.volumes ? a.volume : null }));
    if (missing.size) return { missing: [...missing] };
    const listed = new Set(targets.map((t) => t.exe));
    const others = [...state.apps.filter((a) => a.device), ...known];
    for (const a of others) {
        if (listed.has(a.exe)) continue;
        listed.add(a.exe);
        targets.push({ exe: a.exe, name: a.name, device: null, volume: null });
    }
    return { defaults: { console: output.id, multimedia: output.id, communications: calls.id }, targets };
}

const list = (names) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

// ---- The helper -------------------------------------------------------------------------------------------------------

/**
 * What Windows PowerShell runs: sound.cs, handed over as its first line of input (nothing beside the packed app to be read, or changed).
 * It says `ready` once compiled, and only then is it asked anything.
 */
const START = "$ErrorActionPreference = 'Stop'; $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())); "
    + 'Add-Type -TypeDefinition $source -ReferencedAssemblies System.Web.Extensions; [LbcSound]::Run()';

/** The helper and what it's asked, one at a time and in order. Started when something is asked, stopped once nothing has been for a while. */
class SoundHelper {
    constructor({ spawn = require('node:child_process').spawn, onLog = () => {} } = {}) {
        this.spawn = spawn;
        this.onLog = onLog;
        this.child = null;
        this.asked = [];
        this.idle = null;
    }

    start() {
        const source = fs.readFileSync(path.join(__dirname, '..', 'native', 'sound.cs'));
        const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const child = this.spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', START], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = child;
        this.ready = false;
        let rest = '';
        let trouble = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            rest += chunk;
            const lines = rest.split('\n');
            rest = lines.pop();
            for (const line of lines) this.answer(child, line);
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { trouble = (trouble + chunk).slice(0, 2000); });
        child.stdin.on('error', () => {});
        const gone = (why) => {
            if (this.child !== child) return;
            this.child = null;
            if (trouble) this.onLog(`Sound helper: ${trouble.trim().split('\n')[0]}`);
            this.fail(why);
        };
        child.on('error', () => gone('Windows wouldn’t start the part that changes sound.'));
        child.on('exit', () => gone('The part that changes sound stopped. Try again.'));
        child.stdin.write(`${source.toString('base64')}\n`);
    }

    answer(child, line) {
        if (child !== this.child) return;
        let said;
        try { said = JSON.parse(line); } catch { return; }
        if (said.ready) {
            this.ready = true;
            for (const a of this.asked) child.stdin.write(a.line);
            return;
        }
        const next = this.asked.shift();
        if (!next) return;
        clearTimeout(next.timer);
        if (said.ok) next.resolve(said);
        else next.reject(new Error(said.error || 'Windows refused.'));
        this.rest();
    }

    fail(why) {
        const waiting = this.asked;
        this.asked = [];
        for (const a of waiting) { clearTimeout(a.timer); a.reject(new Error(why)); }
    }

    rest() {
        clearTimeout(this.idle);
        if (!this.asked.length) this.idle = setTimeout(() => this.stop(), IDLE_MS);
    }

    ask(op, more = {}) {
        if (!this.child) this.start();
        clearTimeout(this.idle);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.fail('Windows took too long to answer. Try again.'); this.stop(); }, ANSWER_MS);
            const line = `${JSON.stringify({ op, ...more })}\n`;
            this.asked.push({ resolve, reject, timer, line });
            if (this.ready) this.child.stdin.write(line);
        });
    }

    stop() {
        clearTimeout(this.idle);
        const child = this.child;
        this.child = null;
        this.fail('Stopped.');
        if (child) { try { child.stdin.end(); child.kill(); } catch { /* gone already */ } }
    }
}

// ---- The presets ------------------------------------------------------------------------------------------------------

/**
 * `load()`/`save(value)`: `{ presets, used, waiting, sent }`, this machine's. `shortcuts`: Electron's globalShortcut. `onChange()`: something the
 * page or the tray shows has changed. `tell(title, body)`: a word for someone whose window isn't in front.
 */
class SoundPresets {
    constructor({ helper, load, save, shortcuts, onChange = () => {}, tell = () => {}, onLog = () => {}, wait = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
        Object.assign(this, { helper, load, save, shortcuts, onChange, tell, onLog, wait });
        const kept = load() || {};
        this.presets = cleanPresets(kept.presets);
        /** The preset last used, as it was then: `{ id, was }`. Changed since, it's no longer the one in use. */
        this.used = kept.used && typeof kept.used === 'object' ? { id: String(kept.used.id), was: String(kept.used.was) } : null;
        const apps = (raw) => (Array.isArray(raw) ? raw : []).filter((a) => a && EXE.test(a.exe || ''));
        /** The apps the preset in use has still to move, once they open: `[{ exe, name, device, volume, moved }]`. */
        this.waiting = apps(kept.waiting).filter((w) => !w.device || cleanDevice(w.device))
            .map((w) => ({ exe: w.exe, name: text(w.name, 120), device: cleanDevice(w.device), volume: typeof w.volume === 'number' ? w.volume : null, moved: w.moved === true }));
        /** The apps given a device of their own: Windows keeps it, so they're known even once closed and in no preset. exe → { name, at }. */
        this.sent = new Map(apps(kept.sent).filter((a) => a.at > Date.now() - SENT_KEPT_MS).map((a) => [a.exe, { name: text(a.name, 120), at: a.at }]));
        this.before = null; // what Undo puts back
        this.busy = Promise.resolve();
        this.timer = null;
        this.held = [];
        this.recording = false; // the page records a shortcut
        this.taken = new Set();
    }

    start() {
        this.registerShortcuts();
        this.watch();
    }

    stop() {
        clearTimeout(this.timer);
        this.stopped = true;
        this.holdShortcuts(false);
        this.helper.stop();
    }

    keep() {
        this.save({ presets: this.presets, used: this.used, waiting: this.waiting, sent: this.sentApps });
        this.onChange();
        this.watch();
    }

    get sentApps() {
        return [...this.sent].map(([exe, a]) => ({ exe, ...a }));
    }

    remember({ exe, name, device }) {
        if (device) this.sent.set(exe, { name, at: Date.now() });
        else this.sent.delete(exe);
    }

    /** One change to Windows at a time, in the order asked. */
    turn(work) {
        const done = this.busy.then(work);
        this.busy = done.catch(() => {});
        return done;
    }

    /** The preset in use: the last one switched to, unless it was changed or deleted since. */
    get inUse() {
        const used = this.used && this.presets.find((p) => p.id === this.used.id);
        return used && lookOf(used) === this.used.was ? used : null;
    }

    /** What is still to be moved. (Kept while its preset is changed or deleted, for when that's undone; the next switch replaces it.) */
    get awaited() {
        return this.inUse ? this.waiting : [];
    }

    get status() {
        return {
            presets: this.presets,
            inUse: this.inUse && this.inUse.id,
            waiting: this.awaited.filter((w) => !w.moved && w.device).map((w) => w.name),
            taken: [...this.taken],
            canUndo: !!this.before,
        };
    }

    /** What the page shows: the presets, and Windows' devices and apps now (or why they couldn't be read). */
    async read() {
        try {
            const { devices, defaults, apps } = await this.turn(() => this.helper.ask('state'));
            const short = (d) => ({ ...d, short: shortName(d.name) });
            const { status } = this;
            // (The default moved elsewhere in Windows since: no longer in use.)
            const used = status.presets.find((p) => p.id === status.inUse);
            const at = used && findDevice({ devices }, used.output);
            if (used && (!at || at.id !== defaults.multimedia)) status.inUse = null;
            return { ...status, windows: { devices: devices.map(short), defaults, apps: apps.map(({ exe, name, device, volume }) => ({ exe, name, device, volume })) } };
        } catch (e) {
            return { ...this.status, windows: null, error: e.message };
        }
    }

    /** A new preset of how Windows is now. */
    async capture() {
        if (this.presets.length >= MAX_PRESETS) return { ok: false, error: `You can keep ${MAX_PRESETS} presets. Delete one first.` };
        try {
            const state = await this.turn(() => this.helper.ask('state'));
            let n = 1;
            while (this.presets.some((p) => p.name === `Preset ${n}`)) n += 1;
            const preset = presetFromState(state, `Preset ${n}`);
            if (!preset) return { ok: false, error: 'Windows has no sound output right now.' };
            this.presets = [...this.presets, preset];
            this.used = { id: preset.id, was: lookOf(preset) };
            for (const a of preset.apps) this.remember(a);
            // (Closed ones an earlier preset sent elsewhere aren't in this one: they still go back to the default as they open.)
            const running = new Set(state.running);
            this.waiting = this.sentApps.filter((a) => !running.has(a.exe) && !preset.apps.some((p) => p.exe === a.exe))
                .map(({ exe, name: called }) => ({ exe, name: called, device: null, volume: null, moved: false }));
            this.keep();
            return { ok: true, id: preset.id };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    /** Save an edited preset, or put a deleted one back `at` where it was. A shortcut another one has moves to this. */
    put(raw, at = null) {
        const preset = cleanPreset(raw);
        if (!preset) return { ok: false, error: 'That preset has no output.' };
        const i = this.presets.findIndex((p) => p.id === preset.id);
        if (i < 0 && (at === null || this.presets.length >= MAX_PRESETS)) return { ok: false, error: 'That preset is gone.' };
        const others = this.presets.map((p) => (preset.shortcut && p.id !== preset.id && p.shortcut === preset.shortcut ? { ...p, shortcut: '' } : p));
        this.presets = i < 0 ? [...others.slice(0, at), preset, ...others.slice(at)] : others.map((p, k) => (k === i ? preset : p));
        this.registerShortcuts();
        this.keep();
        return { ok: true, preset };
    }

    remove(id) {
        const at = this.presets.findIndex((p) => p.id === id);
        if (at < 0) return { ok: false };
        const [preset] = this.presets.slice(at, at + 1);
        this.presets = this.presets.filter((p) => p.id !== id);
        this.registerShortcuts();
        this.keep();
        return { ok: true, preset, at };
    }

    /** Switch to a preset. A device it needs that isn't connected: nothing is changed, and the answer says which. */
    use(id, { loud = false } = {}) {
        return this.turn(async () => {
            const preset = this.presets.find((p) => p.id === id);
            if (!preset) return { ok: false, error: 'That preset is gone.' };
            const result = await this.change(preset).catch((e) => ({ ok: false, error: e.message }));
            this.onLog(result.ok ? `Sound: switched to "${preset.name}".` : `Sound: "${preset.name}" wasn't used. ${result.error}`);
            if (!result.ok) { if (loud) this.tell(`${preset.name} wasn’t used`, result.error); }
            else if (result.failed.length && loud) this.tell(preset.name, `Couldn’t move ${list(result.failed)}.`);
            return result;
        });
    }

    async change(preset) {
        const state = await this.helper.ask('state');
        const plan = planFor(preset, state, [...this.presets.flatMap((p) => p.apps), ...this.sentApps]);
        if (plan.missing) return { ok: false, error: `${list(plan.missing)} ${plan.missing.length > 1 ? 'aren’t' : 'isn’t'} connected. Nothing was changed.` };
        const before = { defaults: state.defaults, apps: [], waiting: this.waiting, used: this.used };
        const failed = [];
        const waiting = [];
        const running = new Set(state.running);
        try {
            // The apps first: one going to a device of its own is there before the default moves away under it.
            for (const t of plan.targets) {
                const app = state.apps.find((a) => a.exe === t.exe);
                if (!running.has(t.exe)) { waiting.push({ ...t, moved: false }); continue; }
                const was = { exe: t.exe, name: t.name, device: app && app.device ? named(app.device, '') : null, volume: app && t.volume !== null && app.volume >= 0 ? app.volume : null, moved: false };
                before.apps.push(was);
                // (Already there: left alone, so its sound doesn't skip.)
                if (app && app.device === (t.device && t.device.id)) { this.remember(t); continue; }
                const moved = await this.route(t);
                if (!moved) { failed.push(t.name); continue; }
                was.moved = true;
                // (One with no sound open isn't among the state's apps: where it went is known only now.)
                if (!app && moved.was) was.device = named(moved.was, '');
            }
            await this.helper.ask('defaults', plan.defaults);
        } catch (e) {
            await this.moveBack(before);
            await this.defaultsBack(before).catch(() => {});
            throw e;
        }
        this.before = before;
        this.used = { id: preset.id, was: lookOf(preset) };
        this.waiting = waiting;
        await this.setVolumes(plan.targets.filter((t) => t.volume !== null && running.has(t.exe)));
        this.keep();
        return { ok: true, failed, waiting: this.status.waiting };
    }

    /** Send an app to a device (null: the default). Null when Windows wouldn't, or it isn't open. */
    async route({ exe, name, device }) {
        try {
            const said = await this.helper.ask('route', { exe, device: device && device.id });
            if (!said.count) return null;
            this.remember({ exe, name, device });
            return said;
        } catch { return null; }
    }

    /** Set the apps' volumes, once Windows has moved them; one with no sound on its device yet waits for it. */
    async setVolumes(targets) {
        if (!targets.length) return;
        await this.wait(SETTLE_MS);
        const state = await this.helper.ask('state').catch(() => null);
        for (const t of targets) {
            await this.helper.ask('volume', { exe: t.exe, volume: t.volume }).catch(() => {});
            if (!state || !this.sounds(state, t)) this.waiting.push({ ...t, moved: true });
        }
    }

    /** Whether the app has its sound open on the device it was sent to. */
    sounds(state, { exe, device }) {
        const app = state.apps.find((a) => a.exe === exe);
        return !!app && app.on.includes(device ? device.id : state.defaults.multimedia);
    }

    /** Put Windows back as it was before the last switch. */
    undo() {
        return this.turn(async () => {
            const { before } = this;
            if (!before) return { ok: false, error: 'Nothing to undo.' };
            try {
                // (The defaults first: refused, nothing has changed and it can be tried again.)
                await this.defaultsBack(before);
                const failed = await this.moveBack(before);
                await this.volumesBack(before);
                this.before = null;
                this.used = before.used;
                this.waiting = before.waiting;
                this.onLog('Sound: put back as it was.');
                return { ok: true, failed };
            } catch (e) {
                return { ok: false, error: e.message };
            } finally {
                this.keep();
            }
        });
    }

    /** Answers the names of the apps that couldn't be moved back (closed since, say). */
    async moveBack(before) {
        const failed = [];
        for (const a of before.apps) if (a.moved && !(await this.route(a))) failed.push(a.name);
        return failed;
    }

    async defaultsBack(before) {
        const { devices } = await this.helper.ask('state');
        // (One unplugged since can't be the default again.)
        const back = Object.fromEntries(Object.entries(before.defaults).filter(([, id]) => id && devices.some((d) => d.id === id && d.connected)));
        await this.helper.ask('defaults', back);
    }

    async volumesBack(before) {
        const loud = before.apps.filter((a) => a.volume !== null);
        if (loud.length) await this.wait(SETTLE_MS);
        for (const a of loud) await this.helper.ask('volume', { exe: a.exe, volume: a.volume }).catch(() => {});
    }

    /** While apps are still to be moved, look every few seconds whether one has opened. Each is moved once: changed by hand after, it stays. */
    watch() {
        clearTimeout(this.timer);
        if (this.stopped || !this.awaited.length) return;
        this.timer = setTimeout(() => { this.turn(() => this.look()).catch(() => {}).then(() => this.watch()); }, this.awaited.some((w) => w.device || w.volume !== null) ? WATCH_MS : WATCH_SLOW_MS);
        if (this.timer.unref) this.timer.unref();
    }

    async look() {
        const state = await this.helper.ask('state');
        const running = new Set(state.running);
        const still = [];
        let changed = false;
        for (const w of this.awaited) {
            const app = state.apps.find((a) => a.exe === w.exe);
            const device = w.device && findDevice(state, w.device);
            if (!running.has(w.exe) || (w.device && !(device && device.connected))) { still.push(w); continue; }
            const to = { ...w, device: device && named(device.id, device.name) };
            if (!w.moved) {
                let was = app ? app.device : null;
                if (!app || was !== (device && device.id)) {
                    const said = await this.route(to);
                    if (!said) { still.push(w); continue; }
                    if (!app) was = said.was;
                    this.undoes(w, { device: was ? named(was, '') : null, moved: true });
                } else this.remember(to);
                changed = true;
                if (w.volume !== null) still.push({ ...to, moved: true });
            } else if (this.sounds(state, to)) {
                if (app.volume >= 0) this.undoes(w, { volume: app.volume });
                await this.helper.ask('volume', { exe: w.exe, volume: w.volume });
                changed = true;
            } else still.push(w);
        }
        if (changed) { this.waiting = still; this.keep(); }
    }

    /** An app moved after the switch: Undo puts it back too, as it was found. */
    undoes({ exe, name }, was) {
        if (!this.before) return;
        const kept = this.before.apps.find((a) => a.exe === exe);
        if (!kept) this.before.apps.push({ exe, name, device: null, volume: null, moved: false, ...was });
        else if ('volume' in was && kept.volume === null) kept.volume = was.volume;
    }

    /** Hold the presets' shortcuts, or let them go while the page records one: its keys must reach it, whatever is saved meanwhile. */
    holdShortcuts(on) {
        this.recording = !on;
        this.registerShortcuts();
        if (on) this.onChange(); // (which are taken may have changed)
    }

    registerShortcuts() {
        for (const accel of this.held) { try { this.shortcuts.unregister(accel); } catch { /* gone already */ } }
        this.held = [];
        if (this.recording) return;
        this.taken.clear();
        for (const p of this.presets) {
            if (!p.shortcut) continue;
            let ok = false;
            try { ok = this.shortcuts.register(p.shortcut, () => { this.use(p.id, { loud: true }); }); } catch { ok = false; }
            if (ok) this.held.push(p.shortcut);
            else this.taken.add(p.id);
        }
    }
}

/** What of a preset decides the sound: renaming one, or giving it a shortcut, leaves it in use. */
const lookOf = ({ output, calls, volumes, apps }) => JSON.stringify([output.id, calls && calls.id, volumes, apps.map((a) => [a.exe, a.device && a.device.id, volumes ? a.volume : null]).sort()]);

module.exports = { SoundPresets, SoundHelper, cleanPreset, cleanPresets, presetFromState, planFor, shortName, MAX_PRESETS };
