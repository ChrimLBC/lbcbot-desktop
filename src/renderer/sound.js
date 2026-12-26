/*
 * The Sound page (Windows only): presets of the default output, the device each app plays on and each app's volume. A row is a preset and
 * clicking it switches; its editor opens under it and saves as it's changed (the sound itself changes only on a switch). Main
 * (main/sound.js) keeps the presets and does the switching.
 */
/* global el, tplEl, iconButton, TPL_ICON */
import { prettyKeys, readKeys } from './keys.js';

const api = window.lbcbot.sound;
const SAVE_MS = 400;
const ICON = {
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    speaker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
};

/** { presets, inUse, waiting, taken } and, once read, `windows`: { devices, defaults, apps } (null when it couldn't be, and `error` says why). */
let data = { presets: [], inUse: null, waiting: [], taken: [], windows: null };
let editing = null; // { id, draft, node, timer }
let switching = null; // the preset being switched to
let refused = null; // { id, error }: why the last switch didn't happen
let note = null; // { text, bad, undo }
let listening = null; // the shortcut button recording
const rows = new Map();

const devices = () => (data.windows ? data.windows.devices : []);
/** Whether a preset's device is there now, as main finds it (findDevice). Unknown counts as there. */
function isHere(device) {
    if (!device || !data.windows) return true;
    const byId = devices().find((d) => d.id === device.id);
    const alike = devices().filter((d) => d.name === device.name);
    return byId ? byId.connected : alike.length === 1 && alike[0].connected;
}
const presetOf = (id) => data.presets.find((p) => p.id === id);

function summaryOf(p) {
    const at = new Map();
    for (const a of p.apps) if (a.device) at.set(a.device.short, [...(at.get(a.device.short) || []), a.name]);
    return [`Default: ${p.output.short}`, ...[...at].map(([device, names]) => `${device}: ${names.join(', ')}`)].join(' · ');
}

/* ---- Reading and changing --------------------------------------------------------------------------------------------------------- */

async function read() {
    const now = await api.get();
    // (A read that failed says so, and what was there last stays to pick from.)
    if (now) data = { ...now, windows: now.windows || data.windows };
    render();
    if (editing) refill();
}

async function use(id) {
    if (switching) return;
    const { name } = presetOf(id);
    switching = id;
    refused = null;
    note = null;
    render();
    await save();
    const result = await api.use(id);
    switching = null;
    if (!result.ok) refused = { id, error: result.error };
    else {
        const text = result.failed.length ? `Couldn’t move ${result.failed.join(', ')}. Everything else switched.` : `Switched to ${name}.`;
        note = { text, bad: result.failed.length > 0, undo: () => api.undo() };
    }
    await read();
}

async function capture() {
    await save();
    const made = await api.capture();
    note = made.ok ? null : { text: made.error, bad: true };
    await read();
    if (!made.ok) return;
    openEditor(made.id);
    const name = editing.node.querySelector('input');
    name.focus();
    name.select();
}

async function remove(id) {
    if (editing && editing.id === id) { clearTimeout(editing.timer); await save(); editing = null; }
    const gone = await api.remove(id);
    if (gone.ok) note = { text: `Deleted ${gone.preset.name}.`, undo: () => api.save(gone.preset, gone.at) };
    await read();
}

async function runUndo() {
    const { undo } = note;
    note = null;
    refused = null;
    const result = await undo();
    if (result && !result.ok) note = { text: result.error, bad: true, undo };
    else if (result && result.failed && result.failed.length) note = { text: `Couldn’t move ${result.failed.join(', ')} back. Everything else is.`, bad: true };
    await read();
}

/** Save the open editor's preset now, if it has changed. */
async function save() {
    if (!editing || !editing.timer) return;
    clearTimeout(editing.timer);
    editing.timer = null;
    const result = await api.save(editing.draft);
    if (!result.ok) note = { text: result.error, bad: true };
}

function changed(patch, ms = 0) {
    Object.assign(editing.draft, patch);
    clearTimeout(editing.timer);
    editing.timer = setTimeout(() => { save().then(render); }, ms);
}

/* ---- The rows --------------------------------------------------------------------------------------------------------------------- */

function makeRow(id) {
    const li = tplEl('li', 'snd-row');
    const head = tplEl('div', 'snd-row__head');
    const main = tplEl('button', 'snd-row__main');
    main.type = 'button';
    const mark = tplEl('span', 'snd-row__mark');
    const words = tplEl('span', 'snd-row__text');
    const name = tplEl('span', 'snd-row__name');
    const sub = tplEl('span', 'snd-row__sub');
    words.append(name, sub);
    const keys = tplEl('span', 'snd-row__keys');
    main.append(mark, words, keys);
    main.addEventListener('click', () => use(id));
    const edit = iconButton('icon-btn', 'Edit', ICON.edit);
    edit.addEventListener('click', () => (editing && editing.id === id ? closeEditor() : openEditor(id)));
    const bin = iconButton('icon-btn icon-btn--danger', 'Delete', ICON.trash);
    bin.addEventListener('click', () => remove(id));
    head.append(main, edit, bin);
    const why = tplEl('p', 'snd-row__why');
    why.setAttribute('role', 'status');
    li.append(head, why);
    return { li, main, mark, name, sub, keys, edit, bin, why };
}

function paintRow(row, p) {
    const inUse = data.inUse === p.id;
    const isOpen = !!editing && editing.id === p.id;
    const busy = switching === p.id;
    row.li.classList.toggle('is-used', inUse);
    row.li.classList.toggle('is-open', isOpen);
    row.mark.innerHTML = busy ? TPL_ICON.spin : inUse ? TPL_ICON.check : ICON.speaker;
    row.main.disabled = !!switching;
    row.main.title = inUse ? 'In use. Click to set it again.' : `Switch to ${p.name}`;
    row.main.setAttribute('aria-pressed', String(inUse));
    row.name.textContent = p.name;
    row.sub.textContent = summaryOf(p);
    row.sub.title = row.sub.textContent;
    const taken = p.shortcut && data.taken.includes(p.id);
    row.keys.hidden = !p.shortcut;
    row.keys.textContent = prettyKeys(p.shortcut);
    row.keys.classList.toggle('is-bad', !!taken);
    row.keys.title = taken ? 'Another app uses this shortcut' : '';
    row.edit.setAttribute('aria-expanded', String(isOpen));
    row.edit.setAttribute('aria-label', `Edit ${p.name}`);
    row.bin.setAttribute('aria-label', `Delete ${p.name}`);
    const away = [...new Set([p.output, p.calls, ...p.apps.map((a) => a.device)].filter((d) => !isHere(d)).map((d) => d.short))];
    const error = refused && refused.id === p.id ? refused.error : '';
    row.why.textContent = error
        || (away.length ? `${away.join(' and ')} not connected.` : '')
        || (inUse && data.waiting.length ? `${data.waiting.join(', ')} will move once open.` : '');
    row.why.classList.toggle('is-bad', !!error);
    row.why.hidden = !row.why.textContent;
    if (isOpen && editing.node.parentNode !== row.li) row.li.append(editing.node);
}

function render() {
    const list = el('snd-list');
    for (const [id, row] of rows) if (!presetOf(id)) { row.li.remove(); rows.delete(id); }
    data.presets.forEach((p, i) => {
        if (!rows.has(p.id)) rows.set(p.id, makeRow(p.id));
        const row = rows.get(p.id);
        paintRow(row, p);
        if (list.children[i] !== row.li) list.insertBefore(row.li, list.children[i] || null);
    });
    el('snd-empty').hidden = data.presets.length > 0;
    el('snd-save').hidden = data.presets.length === 0;
    el('snd-note').hidden = !note && !data.error;
    el('snd-note-text').textContent = note ? note.text : data.error || '';
    el('snd-note').classList.toggle('is-bad', note ? !!note.bad : !!data.error);
    el('snd-undo').hidden = !(note && note.undo);
}

/* ---- The editor ------------------------------------------------------------------------------------------------------------------- */

function openEditor(id) {
    closeEditor();
    const p = presetOf(id);
    if (!p) return;
    editing = { id, draft: structuredClone(p), node: tplEl('div', 'snd-edit'), lists: [], timer: null };
    drawEditor();
    render();
}

function closeEditor() {
    if (!editing) return;
    endListen();
    const { node } = editing;
    save().then(render);
    editing = null;
    node.remove();
    render();
}

function field(label, control, wide) {
    const wrap = tplEl('div', `plan__field${wide ? ' plan__field--wide' : ''}`);
    const head = tplEl('div', 'plan__label');
    const name = tplEl('label', null, label);
    control.id = `snd-${label.toLowerCase().replace(/\W+/g, '-')}`;
    name.htmlFor = control.id;
    head.append(name);
    wrap.append(head, control);
    return wrap;
}

function option(value, text, parent) {
    const node = tplEl('option', null, text);
    node.value = value;
    parent.append(node);
}

/** The devices to pick from, the connected ones first; `none`: what no device of its own is called here. */
function deviceSelect(chosen, none, onPick) {
    const select = tplEl('select');
    let picked = chosen;
    let all = [];
    select.addEventListener('change', () => {
        const d = all.find((x) => x.id === select.value);
        picked = d ? { id: d.id, name: d.name, short: d.short } : null;
        onPick(picked);
    });
    return windowsList(select, () => {
        all = devices().slice();
        if (picked && !all.some((d) => d.id === picked.id)) all.push({ ...picked, connected: false });
        // (Two with the same short name are told apart by their full ones.)
        const nameOf = (d) => (all.filter((x) => x.short === d.short).length > 1 ? d.name : d.short);
        select.textContent = '';
        if (none) option('', none, select);
        for (const d of all.filter((x) => x.connected)) option(d.id, nameOf(d), select);
        const away = all.filter((x) => !x.connected);
        if (away.length) {
            const group = tplEl('optgroup');
            group.label = 'Not connected';
            for (const d of away) option(d.id, nameOf(d), group);
            select.append(group);
        }
        select.value = picked ? picked.id : '';
    });
}

/** An app opened or headphones connected while the editor is open: in its lists at once. One in use (open, perhaps) waits until it's left. */
function refill() {
    for (const { list, fill } of editing.lists) {
        if (list === document.activeElement) list.addEventListener('blur', fill, { once: true });
        else fill();
    }
}

/** A dropdown whose choices come from Windows: `fill` draws them, now and at each refill. */
function windowsList(list, fill) {
    editing.lists.push({ list, fill });
    fill();
    return list;
}

function drawEditor() {
    const { draft, node } = editing;
    node.textContent = '';
    editing.lists = [];

    const name = tplEl('input');
    name.type = 'text';
    name.maxLength = 60;
    name.value = draft.name;
    name.addEventListener('input', () => changed({ name: name.value }, SAVE_MS));
    const keys = tplEl('button', 'snd-keys', prettyKeys(draft.shortcut) || 'None');
    keys.type = 'button';
    keys.title = 'Click, then press the keys. Backspace clears it.';
    keys.addEventListener('click', () => listen(keys));
    const grid = tplEl('div', 'plan__grid');
    grid.append(
        field('Name', name),
        field('Shortcut', keys),
        field('Default output', deviceSelect(draft.output, null, (output) => changed({ output }))),
        field('Calls', deviceSelect(draft.calls, 'Same as default', (calls) => changed({ calls }))),
    );

    const apps = tplEl('ul', `snd-apps${draft.volumes ? ' has-volumes' : ''}`);
    draft.apps.forEach((a) => apps.append(appRow(a)));
    const add = tplEl('select', 'snd-add');
    add.setAttribute('aria-label', 'Add an app');
    let others = [];
    windowsList(add, () => {
        others = (data.windows ? data.windows.apps : []).filter((a) => !draft.apps.some((x) => x.exe === a.exe));
        add.textContent = '';
        option('', others.length ? 'Add an app' : 'Open an app to add it', add);
        for (const a of others) option(a.exe, a.name, add);
        add.disabled = !others.length;
    });
    add.addEventListener('change', () => {
        const app = others.find((a) => a.exe === add.value);
        if (!app) return;
        const last = draft.apps[draft.apps.length - 1];
        draft.apps.push({ exe: app.exe, name: app.name, device: last ? last.device : null, volume: volumeNow(app.exe) });
        changed({});
        drawEditor();
        editing.node.querySelector('.snd-apps li:last-child select').focus();
    });

    const volumes = tplEl('input');
    volumes.type = 'checkbox';
    volumes.setAttribute('role', 'switch');
    volumes.id = 'snd-volumes';
    volumes.checked = draft.volumes;
    volumes.addEventListener('change', () => {
        for (const a of draft.apps) if (a.volume === null) a.volume = volumeNow(a.exe);
        changed({ volumes: volumes.checked });
        drawEditor();
        editing.node.querySelector('#snd-volumes').focus();
    });
    const label = tplEl('label', null, 'Set app volumes too');
    label.htmlFor = volumes.id;
    const toggle = tplEl('div', 'row snd-volumes');
    toggle.append(label, volumes);

    node.append(grid, tplEl('p', 'snd-title', 'Apps'), apps, add, tplEl('p', 'hint', 'Apps not listed use the default output.'), toggle);
    if (draft.volumes) node.append(tplEl('p', 'hint', 'If OBS records an app’s sound, turning it down here can turn it down on stream.'));
}

function volumeNow(exe) {
    const app = data.windows && data.windows.apps.find((a) => a.exe === exe);
    return app && app.volume >= 0 ? app.volume : 1;
}

function appRow(a) {
    const { draft } = editing;
    const li = tplEl('li', 'snd-app');
    const name = tplEl('span', 'snd-app__name', a.name);
    name.title = a.exe;
    const device = deviceSelect(a.device, 'Default', (picked) => { a.device = picked; changed({}); });
    device.setAttribute('aria-label', `Output for ${a.name}`);
    li.append(name, device);
    if (draft.volumes) {
        const wrap = tplEl('span', 'snd-app__volume');
        const slider = tplEl('input');
        Object.assign(slider, { type: 'range', min: '0', max: '100', value: String(Math.round(a.volume * 100)) });
        slider.setAttribute('aria-label', `Volume for ${a.name}`);
        const shown = tplEl('span', null, `${slider.value}%`);
        slider.addEventListener('input', () => { a.volume = slider.value / 100; shown.textContent = `${slider.value}%`; changed({}, SAVE_MS); });
        wrap.append(slider, shown);
        li.append(wrap);
    }
    const gone = iconButton('icon-btn', `Remove ${a.name}`, TPL_ICON.x);
    gone.addEventListener('click', () => {
        draft.apps.splice(draft.apps.indexOf(a), 1);
        changed({});
        drawEditor();
        editing.node.querySelector('.snd-add').focus();
    });
    li.append(gone);
    return li;
}

/* ---- The shortcut ----------------------------------------------------------------------------------------------------------------- */

function listen(button) {
    if (listening) { endListen(); return; }
    listening = button;
    button.classList.add('is-listening');
    button.textContent = 'Press keys';
    api.holdKeys(false);
}

function endListen() {
    if (!listening) return;
    listening.classList.remove('is-listening');
    listening.textContent = prettyKeys(editing.draft.shortcut) || 'None';
    listening = null;
    api.holdKeys(true);
}

function onKey(e) {
    if (!listening) return;
    e.preventDefault();
    e.stopPropagation();
    const { cancel, accel, hint } = readKeys(e);
    if (hint) { listening.textContent = hint; return; }
    if (!cancel) changed({ shortcut: accel });
    endListen();
}

/* ---- Starting --------------------------------------------------------------------------------------------------------------------- */

if (api) {
    el('snd-nav').hidden = false;
    el('snd-save').addEventListener('click', capture);
    el('snd-first').addEventListener('click', capture);
    el('snd-undo').addEventListener('click', runUndo);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', endListen);
    window.addEventListener('beforeunload', () => { save(); });
    document.addEventListener('click', (e) => { if (listening && !listening.contains(e.target)) endListen(); }, true);
    // Opened, or come back to: a device may have been connected, or an app opened, since.
    window.addEventListener('sound-pane', read);
    window.addEventListener('focus', () => { if (el('pane-sound').classList.contains('is-active')) read(); });
    api.onChange((status) => { data = { ...data, ...status }; render(); });
}
