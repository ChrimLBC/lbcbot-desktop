'use strict';

/* Renderer: status and settings only. It has no credential, no network access and no OBS or GreenSplit access —
   everything goes through the narrow bridge in src/preload/index.js. */

const el = (id) => document.getElementById(id);

const logEl = el('log');
const appendLog = (line) => {
    logEl.textContent += (logEl.textContent ? '\n' : '') + line;
    logEl.scrollTop = logEl.scrollHeight;
};

function setPill(node, on, onText, offText) {
    node.textContent = on ? onText : offText;
    node.className = `pill ${on ? 'pill--on' : 'pill--off'}`;
}

/**
 * Connection state, shown as a dot beside its pill in the sidebar.
 *
 * The pills live in the rail rather than in a pane so that connection state is readable from every
 * pane — the one piece of state that matters no matter what you are doing.
 */
function setStatus(name, on) {
    // LBCBot's line is the account chip (renderAccounts draws its dot and words).
    if (name === 'lbc') {
        lbcOnline = !!on;
        renderAccountChip();
        return;
    }
    // "Online / Offline" rather than "Connected / Not connected": the rail is 200px, and the longer words wrapped
    // the pill onto two lines, then (with "GreenSplit" as a label) pushed it past the rail's edge. The dot carries
    // the same meaning anyway, so the word only has to confirm it. The cards say "Connected" in full.
    setPill(el(`${name}-status`), on, 'Online', 'Offline');
    el(`${name}-dot`).className = `dot ${on ? 'dot--on' : 'dot--off'}`;

    /*
     * Mirror it onto the card that owns the action, where one exists.
     *
     * Here there is room for the full phrase, so it says "Not connected" rather than the rail's clipped
     * "Offline" — this is the line you read before deciding whether to press Connect.
     */
    const dot = el(`${name}-conn-dot`);
    const text = el(`${name}-conn-text`);
    if (dot && text) {
        dot.className = `dot ${on ? 'dot--on' : 'dot--off'}`;
        text.textContent = on ? 'Connected' : 'Not connected';
    }
}

/**
 * Sidebar navigation.
 *
 * Wired generically off `data-pane` so adding a section is one nav button and one `.pane` — nothing here needs
 * to learn its name. Settings isn't in the nav (2026-11-26): it opens from the account menu, and from the rail's OBS and
 * GreenSplit lines, the place each is fixed. Deliberately not persisted: a launch opens on Dashboards, the pane used
 * every stream, or on Settings while no account is connected yet (applyState).
 */
/*
 * The lists each pane shows come from the account, so they are re-read when the pane is opened — the startup read
 * can happen before this machine has finished connecting, answer empty, and (before this) stay empty all session:
 * "No templates yet" with three templates on the website.
 */
const PANE_REFRESH = {
    templates: () => refreshTemplates(),
    overlays: () => refreshOverlays(),
    dashboards: () => refreshDashboards(),
    // (sound.js, a module, listens.)
    sound: () => window.dispatchEvent(new Event('sound-pane')),
    settings: () => { refreshPlatforms(); setTimeout(maybeAutoOpenObsAdd); },
};

function showPane(name) {
    const pane = el(`pane-${name}`);
    if (!pane) return;
    if (PANE_REFRESH[name]) PANE_REFRESH[name]();
    document.querySelectorAll('.pane').forEach((node) => {
        node.classList.toggle('is-active', node === pane);
    });
    document.querySelectorAll('.nav__item, #acct-settings').forEach((node) => {
        node.classList.toggle('is-active', node.dataset.pane === name);
    });
}

function wireNav() {
    document.querySelectorAll('.nav [data-pane]').forEach((node) => {
        node.addEventListener('click', () => {
            showPane(node.dataset.pane);
            setMenuOpen(false);
        });
    });
}

/**
 * The update card's one line of text, plus whether a Restart button exists.
 *
 * <p>Every state says what it means for the user rather than naming the machinery. "unsupported" in particular
 * has to explain itself: on a mac it is a real limitation (updates need a signed build) and silently showing
 * nothing would read as a check that never finished.
 */
/** The last update status, for the Restart button's own line. */
let lastUpdateStatus = null;

/** The install is silent and the app is gone until it reopens (UPD-1): the line before it goes says so. */
const installingLine = (v) => `Installing ${v || 'the update'}. LBCBot reopens by itself.`;

function applyUpdateStatus(status) {
    if (!status) return;
    const line = el('update-status');
    const restart = el('restart-update');
    const download = el('download-update');
    const check = el('check-updates');

    if (status.currentVersion) {
        el('app-version').textContent = `v${status.currentVersion}`;
    }

    lastUpdateStatus = status;
    const ready = status.state === 'ready';
    const installing = status.state === 'installing';
    // Kept in its place while the install starts, so nothing shifts under the line.
    restart.hidden = !(ready || installing);
    restart.disabled = installing;
    // The Mac's notice (notify-only: an unsigned Mac can't install its own updates): the newer version's download, in the browser.
    download.hidden = status.state !== 'available';
    // Nothing left to check for once an update is downloaded — the next step is the restart.
    check.disabled = ready || installing || status.state === 'checking' || status.state === 'downloading'
        || status.state === 'unsupported';

    switch (status.state) {
        case 'checking':
            line.textContent = 'Checking for updates…';
            break;
        case 'current':
            line.textContent = 'You are on the latest version.';
            break;
        case 'downloading':
            line.textContent = `Downloading ${status.version || 'the update'}… ${status.percent || 0}%`;
            break;
        case 'ready':
            // Installed when LBCBot next opens (never as it closes: UPD-1), unless that was tried once for this version.
            line.textContent = status.atLaunch
                ? `Version ${status.version} is ready. It installs the next time LBCBot opens, or now with Restart to update.`
                : `Version ${status.version} is ready. Restart to update installs it.`;
            break;
        case 'installing':
            line.textContent = installingLine(status.version);
            break;
        case 'available':
            line.textContent = status.kind === 'deb'
                ? `Version ${status.version} is out. Download it, quit LBCBot, then open it and choose Install.`
                : `Version ${status.version} is out. Download it, then replace LBCBot in Applications.`;
            break;
        case 'unsupported':
            line.textContent = status.reason || 'Automatic updates are not available here.';
            break;
        case 'error':
            line.textContent = status.error || "Couldn't check for updates. Try again later.";
            break;
        default:
            line.textContent = '';
    }
}

/* ------------------------------------------------------------------ OBS */

/*
 * The OBS card: one row per connection (2026-11-26, HANDOFF-obs-multi). A row is its state dot, its name (rename in
 * place), the address small beside it, and under it the one
 * thing that row needs now: the stream line (Start, Stop with Undo) while connected, a password field while OBS wants
 * one, Connect after a Disconnect. Everything else is in its ⋯ menu.
 *
 * Adding is one panel that scans the moment it opens. A found PC is added with one click, or, when its OBS has a
 * password, a field opens in place on that row. A wrong password shows under the field and the row stays open.
 */

const OBS_STATE_TEXT = {
    connecting: 'Connecting…',
    retrying: 'Waiting for OBS…',
    'bad-password': 'Wrong password',
    'needs-password': 'Needs password',
    off: 'Disconnected',
};
const OBS_ICON = {
    more: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>',
    rename: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>',
    power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>',
    remove: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    start: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"/></svg>',
    stop: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
};
/** Seconds of Undo before a Stop or a Remove is sent: ending a stream by a stray click can't be taken back. */
const STOP_UNDO_SECONDS = 5;

const obs = {
    known: false, // a status has arrived (until then the list isn't "empty", just not read yet)
    conns: [],
    stops: new Map(), // id -> { left, timer } while a Stop waits out its Undo
    removing: new Map(), // id -> { left, timer, name } while a Remove waits out its Undo
    busy: new Set(), // ids with a Start, Stop or Connect on its way
    rowMsg: new Map(), // id -> an error for that row (a Start that failed)
    drafts: new Map(), // id -> a password being typed into that row, kept across redraws
    renaming: null,
    renameDraft: null, // what's typed in the rename field, kept across redraws
    renameSelect: false, // select the name once, when a rename starts
    redrawing: false,
    ticker: null,
    // The add panel.
    panel: false,
    autoOpened: false,
    scanning: false,
    found: null, // the last scan's rows, or null before one
    expanded: null, // the host whose password field is open
    adding: null, // the host (or 'typed') being added now
    foundMsg: null, // { host, text } under that row's field
    menuFor: null,
};

function obsConn(id) {
    return obs.conns.find((c) => c.id === id) || null;
}

function svgButton(className, title, icon) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = icon;
    return button;
}

function formatUptime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

const STREAM_PILL = {
    reconnecting: ['Reconnecting', 'pill--warn', 'OBS lost the stream server and is trying again.'],
    starting: ['Starting…', 'pill--warn', ''],
    stopping: ['Ending…', 'pill--warn', ''],
    off: ['Not live', 'pill--off', ''],
};

function livePillText(stream) {
    return stream.startedAt != null ? `Live ${formatUptime(Date.now() - stream.startedAt)}` : 'Live';
}

/** The row's second line while connected: what the stream is doing, and the one action that fits it. */
function streamLine(conn) {
    const line = document.createElement('div');
    line.className = 'obs-row__body obs-stream';
    const stream = conn.stream || { state: 'off' };
    const stop = obs.stops.get(conn.id);
    let [text, tone, hint] = STREAM_PILL[stream.state] || STREAM_PILL.off;
    const pill = document.createElement('span');
    if (stream.state === 'live') {
        text = livePillText(stream);
        tone = 'pill--live';
        if (stream.startedAt != null) pill.dataset.started = String(stream.startedAt);
    }
    if (stop) hint = `Ending in ${stop.left} s`;
    if (obs.rowMsg.get(conn.id)) hint = obs.rowMsg.get(conn.id).text;
    pill.className = `pill ${tone}`;
    pill.textContent = text;
    const note = document.createElement('span');
    note.className = `obs-stream__note${obs.rowMsg.get(conn.id) ? ' hint--bad' : ''}`;
    note.textContent = hint;
    line.append(pill, note);

    const streaming = ['live', 'reconnecting', 'starting'].includes(stream.state);
    const busy = obs.busy.has(conn.id);
    if (stop) {
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.className = 'obs-undo';
        undo.textContent = 'Undo';
        undo.dataset.focusKey = `undo:${conn.id}`;
        undo.addEventListener('click', () => {
            cancelObsStop(conn.id);
            renderObs();
            focusKey(`stop:${conn.id}`);
        });
        line.appendChild(undo);
    } else if (streaming) {
        const stopBtn = svgButton('icon-btn icon-btn--danger', 'Stop streaming', OBS_ICON.stop);
        stopBtn.dataset.focusKey = `stop:${conn.id}`;
        stopBtn.disabled = busy;
        stopBtn.addEventListener('click', () => startObsStop(conn.id));
        line.appendChild(stopBtn);
    } else if (stream.state !== 'stopping') {
        const go = svgButton('icon-btn obs-stream__go', 'Start streaming', OBS_ICON.start);
        go.dataset.focusKey = `start:${conn.id}`;
        go.disabled = busy;
        go.addEventListener('click', () => setObsStreaming(conn.id, true));
        line.appendChild(go);
    }
    return line;
}

/** The row's second line while OBS wants a password: the field, in place, with the problem under it. */
function passwordLine(conn) {
    const form = document.createElement('form');
    form.className = 'obs-row__body obs-pw';
    form.autocomplete = 'off';
    const input = document.createElement('input');
    input.type = 'password';
    input.placeholder = 'OBS WebSocket password';
    input.setAttribute('aria-label', `Password for ${conn.displayName}`);
    input.value = obs.drafts.get(conn.id) || '';
    input.dataset.focusKey = `pw:${conn.id}`;
    input.addEventListener('input', () => obs.drafts.set(conn.id, input.value));
    const go = document.createElement('button');
    go.type = 'submit';
    go.className = 'primary';
    go.textContent = 'Connect';
    go.disabled = obs.busy.has(conn.id);
    form.append(input, go);
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!input.value) {
            input.focus();
            return;
        }
        obs.busy.add(conn.id);
        renderObs();
        try {
            const result = await window.lbcbot.connectObs(conn.id, input.value);
            if (result && result.ok) obs.drafts.delete(conn.id);
        } finally {
            obs.busy.delete(conn.id);
            renderObs();
            if (obsConn(conn.id) && obsConn(conn.id).state === 'bad-password') focusKey(`pw:${conn.id}`, true);
        }
    });
    const msg = document.createElement('p');
    msg.className = 'hint obs-pw__msg';
    msg.textContent = 'It\'s in OBS on that PC, under Tools → WebSocket Server Settings.';
    form.appendChild(msg);
    return form;
}

function rowHead(conn) {
    const head = document.createElement('div');
    head.className = 'obs-row__head';
    const on = conn.state === 'connected';
    const bad = conn.state === 'bad-password' || conn.state === 'needs-password';
    const dot = document.createElement('span');
    dot.className = `dot ${on ? 'dot--on' : bad ? 'dot--bad' : conn.state === 'retrying' || conn.state === 'connecting' ? 'dot--wait' : 'dot--off'}`;
    head.appendChild(dot);

    if (obs.renaming === conn.id) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'obs-rename';
        input.maxLength = 40;
        input.spellcheck = false;
        input.value = obs.renameDraft != null ? obs.renameDraft : conn.displayName;
        input.addEventListener('input', () => { obs.renameDraft = input.value; });
        input.setAttribute('aria-label', 'Name for this OBS');
        input.dataset.focusKey = `rename:${conn.id}`;
        let done = false;
        const finish = async (save) => {
            if (done) return;
            done = true;
            obs.renaming = null;
            obs.renameDraft = null;
            const name = input.value.trim();
            if (save && name !== conn.displayName) {
                // An empty name, or "This PC" on this PC, goes back to the default.
                const next = conn.local && name === 'This PC' ? '' : name;
                conn.name = next;
                conn.displayName = next || (conn.local ? 'This PC' : conn.host);
                renderObs();
                await window.lbcbot.renameObs(conn.id, next);
            } else {
                renderObs();
            }
        };
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') finish(true);
            if (event.key === 'Escape') { event.stopPropagation(); finish(false); }
        });
        // A redraw replaces the field (status pushes, countdown ticks): that isn't the user leaving it.
        input.addEventListener('blur', () => { if (!obs.redrawing) finish(true); });
        head.appendChild(input);
    } else {
        const name = document.createElement('span');
        name.className = 'obs-row__name';
        name.title = 'Double-click to rename';
        name.textContent = conn.displayName;
        // The address beside a name, small; never beside "This PC" (127.0.0.1 tells nobody anything).
        if (!conn.local && conn.displayName !== conn.host) {
            const small = document.createElement('small');
            small.textContent = conn.host;
            name.appendChild(small);
        }
        name.addEventListener('dblclick', () => startObsRename(conn.id));
        head.appendChild(name);
    }

    if (!on) {
        const state = document.createElement('span');
        state.className = `obs-row__state${bad ? ' obs-row__state--bad' : ''}`;
        state.textContent = OBS_STATE_TEXT[conn.state] || 'Disconnected';
        head.appendChild(state);
    }
    const more = svgButton('icon-btn obs-more', 'More', OBS_ICON.more);
    more.dataset.focusKey = `more:${conn.id}`;
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', String(obs.menuFor === conn.id));
    more.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleObsMenu(conn.id, more);
    });
    head.appendChild(more);
    return head;
}

function obsRow(conn) {
    const li = document.createElement('li');
    li.dataset.id = conn.id;
    const removing = obs.removing.get(conn.id);
    if (removing) {
        li.className = 'obs-row obs-row--gone';
        const text = document.createElement('span');
        text.className = 'obs-row__gone';
        text.textContent = `Removed ${removing.name}`;
        const left = document.createElement('span');
        left.className = 'obs-row__left';
        left.textContent = `${removing.left} s`;
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.className = 'obs-undo';
        undo.textContent = 'Undo';
        undo.dataset.focusKey = `unremove:${conn.id}`;
        undo.addEventListener('click', () => {
            cancelObsRemove(conn.id);
            renderObs();
            focusKey(`more:${conn.id}`);
        });
        li.append(text, left, undo);
        return li;
    }
    li.className = 'obs-row';
    li.appendChild(rowHead(conn));
    if (conn.state === 'connected') {
        li.appendChild(streamLine(conn));
    } else if (conn.state === 'needs-password' || conn.state === 'bad-password') {
        li.appendChild(passwordLine(conn));
    } else if (conn.state === 'retrying' && conn.error) {
        const why = document.createElement('p');
        why.className = 'hint obs-row__why';
        why.textContent = conn.error;
        li.appendChild(why);
    } else if (conn.state === 'off') {
        const body = document.createElement('div');
        body.className = 'obs-row__body';
        const go = document.createElement('button');
        go.type = 'button';
        go.textContent = 'Connect';
        go.disabled = obs.busy.has(conn.id);
        go.dataset.focusKey = `connect:${conn.id}`;
        go.addEventListener('click', () => connectObsRow(conn.id));
        body.appendChild(go);
        li.appendChild(body);
    }
    return li;
}

/** Restore focus to the control with this key after a redraw (the row's DOM is rebuilt). */
function focusKey(key, select = false) {
    const node = document.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
    if (node) {
        node.focus();
        if (select && node.select) node.select();
    }
}

/** A text field's caret and selection, to put back on the field that replaces it after a redraw. */
function caretOf(node) {
    if (!node || !node.dataset || !node.dataset.focusKey) return null;
    try {
        return { key: node.dataset.focusKey, start: node.selectionStart, end: node.selectionEnd, dir: node.selectionDirection };
    } catch (error) {
        return null; // not a text field
    }
}

function restoreCaret(caret) {
    const node = document.activeElement;
    if (!caret || caret.start == null || !node || !node.dataset || node.dataset.focusKey !== caret.key) return;
    try {
        node.setSelectionRange(caret.start, caret.end, caret.dir || 'none');
    } catch (error) {
        // not a text field
    }
}

function renderObs() {
    const active = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.focusKey : null;
    const caret = caretOf(document.activeElement);
    const list = el('obs-list');
    obs.redrawing = true;
    try {
        list.replaceChildren(...obs.conns.map(obsRow));
    } finally {
        obs.redrawing = false;
    }
    el('obs-empty').hidden = !obs.known || obs.conns.length > 0;
    el('obs-add').hidden = obs.panel;
    renderObsPanel();
    if (active) focusKey(active);
    if (obs.renaming) {
        focusKey(`rename:${obs.renaming}`, obs.renameSelect);
        if (!obs.renameSelect) restoreCaret(caret);
        obs.renameSelect = false;
    } else if (active) {
        restoreCaret(caret);
    }
    tickObs();
}

/** A 1 s tick only while an uptime or a countdown is on screen. */
function tickObs() {
    const counting = obs.conns.some((c) => c.state === 'connected' && c.stream && c.stream.state === 'live' && c.stream.startedAt != null);
    if (counting && !obs.ticker) {
        obs.ticker = setInterval(() => {
            document.querySelectorAll('#obs-list [data-started]').forEach((pill) => {
                pill.textContent = `Live ${formatUptime(Date.now() - Number(pill.dataset.started))}`;
            });
        }, 1000);
    } else if (!counting && obs.ticker) {
        clearInterval(obs.ticker);
        obs.ticker = null;
    }
}

function applyObsStatus(status) {
    if (!status || !Array.isArray(status.connections)) return;
    const first = !obs.known;
    obs.known = true;
    // A Start or Stop's error stays through the in-between pushes (starting, then back to off) and goes once that OBS
    // settles somewhere else: started or stopped from OBS itself, or dropped.
    for (const next of status.connections) {
        const msg = obs.rowMsg.get(next.id);
        const stream = next.stream && next.stream.state;
        if (msg && (next.state !== 'connected' || ((stream === 'live' || stream === 'off') && stream !== msg.from))) {
            obs.rowMsg.delete(next.id);
        }
    }
    obs.conns = status.connections;
    // A stop or a remove waiting on a connection that has gone (or dropped) has nothing to act on.
    for (const id of [...obs.stops.keys()]) {
        const conn = obsConn(id);
        if (!conn || conn.state !== 'connected') cancelObsStop(id);
    }
    for (const id of [...obs.removing.keys()]) {
        if (!obsConn(id)) cancelObsRemove(id);
    }
    if (obs.menuFor && !obsConn(obs.menuFor)) closeObsMenu();
    if (first) maybeAutoOpenObsAdd();
    renderObs();
}

function startObsRename(id) {
    closeObsMenu();
    obs.renaming = id;
    obs.renameDraft = null;
    obs.renameSelect = true;
    renderObs();
}

async function connectObsRow(id) {
    obs.busy.add(id);
    renderObs();
    try {
        await window.lbcbot.connectObs(id);
    } finally {
        obs.busy.delete(id);
        renderObs();
    }
}

async function setObsStreaming(id, on) {
    obs.busy.add(id);
    obs.rowMsg.delete(id);
    renderObs();
    try {
        const result = await window.lbcbot.setStreaming(id, on);
        if (result && !result.ok) obs.rowMsg.set(id, { text: result.error, from: on ? 'off' : 'live' });
    } finally {
        obs.busy.delete(id);
        renderObs();
    }
}

/** Stop waits STOP_UNDO_SECONDS with Undo in place of the Stop button, then sends. */
function startObsStop(id) {
    cancelObsStop(id);
    const stop = { left: STOP_UNDO_SECONDS, timer: null };
    stop.timer = setInterval(() => {
        stop.left -= 1;
        if (stop.left <= 0) {
            cancelObsStop(id);
            setObsStreaming(id, false);
        } else {
            renderObs();
        }
    }, 1000);
    obs.stops.set(id, stop);
    renderObs();
    focusKey(`undo:${id}`);
}

function cancelObsStop(id) {
    const stop = obs.stops.get(id);
    if (stop) clearInterval(stop.timer);
    obs.stops.delete(id);
}

/** Remove: the row turns into "Removed … Undo" for STOP_UNDO_SECONDS, and only then is it forgotten. */
function startObsRemove(id) {
    closeObsMenu();
    const conn = obsConn(id);
    if (!conn) return;
    cancelObsStop(id);
    const removing = { left: STOP_UNDO_SECONDS, timer: null, name: conn.displayName };
    removing.timer = setInterval(async () => {
        removing.left -= 1;
        if (removing.left <= 0) {
            cancelObsRemove(id);
            obs.conns = obs.conns.filter((c) => c.id !== id); // gone at once; the status that follows agrees
            renderObs();
            await window.lbcbot.removeObs(id);
        } else {
            renderObs();
        }
    }, 1000);
    obs.removing.set(id, removing);
    renderObs();
    focusKey(`unremove:${id}`);
}

function cancelObsRemove(id) {
    const removing = obs.removing.get(id);
    if (removing) clearInterval(removing.timer);
    obs.removing.delete(id);
}

/* ---- the ⋯ menu */

function menuItem(icon, text, onClick, danger) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `plan__menuitem${danger ? ' obs-menu__danger' : ''}`;
    item.setAttribute('role', 'menuitem');
    item.innerHTML = icon;
    item.appendChild(document.createTextNode(text));
    item.addEventListener('click', (event) => {
        event.stopPropagation();
        closeObsMenu();
        onClick();
    });
    return item;
}

function toggleObsMenu(id, anchor) {
    if (obs.menuFor === id) {
        closeObsMenu();
        return;
    }
    const conn = obsConn(id);
    if (!conn) return;
    const menu = el('obs-menu');
    const items = [menuItem(OBS_ICON.rename, 'Rename', () => startObsRename(id))];
    // The order is the user's own; the first is where a trigger's OBS action goes (one with no OBS named).
    const index = obs.conns.findIndex((c) => c.id === id);
    const move = (delta) => async () => {
        const list = [...obs.conns];
        const from = list.findIndex((c) => c.id === id); // again: the list may have changed while the menu was open
        const to = from + delta;
        if (from < 0 || to < 0 || to >= list.length) return;
        [list[from], list[to]] = [list[to], list[from]];
        obs.conns = list;
        renderObs();
        await window.lbcbot.moveObs(id, delta);
    };
    if (index > 0) items.push(menuItem(OBS_ICON.up, 'Move up', move(-1)));
    if (index >= 0 && index < obs.conns.length - 1) items.push(menuItem(OBS_ICON.down, 'Move down', move(1)));
    const idle = ['off', 'bad-password', 'needs-password'].includes(conn.state);
    items.push(idle
        ? menuItem(OBS_ICON.power, 'Connect', () => connectObsRow(id))
        : menuItem(OBS_ICON.power, 'Disconnect', () => window.lbcbot.disconnectObs(id)));
    items.push(menuItem(OBS_ICON.remove, 'Remove', () => startObsRemove(id), true));
    menu.replaceChildren(...items);
    // Under the ⋯, its right edge on the button's, inside the card.
    const card = el('obs-card').getBoundingClientRect();
    const at = anchor.getBoundingClientRect();
    menu.style.top = `${at.bottom - card.top + 4}px`;
    menu.style.right = `${card.right - at.right}px`;
    menu.hidden = false;
    obs.menuFor = id;
    anchor.setAttribute('aria-expanded', 'true');
    menu.querySelector('button').focus();
}

function closeObsMenu() {
    if (!obs.menuFor) return;
    const id = obs.menuFor;
    obs.menuFor = null;
    el('obs-menu').hidden = true;
    const more = document.querySelector(`[data-focus-key="more:${CSS.escape(id)}"]`);
    if (more) more.setAttribute('aria-expanded', 'false');
}

/* ---- the add panel */

/** A found PC already in the list: the same address, or this PC under any of its addresses. */
function obsAdded(row) {
    return obs.conns.some((c) => c.url === row.url || (row.local && c.local && c.url.split(':').pop() === row.url.split(':').pop()));
}

function foundRowLabel(row) {
    const known = obs.conns.find((c) => c.url === row.url);
    if (known && known.name) return { name: known.name, meta: row.host };
    if (row.local) return { name: 'This PC', meta: '' };
    return row.name ? { name: row.name, meta: row.host } : { name: row.host, meta: '' };
}

function renderObsPanel() {
    const panel = el('obs-addpanel');
    panel.hidden = !obs.panel;
    if (!obs.panel) return;
    el('obs-rescan').disabled = obs.scanning;
    el('obs-rescan').classList.toggle('is-spinning', obs.scanning);
    const list = el('obs-found');
    const rows = [];
    if (obs.scanning && !obs.found) {
        const li = document.createElement('li');
        li.className = 'obs-found__empty';
        li.innerHTML = '<span class="plan__spin" aria-hidden="true"></span>';
        li.appendChild(document.createTextNode('Looking for OBS on your network…'));
        rows.push(li);
    } else if (obs.found && !obs.found.length) {
        const li = document.createElement('li');
        li.className = 'obs-found__empty';
        li.textContent = 'No OBS found on your network.';
        rows.push(li);
    }
    (obs.found || []).forEach((row) => rows.push(foundRow(row)));
    list.replaceChildren(...rows);
}

function foundRow(row) {
    const li = document.createElement('li');
    const added = obsAdded(row);
    const open = obs.expanded === row.host && !added;
    const adding = obs.adding === row.host;
    li.className = `obs-found__row${added ? ' is-added' : ''}${open ? ' is-open' : ''}`;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'obs-found__main';
    main.disabled = added || adding;
    main.dataset.focusKey = `found:${row.host}`;
    const { name, meta } = foundRowLabel(row);
    const nameEl = document.createElement('span');
    nameEl.className = 'obs-found__name';
    nameEl.textContent = name;
    if (meta) {
        const small = document.createElement('small');
        small.textContent = meta;
        nameEl.appendChild(small);
    }
    main.appendChild(nameEl);
    const tag = document.createElement('span');
    tag.className = 'obs-found__tag';
    if (added) {
        tag.innerHTML = OBS_ICON.check;
        tag.appendChild(document.createTextNode('Added'));
    } else if (adding) {
        tag.innerHTML = '<span class="plan__spin" aria-hidden="true"></span>';
        tag.appendChild(document.createTextNode('Connecting…'));
    } else if (row.authRequired) {
        tag.innerHTML = OBS_ICON.lock;
        tag.appendChild(document.createTextNode('Needs password'));
    }
    main.appendChild(tag);
    if (!added && !adding) {
        const go = document.createElement('span');
        go.className = 'obs-found__go';
        go.innerHTML = OBS_ICON.chevron;
        main.appendChild(go);
    }
    main.title = added ? 'Already added' : row.authRequired ? 'Enter its password to add it' : 'Add this OBS';
    main.addEventListener('click', () => {
        if (row.authRequired) {
            obs.expanded = open ? null : row.host;
            obs.foundMsg = null;
            renderObsPanel();
            if (!open) focusKey(`foundpw:${row.host}`);
        } else {
            addFoundObs(row, '');
        }
    });
    li.appendChild(main);

    if (!open && obs.foundMsg && obs.foundMsg.host === row.host) {
        // Couldn't reach it (no password involved): the reason under the row, no password field.
        const msg = document.createElement('p');
        msg.className = 'hint hint--bad obs-found__msg obs-found__why';
        msg.textContent = obs.foundMsg.text;
        li.appendChild(msg);
    }
    if (open) {
        const form = document.createElement('form');
        form.className = 'obs-found__pw';
        form.autocomplete = 'off';
        const input = document.createElement('input');
        input.type = 'password';
        input.placeholder = 'OBS WebSocket password';
        input.setAttribute('aria-label', `Password for ${name}`);
        input.dataset.focusKey = `foundpw:${row.host}`;
        input.value = obs.drafts.get(`found:${row.host}`) || '';
        input.addEventListener('input', () => {
            obs.drafts.set(`found:${row.host}`, input.value);
        });
        const go = document.createElement('button');
        go.type = 'submit';
        go.className = 'primary';
        go.textContent = 'Connect';
        go.disabled = adding;
        form.append(input, go);
        const msg = document.createElement('p');
        const bad = obs.foundMsg && obs.foundMsg.host === row.host;
        msg.className = `hint obs-found__msg${bad ? ' hint--bad' : ''}`;
        msg.textContent = bad ? obs.foundMsg.text : 'It\'s in OBS on that PC, under Tools → WebSocket Server Settings.';
        form.appendChild(msg);
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            if (!input.value) {
                input.focus();
                return;
            }
            addFoundObs(row, input.value);
        });
        li.appendChild(form);
    }
    return li;
}

async function addFoundObs(row, password) {
    if (obs.adding) return;
    obs.adding = row.host;
    obs.foundMsg = null;
    renderObsPanel();
    let result = null;
    try {
        result = await window.lbcbot.addObs({ host: row.host, password });
    } finally {
        obs.adding = null;
    }
    if (result && result.ok) {
        obs.drafts.delete(`found:${row.host}`);
        closeObsAdd();
        return;
    }
    if (result && (result.needsPassword || result.badPassword)) {
        // The scan said no password, or the one typed was wrong: the field opens (or stays open) with why.
        row.authRequired = true;
        obs.expanded = row.host;
    }
    obs.foundMsg = { host: row.host, text: (result && result.error) || 'Could not connect.' };
    renderObsPanel();
    focusKey(obs.expanded === row.host ? `foundpw:${row.host}` : `found:${row.host}`, obs.expanded === row.host);
}

async function scanObs() {
    if (obs.scanning) return;
    obs.scanning = true;
    renderObsPanel();
    try {
        obs.found = await window.lbcbot.findObs();
    } finally {
        obs.scanning = false;
        renderObsPanel();
    }
}

function openObsAdd() {
    closeObsMenu();
    obs.panel = true;
    obs.expanded = null;
    obs.foundMsg = null;
    renderObs();
    scanObs();
}

function closeObsAdd() {
    obs.panel = false;
    obs.expanded = null;
    obs.foundMsg = null;
    el('obs-typed').hidden = true;
    el('obs-typed-open').hidden = false;
    el('obs-typed-msg').textContent = '';
    el('obs-typed-password').value = '';
    renderObs();
    if (!el('obs-add').hidden) el('obs-add').focus();
}

/** With nothing set up, opening Settings opens the add panel (and its scan) by itself: adding is all there is to do. */
function maybeAutoOpenObsAdd() {
    if (obs.autoOpened || !obs.known || obs.conns.length || !el('pane-settings').classList.contains('is-active')) return;
    obs.autoOpened = true;
    openObsAdd();
}

async function addTypedObs(event) {
    event.preventDefault();
    const address = el('obs-typed-address').value.trim();
    const msg = el('obs-typed-msg');
    if (!address) {
        el('obs-typed-address').focus();
        return;
    }
    if (obs.adding) return;
    obs.adding = 'typed';
    el('obs-typed-go').disabled = true;
    msg.className = 'hint obs-typed__msg';
    msg.textContent = 'Connecting…';
    let result = null;
    try {
        result = await window.lbcbot.addObs({ address, password: el('obs-typed-password').value });
    } finally {
        obs.adding = null;
        el('obs-typed-go').disabled = false;
    }
    if (result && result.ok) {
        el('obs-typed-address').value = '';
        closeObsAdd();
        return;
    }
    msg.className = 'hint obs-typed__msg hint--bad';
    msg.textContent = (result && result.error) || 'Could not connect.';
    el(result && (result.needsPassword || result.badPassword) ? 'obs-typed-password' : 'obs-typed-address').focus();
}

function wireObs() {
    el('obs-add').addEventListener('click', openObsAdd);
    el('obs-addclose').addEventListener('click', closeObsAdd);
    el('obs-rescan').addEventListener('click', scanObs);
    el('obs-typed-open').addEventListener('click', () => {
        el('obs-typed-open').hidden = true;
        el('obs-typed').hidden = false;
        el('obs-typed-address').focus();
    });
    el('obs-typed').addEventListener('submit', addTypedObs);
    el('obs-typed-address').addEventListener('input', () => { el('obs-typed-msg').textContent = ''; });
    document.addEventListener('click', (event) => {
        if (obs.menuFor && !el('obs-menu').contains(event.target)) closeObsMenu();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (obs.menuFor) {
            const id = obs.menuFor;
            closeObsMenu();
            focusKey(`more:${id}`);
        } else if (obs.panel && el('obs-addpanel').contains(document.activeElement)) {
            closeObsAdd();
        }
    });
}

/* ------------------------------------------------------------------ GreenSplit */

const GS_HINT = 'In GreenSplit: WebSocket Server → Enable, then Copy Connection URL.';
const GS_STATE_TEXT = {
    connecting: 'Connecting…',
    'bad-token': 'Wrong access token',
    unreachable: 'GreenSplit isn\'t running',
    'bad-address': 'Can\'t use that address',
    off: 'Not connected',
};

/** The card's hint line doubles as its error line, so an error appears where the URL went in and nothing shifts. */
function setGreenSplitHint(error) {
    const hint = el('gs-hint');
    hint.textContent = error || GS_HINT;
    hint.className = `hint${error ? ' hint--bad' : ''}`;
}

/**
 * GreenSplit's state on its card, in the sidebar and in Settings.
 *
 * Nothing about GreenSplit shows outside its own card until it is set up — most streamers never run a speedrun timer,
 * and an "Offline" pill for something you never asked for reads as something broken.
 */
function applyGreenSplitStatus(status) {
    if (!status) return;
    const on = status.state === 'connected';
    let text = GS_STATE_TEXT[status.state] || 'Not connected';
    if (!status.configured) text = 'Not set up';
    else if (on) text = status.appVersion ? `Connected · GreenSplit ${status.appVersion}` : 'Connected';

    const bad = status.state === 'bad-token' || status.state === 'bad-address';
    el('gs-conn-dot').className = `dot ${on ? 'dot--on' : bad ? 'dot--bad' : 'dot--off'}`;
    el('gs-conn-text').textContent = text;

    el('gs-statusline').hidden = !status.configured;
    setPill(el('gs-status'), on, 'Online', 'Offline');
    el('gs-dot').className = `dot ${on ? 'dot--on' : 'dot--off'}`;

    // Connect only when nothing is trying: while it waits for GreenSplit to open it is already retrying on its own
    // (and a pasted URL applies itself). Disconnect whenever it is on, including while it waits.
    el('gs-connect').hidden = !['off', 'bad-token', 'bad-address'].includes(status.state);
    el('gs-disconnect').hidden = status.state === 'off' || status.state === 'bad-address';
    el('gs-forget').hidden = !status.configured;
    el('gs-control').hidden = !(on && status.controlAvailable === false);
    // What is saved, token masked, so an empty field still says it is set up — like the OBS password.
    el('gs-url').placeholder = status.configured && status.url
        ? `${status.url}?token=••••••••`
        : 'paste from GreenSplit';

    el('gs-forward-row').hidden = !status.configured;
    el('gs-auto-row').hidden = !status.configured;
}

async function connectGreenSplit() {
    const pasted = el('gs-url').value.trim();
    const result = await window.lbcbot.connectGreenSplit(pasted || null);
    if (result && result.ok === false) {
        setGreenSplitHint(result.error);
        return;
    }
    el('gs-url').value = '';
    setGreenSplitHint(null);
}

let wasConnected = false;
let statedOnce = false;

/* ------------------------------------------------------------------ LBCBot accounts */

// Static markup of our own (never user data), so innerHTML is safe for these.
const PLATFORM_LABELS = { TWITCH: 'Twitch', YOUTUBE: 'YouTube' };

const ICON = {
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    // The platform marks the website's account menu uses (PrimeIcons 7 pi-twitch / pi-youtube), drawn inline: the
    // pane's CSP allows no icon font.
    twitch: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.706 7.144H12.874V10.568H11.706M14.916 7.144H16.084V10.568H14.916M7.91599 4L5 6.856V17.144H8.49592V20L11.4201 17.144H13.748L19 12V4M17.832 11.432L15.5041 13.712H13.168L11.126 15.712V13.712H8.49592V5.144H17.832V11.432Z"/></svg>',
    youtube: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M19.67,8.14a2,2,0,0,0-1.42-1.43A48.44,48.44,0,0,0,12,6.38a48.44,48.44,0,0,0-6.25.33A2,2,0,0,0,4.33,8.14,21.27,21.27,0,0,0,4,12a21.42,21.42,0,0,0,.33,3.88,2,2,0,0,0,1.42,1.4,48.44,48.44,0,0,0,6.25.33,48.44,48.44,0,0,0,6.25-.33,2,2,0,0,0,1.42-1.4A21.42,21.42,0,0,0,20,12,21.27,21.27,0,0,0,19.67,8.14Zm-9.31,6.25V9.63L14.55,12l-4.19,2.38Z"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/></svg>',
};
// One account's name before LBCBot has told us (an account carried over from before the list, until its first read).
const accountName = (row) => row.username || 'Your account';

let accountState = { accounts: [], full: false, adding: null };
let switchingTo = null;
let removing = null;
let lbcOnline = false;
// The line under Add account while no code is out: "Opening your browser…", or why an add failed (in red).
let addNote = null;

const menuOpen = () => !el('acct-menu').hidden;

function setMenuOpen(open) {
    el('acct-menu').hidden = !open;
    el('acct-chip').setAttribute('aria-expanded', open ? 'true' : 'false');
    el('acct').classList.toggle('is-open', open);
}

/**
 * The sidebar's account chip: the account in use (its initial, name, and LBCBot's connection under it, the dot on the
 * avatar). With none yet it reads "Not connected" and a click starts the sign-in straight away.
 */
function renderAccountChip() {
    const { accounts, adding } = accountState;
    const active = accounts.find((r) => r.active) || null;
    const none = !accounts.length;
    const name = active ? accountName(active) : 'LBCBot';

    el('acct-name').textContent = name; // textContent: a username is user data
    const initial = el('acct-initial');
    if (none) initial.innerHTML = ICON.plus;
    else initial.textContent = name.charAt(0).toUpperCase();
    el('acct-avatar').className = `acct__avatar${none ? ' acct__avatar--none' : ''}${active && active.signedOut ? ' acct__avatar--out' : ''}`;

    const sub = el('lbc-status');
    let text;
    let tone;
    if (switchingTo) [text, tone] = ['Switching…', 'muted'];
    else if (adding) [text, tone] = ['Approve the code', 'warn'];
    else if (none) [text, tone] = ['Not connected', 'muted'];
    else if (active && active.signedOut) [text, tone] = ['Signed out', 'muted'];
    else [text, tone] = lbcOnline ? ['Online', 'on'] : ['Offline', 'muted'];
    sub.textContent = text;
    sub.className = `acct__sub acct__sub--${tone}`;
    el('lbc-dot').className = `dot ${lbcOnline && !none ? 'dot--on' : 'dot--off'} acct__presence`;

    const chip = el('acct-chip');
    chip.title = none ? 'Connect this computer to your LBCBot account' : 'Switch or add accounts';
}

/**
 * The account menu: each account on this computer (the one in use ticked; a click on another switches to it, on a
 * signed-out one signs in to it again), a remove per row, then Add account and the code to approve. Drawn whole from
 * the pushed state, which never carries a credential.
 */
function renderAccounts() {
    const { accounts, full, adding } = accountState;
    renderAccountChip();

    const list = el('lbc-accounts');
    list.replaceChildren();
    // A platform mark only says something when the accounts are on more than one platform (as on the website).
    const platforms = new Set(accounts.map((r) => r.platform).filter(Boolean));
    // The one in use first, so the menu opens with "who am I" on top and the others to switch to under it.
    const ordered = [...accounts].sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));
    ordered.forEach((row) => {
        const li = document.createElement('li');
        li.className = `account${row.active ? ' account--active' : ''}${row.signedOut ? ' account--out' : ''}`;
        const name = accountName(row);

        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'account__main';
        main.title = row.active && !row.signedOut ? `Using ${name}` : row.signedOut ? `Sign in to ${name} again` : `Switch to ${name}`;
        if (row.active) main.setAttribute('aria-current', 'true');
        main.disabled = !!switchingTo || removing === row.id || (row.signedOut && !!adding);

        const avatar = document.createElement('span');
        avatar.className = 'account__avatar';
        avatar.setAttribute('aria-hidden', 'true');
        avatar.textContent = name.charAt(0).toUpperCase();

        const text = document.createElement('span');
        text.className = 'account__text';
        const label = document.createElement('span');
        label.className = 'account__name';
        label.textContent = name; // textContent: a username is user data
        text.append(label);
        const sub = row.signedOut ? 'Signed out' : switchingTo === row.id ? 'Switching…' : null;
        if (sub) {
            const subEl = document.createElement('span');
            subEl.className = 'account__sub';
            subEl.textContent = sub;
            text.append(subEl);
        }
        main.append(avatar, text);

        if (platforms.size > 1 && PLATFORM_LABELS[row.platform] && ICON[row.platform.toLowerCase()]) {
            const mark = document.createElement('span');
            const key = row.platform.toLowerCase();
            mark.className = `account__platform account__platform--${key}`;
            mark.title = PLATFORM_LABELS[row.platform];
            mark.setAttribute('role', 'img');
            mark.setAttribute('aria-label', PLATFORM_LABELS[row.platform]);
            mark.innerHTML = ICON[key];
            main.append(mark);
        }
        const state = document.createElement('span');
        state.className = 'account__state';
        if (row.active && !row.signedOut) state.innerHTML = ICON.check;
        main.append(state);

        main.addEventListener('click', async () => {
            if (row.active && !row.signedOut) return;
            if (row.signedOut) {
                startAdd();
                return;
            }
            switchingTo = row.id;
            renderAccounts();
            let ok = false;
            try {
                const result = await window.lbcbot.switchAccount(row.id);
                ok = !!(result && result.ok);
                if (!ok && result && result.error) addNote = { text: result.error, bad: true };
            } catch (error) {
                addNote = { text: `Switching failed: ${error.message}`, bad: true };
            } finally {
                switchingTo = null;
                // Switched: the chip now shows who you are, so the menu has done its job.
                if (ok) setMenuOpen(false);
                renderAccounts();
            }
        });

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'icon-btn icon-btn--danger account__remove';
        remove.title = `Remove ${name} from this computer`;
        remove.setAttribute('aria-label', `Remove ${name} from this computer`);
        remove.innerHTML = ICON.trash;
        remove.disabled = removing === row.id;
        remove.addEventListener('click', async () => {
            removing = row.id;
            renderAccounts();
            try {
                await window.lbcbot.removeAccount(row.id);
            } catch (error) {
                appendLog(`Removing failed: ${error.message}`);
            } finally {
                removing = null;
                renderAccounts();
            }
        });

        li.append(main, remove);
        list.append(li);
    });
    list.hidden = !accounts.length;

    const none = !accounts.length;
    const add = el('lbc-add');
    add.innerHTML = `${ICON.plus}<span>${none ? 'Connect an account' : 'Add account'}</span>`;
    add.title = 'Sign in to another LBCBot account on this computer';
    add.disabled = !!adding;
    add.hidden = full && !adding;
    el('lbc-full').hidden = !(full && !adding);

    // First run: the Settings pane's Connect card, until there is an account.
    el('lbc-card').hidden = !none;
    el('lbc-connect').disabled = !!adding;
    renderCode(el('device-code'));
    renderCode(el('lbc-card-code'));
}

// The code to approve (or the add's note), wherever the add was started from: the menu and the first-run card.
function renderCode(node) {
    const { adding } = accountState;
    if (adding) {
        // The code in bold: it is what you compare with the browser's page.
        const strong = document.createElement('strong');
        strong.className = 'device-code__code';
        strong.textContent = adding.userCode;
        node.replaceChildren('Approve code ', strong, ` in your browser (it should have opened at ${adding.verificationUri}).`);
    } else {
        node.textContent = (addNote && addNote.text) || '';
    }
    node.classList.toggle('hint--bad', !adding && !!(addNote && addNote.bad));
    node.hidden = !node.textContent;
}

async function startAdd() {
    addNote = { text: 'Opening your browser…' };
    renderAccounts();
    const result = await window.lbcbot.addAccount();
    addNote = result && result.ok ? null : { text: (result && result.error) || "Couldn't reach LBCBot. Try again.", bad: true };
    renderAccounts();
}

function wireAccountMenu() {
    el('acct-chip').addEventListener('click', () => {
        // No account yet: one click starts the sign-in, and the menu opens to show the code.
        if (!accountState.accounts.length && !accountState.adding) {
            setMenuOpen(true);
            startAdd();
            return;
        }
        if (!menuOpen()) addNote = null; // a stale note from last time doesn't greet you
        setMenuOpen(!menuOpen());
        renderAccounts();
    });
    el('lbc-add').addEventListener('click', startAdd);
    el('lbc-connect').addEventListener('click', startAdd);
    // Closes on a click outside it and on Esc, like every popover in the app.
    document.addEventListener('mousedown', (event) => {
        if (menuOpen() && !el('acct').contains(event.target)) setMenuOpen(false);
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && menuOpen()) {
            setMenuOpen(false);
            el('acct-chip').focus();
        }
    });
}

function applyState(state) {
    if (!state) return;
    if (state.settings) {
        // Only write inputs the user is not currently editing, or typing gets clobbered by a push update.
        const assign = (node, value) => {
            if (document.activeElement !== node) node.value = value ?? '';
        };
        el('forward-events').checked = state.settings.forwardObsEvents !== false;
        el('auto-connect').checked = state.settings.autoConnectObs !== false;
        el('test-tools').checked = state.settings.testTools === true;
        // (The VTuber page's Capture card follows the test tools switch.)
        window.dispatchEvent(new CustomEvent('lbcbot:test-tools', { detail: state.settings.testTools === true }));
        assign(el('gs-port'), state.settings.greensplitLivesplitPort);
        el('gs-port').dataset.saved = state.settings.greensplitLivesplitPort ?? '';
        el('gs-forward').checked = state.settings.forwardGreensplitEvents !== false;
        el('gs-auto-connect').checked = state.settings.autoConnectGreensplit !== false;
    }
    applyGreenSplitStatus(state.greensplit);
    // Coming online is when the account's lists first become readable, so read them then too.
    // The first state: with no account yet, open on Settings, where Connect is.
    if (!statedOnce && Array.isArray(state.accounts)) {
        statedOnce = true;
        if (!state.accounts.length) showPane('settings');
    }
    const wasConnectedBefore = wasConnected;
    if (state.lbcbotConnected && !wasConnected) refreshAccountLists();
    wasConnected = !!state.lbcbotConnected;
    setStatus('lbc', state.lbcbotConnected);
    setStatus('obs', state.obsConnected);
    applyObsStatus(state.obs);
    const switched = accountState.accounts.find((r) => r.active)?.id !== (state.accounts || []).find((r) => r.active)?.id;
    accountState = { accounts: state.accounts || [], full: !!state.accountsFull, adding: state.adding || null };
    if (state.maxAccounts) el('lbc-full').textContent = `Up to ${state.maxAccounts} accounts. Remove one to add another.`;
    renderAccounts();
    // Another account's overlays, dashboards, platforms and templates.
    if (switched && state.lbcbotConnected && wasConnectedBefore) refreshAccountLists();
}

function refreshAccountLists() {
    refreshOverlays();
    refreshDashboards();
    refreshPlatforms();
    refreshTemplates();
}

/* ------------------------------------------------------------------ overlays */

/*
 * A widget's tag colour, as the website's overlay editor draws it (overlay/widgetColor.js): the colour the user
 * picked, else a stable hue from its id, golden-angle spread so neighbouring ids don't look alike.
 */
function overlayWidgetColor(widget, index) {
    const key = `${widget && widget.overlayWidgetId != null ? widget.overlayWidgetId : index}`;
    let hash = 0;
    for (let i = 0; i < key.length; i += 1) hash = (hash * 131 + key.charCodeAt(i)) >>> 0;
    const h = (hash * 137) % 360;
    const a = 0.7 * Math.min(0.55, 0.45);
    const channel = (n) => {
        const k = (n + h / 30) % 12;
        const c = 0.55 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(255 * c).toString(16).padStart(2, '0');
    };
    const own = `#${channel(0)}${channel(8)}${channel(4)}`;
    // Only a plain hex colour is used: the value lands in a CSS custom property.
    return widget && typeof widget.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(widget.color) ? widget.color : own;
}

const PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
const TICK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
const SCENE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/></svg>';
const SETTINGS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>';

/** The scene menu's owner (the button that opened it), or null while closed. */
let sceneMenuFor = null;

function closeSceneMenu() {
    if (!sceneMenuFor) return;
    sceneMenuFor.setAttribute('aria-expanded', 'false');
    sceneMenuFor = null;
    el('scene-menu').hidden = true;
}

/** Put the menu under the button, right edges lined up; above it when there is no room below. */
function placeSceneMenu(button) {
    const menu = el('scene-menu');
    const r = button.getBoundingClientRect();
    const h = menu.offsetHeight;
    const below = r.bottom + 6 + h <= window.innerHeight - 8;
    menu.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - 6 - h)}px`;
    menu.style.left = `${Math.max(8, r.right - menu.offsetWidth)}px`;
}

function menuItem(svg, text, onPick) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'plan__menuitem';
    item.setAttribute('role', 'menuitem');
    item.innerHTML = svg; // a constant
    const label = document.createElement('span');
    label.className = 'scene-menu__label';
    label.textContent = text; // a scene name is user data
    item.appendChild(label);
    item.addEventListener('click', onPick);
    return item;
}

/**
 * Open the scene menu for one overlay. Scenes are read from OBS as it opens (a local call, no server cost), so it is
 * never stale: a scene made a minute ago is there, and OBS going away shows as the way to reconnect.
 */
async function openSceneMenu(button, onScene, fromKeyboard) {
    if (sceneMenuFor === button) {
        closeSceneMenu();
        return;
    }
    closeSceneMenu();
    sceneMenuFor = button;
    button.setAttribute('aria-expanded', 'true');
    const scenes = await window.lbcbot.getScenes();
    if (sceneMenuFor !== button) return; // closed, or another opened, while OBS answered

    const menu = el('scene-menu');
    menu.textContent = '';
    if (!scenes || scenes.length === 0) {
        const note = document.createElement('p');
        note.className = 'scene-menu__note';
        note.textContent = 'OBS isn’t connected';
        menu.append(note, menuItem(SETTINGS_SVG, 'OBS settings', () => {
            closeSceneMenu();
            showPane('settings');
        }));
    } else {
        scenes.forEach((scene) => {
            menu.appendChild(menuItem(SCENE_SVG, scene, () => {
                closeSceneMenu();
                onScene(scene);
            }));
        });
    }
    menu.hidden = false;
    placeSceneMenu(button);
    // From the keyboard, focus moves into the menu; a mouse open leaves no ring on an item nobody picked.
    const first = menu.querySelector('button');
    if (first && fromKeyboard) first.focus();
}

/** What to say under an overlay added in halves (obs.js createOverlayHalves), or null for one added whole. */
function halvesNote({ behindName, game, leftover }) {
    if (!behindName) return null;
    if (leftover) return `Added in two parts. Remove “${leftover}” from this scene, or it shows and sounds twice.`;
    return game ? 'Its background is behind the game, the rest in front.' : 'No game in this scene yet. Put the game between the two new sources.';
}

/** One overlay card: its widgets in miniature, name and size, and Add to scene. */
function overlayCard(overlay) {
    const name = overlay.name || `Overlay ${overlay.overlayId}`;
    const W = overlay.canvasWidth || 1920;
    const H = overlay.canvasHeight || 1080;
    const widgets = (Array.isArray(overlay.widgets) ? overlay.widgets : [])
        .map((w, i) => ({ w, i }))
        .filter(({ w }) => w && w.visible !== false);

    const card = document.createElement('div');
    card.className = 'dash-list__card ovl-card';

    const thumb = document.createElement('div');
    thumb.className = 'dash-list__thumb';
    thumb.setAttribute('aria-hidden', 'true');
    if (widgets.length) {
        [...widgets].sort((a, b) => (a.w.zIndex || 0) - (b.w.zIndex || 0)).forEach(({ w, i }) => {
            const tile = document.createElement('div');
            tile.className = 'dash-list__tile ovl-tile';
            const clamp = (v) => Math.max(0, Math.min(100, v));
            const left = clamp(((w.posX || 0) / W) * 100);
            const top = clamp(((w.posY || 0) / H) * 100);
            tile.style.left = `${left}%`;
            tile.style.top = `${top}%`;
            tile.style.width = `${Math.min(100 - left, ((w.width || 0) / W) * 100)}%`;
            tile.style.height = `${Math.min(100 - top, ((w.height || 0) / H) * 100)}%`;
            tile.style.setProperty('--tile-color', overlayWidgetColor(w, i));
            thumb.appendChild(tile);
        });
    } else {
        const empty = document.createElement('div');
        empty.className = 'dash-list__thumb-empty';
        empty.textContent = 'Empty';
        thumb.appendChild(empty);
    }

    const foot = document.createElement('div');
    foot.className = 'dash-list__foot';
    const titles = document.createElement('div');
    titles.className = 'dash-list__titles';
    const nameEl = document.createElement('div');
    nameEl.className = 'dash-list__name';
    nameEl.textContent = name; // user data: never markup
    nameEl.title = name;
    const meta = document.createElement('div');
    meta.className = 'dash-list__meta';
    const metaText = `${W}×${H} · ${widgets.length === 1 ? '1 widget' : `${widgets.length} widgets`}`;
    meta.textContent = metaText;
    titles.append(nameEl, meta);

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ovl-add';
    add.title = 'Add to scene';
    add.setAttribute('aria-haspopup', 'menu');
    add.setAttribute('aria-expanded', 'false');
    const idle = () => {
        add.innerHTML = `${PLUS_SVG}<span>Add to scene</span>`; // constants
        add.classList.remove('is-done', 'is-bad');
        add.disabled = false;
    };
    idle();

    let resetTimer = null;
    add.addEventListener('click', (event) => openSceneMenu(add, async (sceneName) => {
        clearTimeout(resetTimer);
        add.disabled = true;
        add.querySelector('span').textContent = 'Adding…';
        let note = null;
        const result = await window.lbcbot.addOverlayToObs({
            overlayId: overlay.overlayId,
            overlayName: overlay.name,
            sceneName,
            width: overlay.canvasWidth,
            height: overlay.canvasHeight,
            widgets: (Array.isArray(overlay.widgets) ? overlay.widgets : []).map((w) => ({ widgetType: w && w.widgetType, effectConfig: w && w.effectConfig })),
        });
        // Feedback on the button pressed; a failure's reason on the card's own second line, where it is seen.
        if (result && result.ok) {
            add.innerHTML = `${TICK_SVG}<span>Added</span>`;
            add.classList.add('is-done');
            note = halvesNote(result);
            if (note) {
                meta.textContent = note;
                meta.classList.add('is-note');
            }
        } else {
            const why = (result && result.error) || 'unknown error';
            add.querySelector('span').textContent = 'Failed';
            add.classList.add('is-bad');
            meta.textContent = `Couldn’t add: ${why}`;
            meta.classList.add('is-bad');
            meta.title = why;
            appendLog(`Could not add overlay: ${why}`);
        }
        resetTimer = setTimeout(() => {
            idle();
            meta.textContent = metaText;
            meta.classList.remove('is-bad', 'is-note');
            meta.title = '';
        }, result && result.ok && !note ? 2000 : note ? 10000 : 5000);
    }, event.detail === 0));

    foot.append(titles, add);
    card.append(thumb, foot);
    return card;
}

async function refreshOverlays() {
    closeSceneMenu();
    const overlays = await window.lbcbot.getOverlays();
    const rows = Array.isArray(overlays) ? overlays : [];
    const list = el('overlay-list');
    list.replaceChildren(...rows.map(overlayCard));
    list.hidden = rows.length === 0;
    el('overlay-empty').hidden = rows.length > 0;
    // Offline, the list is empty because it can't be read (coming online re-reads it).
    el('overlay-empty-title').textContent = lbcOnline ? 'No overlays yet' : 'Connect to see your overlays';
}

/** The scene menu closes like every popover here: outside click, Esc, or the page moving under it. */
function wireSceneMenu() {
    document.addEventListener('mousedown', (e) => {
        if (sceneMenuFor && !el('scene-menu').contains(e.target) && !sceneMenuFor.contains(e.target)) closeSceneMenu();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && sceneMenuFor) {
            const owner = sceneMenuFor;
            closeSceneMenu();
            owner.focus();
        }
    });
    el('pane-overlays').addEventListener('scroll', closeSceneMenu);
    window.addEventListener('resize', () => { if (sceneMenuFor) placeSceneMenu(sceneMenuFor); });
}

/* ------------------------------------------------------------------ dashboards */

/*
 * Card-type icons as inline SVG bodies (24×24, stroked): the CSP allows no icon font, so these stand in for the
 * PrimeIcons the website draws in each tile, one per concept (pi-comments → speech bubbles and so on).
 */
const DASH_ICONS = {
    box: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>',
    clone: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1v-6h3zM3 19a2 2 0 0 0 2 2h1v-6H3z"/>',
    gift: '<polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/>',
    question: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    megaphone: '<path d="M3 11v2a1 1 0 0 0 1 1h3l5 4V6L7 10H4a1 1 0 0 0-1 1z"/><path d="M16 8a5 5 0 0 1 0 8"/><path d="M19 5a9 9 0 0 1 0 14"/>',
    video: '<polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/>',
    desktop: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    chart: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    comments: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    slash: '<rect x="3" y="3" width="18" height="18" rx="3"/><line x1="15" y1="7" x2="9" y2="17"/>',
    twitch: '<path d="M21 2H3v16h5v4l4-4h5l4-4V2zM11 11V7M16 11V7"/>',
    pencil: '<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
    send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
    play: '<polygon points="5 3 19 12 5 21 5 3"/>',
    wallet: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M16 12h2"/><path d="M2 9h20"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
};

/*
 * Each card type's colour and icon, from the website's dashboardWidgetMeta, so a card's miniature here matches the
 * one on the website's dashboard list. A type missing here draws a box in the muted ink, as it does there.
 */
const DASH_CARD_LOOK = {
    WIDGET_GROUP: ['#94a3b8', 'clone'], MEDIA_QUEUE: ['#22d3ee', 'headphones'], GIVEAWAY: ['#f87171', 'gift'],
    TRIVIA: ['#fb923c', 'question'], ALERTS: ['#f472b6', 'megaphone'], STREAM_STATUS: ['#a78bfa', 'video'],
    STREAM_PREVIEW: ['#f43f5e', 'desktop'], STAT_TILES: ['#34d399', 'chart'], METERS: ['#60a5fa', 'sliders'],
    LEADERBOARD: ['#a3e635', 'list'], CHAT: ['#818cf8', 'comments'], VIEWERS: ['#a78bfa', 'users'],
    QUICK_COMMANDS: ['#fbbf24', 'slash'], TWITCH_ACTIONS: ['#a970ff', 'twitch'], GUEST_STAR: ['#a970ff', 'users'],
    TWITCH_BACKSTAGE: ['#9146ff', 'twitch'], STREAM_INFO: ['#c4b5fd', 'pencil'], STREAM_PLANNER: ['#a78bfa', 'calendar'],
    SHOUTOUT: ['#2dd4bf', 'send'], TEST_ALERT: ['#e879f9', 'play'], CURRENCY: ['#fcd34d', 'wallet'],
    NOTES: ['#94a3b8', 'pencil'], CLOCK_TIMER: ['#f59e0b', 'clock'], LINKS: ['#c084fc', 'link'],
};

/**
 * A dashboard's tiles as fractions of its canvas, for the miniature.
 *
 * The layout blob holds a tiling tree (`{ id }` leaves, `{ dir, children, sizes }` splits whose sizes are fractions
 * summing to 1). This walks the fractions only: the website also applies each card's minimum size, which moves a
 * divider a few pixels at most, invisible at thumbnail scale and not worth porting its whole layout engine.
 * A dashboard saved before tiling has no tree, so its cards' stored rectangles are used as they are.
 * A tab (`groupId`) is not a tile: its group is, drawn in the colour of the tab it opens on, with "+N" for the rest.
 */
function dashboardTiles(row) {
    let parsed = null;
    try {
        parsed = row.layoutConfig ? JSON.parse(row.layoutConfig) : null;
    } catch (_) {
        parsed = null;
    }
    const widgets = (parsed && Array.isArray(parsed.widgets) ? parsed.widgets : [])
        .map((w, i) => ({ ...w, id: w.id || `w${i}` }));
    const byId = {};
    widgets.forEach((w) => { byId[w.id] = w; });

    const rects = {};
    const tree = parsed && parsed.tree;
    if (tree) {
        const visit = (node, x, y, w, h) => {
            if (!node) return;
            if (!(node.dir && Array.isArray(node.children))) {
                rects[node.id] = { x, y, w, h };
                return;
            }
            const n = node.children.length;
            const sizes = Array.isArray(node.sizes) && node.sizes.length === n
                ? node.sizes : node.children.map(() => 1 / n);
            const total = sizes.reduce((a, b) => a + (Number(b) || 0), 0) || 1;
            let at = 0;
            node.children.forEach((c, i) => {
                const f = (Number(sizes[i]) || 0) / total;
                if (node.dir === 'row') visit(c, x + at * w, y, f * w, h);
                else visit(c, x, y + at * h, w, f * h);
                at += f;
            });
        };
        visit(tree, 0, 0, 1, 1);
    } else {
        const W = row.canvasWidth || 1600;
        const H = row.canvasHeight || 900;
        widgets.filter((w) => w.visible !== false && !w.groupId).forEach((w) => {
            rects[w.id] = { x: (w.posX || 0) / W, y: (w.posY || 0) / H, w: (w.width || 300) / W, h: (w.height || 200) / H };
        });
    }

    const tiles = Object.keys(rects).filter((id) => byId[id]).map((id) => {
        const w = byId[id];
        let shown = w;
        let extra = 0;
        if (w.widgetType === 'WIDGET_GROUP') {
            const ids = (w.config && Array.isArray(w.config.memberIds)) ? w.config.memberIds : [];
            shown = byId[(w.config && w.config.activeId) || ids[0]] || w;
            extra = Math.max(0, ids.length - 1);
        }
        const [color, icon] = DASH_CARD_LOOK[shown.widgetType] || [null, 'box'];
        return { ...rects[id], color, icon, extra };
    });
    const count = widgets.filter((w) => w.widgetType !== 'WIDGET_GROUP').length;
    return { tiles, count };
}

/** Open a dashboard window; a refusal (almost always: not connected) shows at the top of the pane. */
async function openDashboardFromPane(dashboardId) {
    const status = el('dashboard-status');
    status.textContent = '';
    const result = await window.lbcbot.openDashboard(dashboardId);
    if (result && result.ok === false) {
        status.textContent = result.error || 'Could not open that dashboard.';
    }
}

const POP_OUT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';

/** One dashboard card: the miniature, then its name and card count, with the open icon on the right. */
function dashboardCard(row) {
    const name = row.name || `Dashboard ${row.dashboardId}`;
    const { tiles, count } = dashboardTiles(row);
    const open = () => openDashboardFromPane(row.dashboardId);

    const card = document.createElement('div');
    card.className = 'dash-list__card';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.setAttribute('aria-label', `Open ${name}`);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
        if (e.target === card && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            open();
        }
    });

    const thumb = document.createElement('div');
    thumb.className = 'dash-list__thumb';
    thumb.setAttribute('aria-hidden', 'true');
    if (tiles.length) {
        tiles.forEach((t) => {
            const tile = document.createElement('div');
            tile.className = 'dash-list__tile';
            // The CSP forbids style attributes in markup but not CSSOM writes, which is how each position is set.
            tile.style.left = `${t.x * 100}%`;
            tile.style.top = `${t.y * 100}%`;
            tile.style.width = `${t.w * 100}%`;
            tile.style.height = `${t.h * 100}%`;
            if (t.color) tile.style.setProperty('--tile-color', t.color);
            // From the constant table above, never user data.
            tile.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${DASH_ICONS[t.icon] || DASH_ICONS.box}</svg>`;
            if (t.extra) {
                const more = document.createElement('span');
                more.className = 'dash-list__tile-more';
                more.textContent = `+${t.extra}`;
                tile.appendChild(more);
            }
            thumb.appendChild(tile);
        });
    } else {
        const empty = document.createElement('div');
        empty.className = 'dash-list__thumb-empty';
        empty.textContent = 'Empty';
        thumb.appendChild(empty);
    }

    const foot = document.createElement('div');
    foot.className = 'dash-list__foot';
    const titles = document.createElement('div');
    titles.className = 'dash-list__titles';
    const nameEl = document.createElement('div');
    nameEl.className = 'dash-list__name';
    nameEl.textContent = name;
    nameEl.title = name;
    const meta = document.createElement('div');
    meta.className = 'dash-list__meta';
    meta.textContent = count === 1 ? '1 card' : `${count} cards`;
    titles.append(nameEl, meta);

    // The card itself opens the window; the icon (the website's pop-out) says so and does the same.
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn';
    btn.title = 'Open in its own window';
    btn.setAttribute('aria-label', 'Open in its own window');
    btn.innerHTML = POP_OUT_SVG; // a constant, never user data
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        open();
    });

    foot.append(titles, btn);
    card.append(thumb, foot);
    return card;
}

/**
 * Draw the dashboard cards, in the website's order.
 *
 * Built with `textContent` rather than innerHTML, like the rest of this renderer: a dashboard's name is user
 * data, and this page runs under a strict CSP precisely so that it can never become markup.
 */
async function refreshDashboards() {
    const dashboards = await window.lbcbot.getDashboards();
    const rows = Array.isArray(dashboards) ? [...dashboards] : [];
    rows.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    const list = el('dashboard-list');
    list.replaceChildren(...rows.map(dashboardCard));
    list.hidden = rows.length === 0;
    el('dashboard-empty').hidden = rows.length > 0;
    // Offline, the list is empty because it can't be read, not because there are none (coming online re-reads it).
    el('dashboard-empty-title').textContent = lbcOnline ? 'No dashboards yet' : 'Connect to see your dashboards';
    el('open-dashboard').hidden = !lbcOnline;
}

/* ------------------------------------------------------------------ linked platforms */

/**
 * Which platforms the ACCOUNT has linked, as opposed to whether this machine is connected to LBCBot.
 *
 * Read-only here. Linking is an OAuth consent that has to complete against the website's registered redirect
 * URI, so the app reports the state and hands off; see the open-integrations handler for why the URL is not
 * built here.
 */
async function refreshPlatforms() {
    const show = (name, connected, note) => {
        el(`${name}-dot`).className = `dot ${connected ? 'dot--on' : 'dot--off'}`;
        const state = el(`${name}-state`);
        state.textContent = note;
        state.className = `platform__state${connected ? ' platform__state--on' : ''}`;
    };

    const data = await window.lbcbot.getPlatforms();
    if (!data) {
        // Distinguish "not linked" from "we could not ask" — they look identical otherwise and lead somewhere
        // completely different.
        show('twitch', false, 'Connect LBCBot first');
        show('youtube', false, 'Connect LBCBot first');
        return;
    }
    const linked = data.connectedPlatforms || [];
    const login = (data.loginPlatform || '').toUpperCase();
    linkedPlatforms = ['TWITCH', 'YOUTUBE'].filter((key) => linked.includes(key));
    [['twitch', 'TWITCH'], ['youtube', 'YOUTUBE']].forEach(([id, key]) => {
        const connected = linked.includes(key);
        // The login platform cannot be unlinked without losing the way you sign in, so say so rather than
        // implying it is optional.
        const note = connected ? (key === login ? 'Connected — sign-in account' : 'Connected') : 'Not connected';
        show(id, connected, note);
    });
    // The template editor's platform choice and the list's platform tags depend on what is linked.
    renderTemplateList();
}

/* ------------------------------------------------------------------ stream templates */

/*
 * Stream setup: the website's Stream Planner (templates half), in plain DOM. Every row has its own Apply; edits save
 * themselves a moment after you stop typing; Delete is immediate and offers Undo. Everything is built with
 * textContent and real elements — template names and categories are user data and this page has a strict CSP.
 */

/**
 * YouTube's video categories.
 *
 * Hard-coded rather than fetched from videoCategories.list: the list is tiny, effectively frozen, and region
 * dependent in ways that only add failure modes here. These are the ones a live stream plausibly uses; the
 * blank entry means "leave whatever the broadcast already has".
 */
const YT_CATEGORIES = [
    ['', ''],
    ['20', 'Gaming'],
    ['24', 'Entertainment'],
    ['22', 'People & Blogs'],
    ['10', 'Music'],
    ['23', 'Comedy'],
    ['27', 'Education'],
    ['28', 'Science & Technology'],
    ['26', 'Howto & Style'],
    ['17', 'Sports'],
];
const ytCategoryName = (id) => (YT_CATEGORIES.find(([key]) => key === String(id || '')) || [])[1] || '';

/* The website's limits (templateFields.js), so a template that saves here also saves there. */
const TWITCH_TITLE_MAX = 140;
const YOUTUBE_TITLE_MAX = 100;
const TWITCH_TAGS_MAX = 10;
const TWITCH_TAG_LEN = 25;
const YOUTUBE_TAGS_CHARS = 500;
const SAVE_DELAY_MS = 600;
const FLASH_MS = 2200;
const UNDO_MS = 7000;

// Static markup of our own (never user data), so innerHTML is safe for these.
const TPL_ICON = {
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    cross: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    spin: '<span class="plan__spin" aria-hidden="true"></span>',
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
};

/** Twitch box art at a size; null without a category id. */
const boxArtUrl = (gameId, w, h) => (gameId ? `https://static-cdn.jtvnw.net/ttv-boxart/${encodeURIComponent(gameId)}-${w}x${h}.jpg` : null);

const csvToList = (csv) => String(csv || '').split(',').map((v) => v.trim()).filter(Boolean);

/** A template's game/category, as the website words it. */
function categoryOf(t) {
    if (t.platform === 'YOUTUBE') return ytCategoryName(t.youtubeCategoryId) || '';
    return t.twitchCategory && t.twitchCategoryYear ? `${t.twitchCategory} (${t.twitchCategoryYear})` : (t.twitchCategory || '');
}

const titleOf = (t) => String((t.platform === 'YOUTUBE' ? t.youtubeTitle : t.twitchTitle) || '').trim();

/**
 * Templates have no name of their own here (Chris, 2026-11-27: "the title and game of the stream is enough"): a row
 * reads as its title over its game, or the game alone until a title is typed.
 */
function rowLines(t) {
    const title = titleOf(t);
    const category = categoryOf(t);
    if (title) return [title, category];
    return [category || 'Untitled', ''];
}

/** The name the server still stores (the website's list shows it): the title, else the game. */
const derivedName = (t) => Array.from(titleOf(t) || categoryOf(t) || 'Untitled').slice(0, 80).join('');

/** The reason the server gave (a 400 is {"message"}), or a plain fallback. */
function reasonOf(result, fallback) {
    if (result && typeof result.error === 'string') {
        try {
            const parsed = JSON.parse(result.error);
            if (parsed && parsed.message) return parsed.message;
        } catch (_) { /* not JSON */ }
        if (result.error === 'not_connected') return 'Connect LBCBot first.';
    }
    return fallback;
}

let templates = [];
/** The template open in the editor; null shows the "pick or make one" state. */
let selectedTemplateId = null;
let linkedPlatforms = [];
/** Per-template Apply feedback: { state: 'busy' | 'ok' | 'error', message } — drawn on the row and the editor. */
const applyStates = new Map();
/** The editor's working copy, so autosave and the list read the same thing. */
let draft = null;
let saveTimer = null;
let saving = Promise.resolve();
let undoTimer = null;
/** What the bottom snack's Undo runs: put a deleted template back, or a link change. */
let undoTemplate = null;

/* ---------- small DOM helpers */

function tplEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function iconButton(className, title, icon) {
    const button = tplEl('button', className);
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = icon;
    return button;
}

/** A 56x32 slot: box art for a Twitch category, otherwise the platform's mark on a tile. */
function thumbFor(t) {
    const wrap = tplEl('span', 'plan__thumbwrap');
    const slot = tplEl('span', 'plan__thumb');
    const art = t.platform !== 'YOUTUBE' && boxArtUrl(t.twitchCategoryId, 48, 64);
    if (art) {
        slot.classList.add('is-art');
        const img = document.createElement('img');
        img.alt = '';
        img.loading = 'lazy';
        img.src = art;
        // A blocked or missing picture falls back to the tile rather than a broken-image box.
        img.addEventListener('error', () => {
            slot.classList.remove('is-art');
            slot.innerHTML = ICON[(t.platform || 'TWITCH').toLowerCase()] || TPL_ICON.grid;
        });
        slot.appendChild(img);
    } else {
        slot.classList.add(`is-${(t.platform || 'twitch').toLowerCase()}`);
        slot.innerHTML = ICON[(t.platform || 'TWITCH').toLowerCase()] || TPL_ICON.grid;
    }
    wrap.appendChild(slot);
    // With both platforms linked, a small badge says which one; with one, that would be noise.
    if (linkedPlatforms.length > 1 && t.platform && art) {
        const badge = tplEl('span', `plan__pfbadge plan__pfbadge--${t.platform.toLowerCase()}`);
        badge.title = PLATFORM_LABELS[t.platform] || t.platform;
        badge.innerHTML = ICON[t.platform.toLowerCase()] || '';
        wrap.appendChild(badge);
    }
    return wrap;
}

/** Apply's square button (rows) or labelled pill (editor): play → spinner → tick or cross, then back. */
function drawApply(button, id, labelled) {
    const st = applyStates.get(id);
    const state = st ? st.state : 'idle';
    button.className = `plan__apply${labelled ? ' plan__apply--label' : ''} is-${state}`;
    button.disabled = state === 'busy';
    const icon = { idle: TPL_ICON.send, busy: TPL_ICON.spin, ok: TPL_ICON.check, error: TPL_ICON.cross }[state];
    button.innerHTML = icon;
    if (labelled) button.appendChild(tplEl('span', null, state === 'ok' ? 'Applied' : 'Apply'));
    const word = { idle: 'Apply to your channel now', busy: 'Applying…', ok: 'Applied', error: 'Could not apply' }[state];
    button.title = word;
    button.setAttribute('aria-label', word);
}

/* ---------- linked pairs (Caite, 2026-11-27): a Twitch and a YouTube template applied together */

/** The template `t` is linked with, while both platforms are connected and it names `t` back. */
function partnerOf(t) {
    if (!t || t.linkedTemplateId == null || linkedPlatforms.length < 2) return null;
    const p = templates.find((x) => x.streamTemplateId === t.linkedTemplateId);
    return p && p.linkedTemplateId === t.streamTemplateId && p.platform !== t.platform ? p : null;
}

/** The pair's state: busy while either is, a cross when either failed, a tick when both landed. */
function pairStateOf(a, b) {
    const s = [a, b].map((t) => (applyStates.get(t.streamTemplateId) || {}).state);
    if (s.includes('busy')) return 'busy';
    if (s.includes('error')) return 'error';
    if (s[0] === 'ok' && s[1] === 'ok') return 'ok';
    return 'idle';
}

/** Apply both's button: the pair's state, labelled "Both". */
function drawApplyPair(button, a, b, labelled) {
    const state = pairStateOf(a, b);
    button.className = `plan__apply plan__apply--label${labelled ? '' : ' plan__apply--both'} is-${state}`;
    button.disabled = state === 'busy';
    button.innerHTML = { idle: TPL_ICON.send, busy: TPL_ICON.spin, ok: TPL_ICON.check, error: TPL_ICON.cross }[state];
    button.appendChild(tplEl('span', null, 'Both'));
    const word = { idle: 'Apply both', busy: 'Applying both…', ok: 'Applied both', error: 'Could not apply one of them' }[state];
    button.title = word;
    button.setAttribute('aria-label', word);
}

/** Apply both: each on its own row, at once, as its own Apply would. */
function applyPair(a, b) {
    return Promise.all([applyTemplate(a.streamTemplateId), applyTemplate(b.streamTemplateId)]);
}

/** Link (or unlink with null), with Undo putting back whatever pairs the two were in before. */
async function linkTemplates(id, to) {
    const before = (x) => {
        const t = x != null && templates.find((r) => r.streamTemplateId === x);
        return t ? (t.linkedTemplateId ?? null) : null;
    };
    const was = before(id);
    const otherWas = before(to);
    if (to != null && was === to) return;
    await flushSave();
    const result = await window.lbcbot.linkStreamTemplate(id, to);
    if (!result || !result.ok) {
        setTemplateStatus(reasonOf(result, 'Could not link — see Activity.'));
        return;
    }
    takeLinks(result.data);
    showUndo(to == null ? 'Unlinked' : 'Linked', async () => {
        const back = await window.lbcbot.linkStreamTemplate(id, was);
        if (!back || !back.ok) {
            setTemplateStatus(reasonOf(back, 'Could not undo — see Activity.'));
            return;
        }
        takeLinks(back.data);
        if (to != null && otherWas != null && otherWas !== id) {
            const again = await window.lbcbot.linkStreamTemplate(to, otherWas);
            if (again && again.ok) takeLinks(again.data);
        }
    });
}

/** Take only the links from the server's list: what is being typed stays as typed. */
function takeLinks(list) {
    if (!Array.isArray(list)) return;
    const links = new Map(list.map((t) => [t.streamTemplateId, t.linkedTemplateId ?? null]));
    templates = templates.map((t) => (links.has(t.streamTemplateId) ? { ...t, linkedTemplateId: links.get(t.streamTemplateId) } : t));
    if (draft && links.has(draft.streamTemplateId)) draft.linkedTemplateId = links.get(draft.streamTemplateId);
    renderTemplateList();
    drawLinkControls();
}

/** The template being dragged to link (HTML5 drag: rows don't reorder on the desktop). */
let dragTemplateId = null;

function wireLinkDrag(row, t) {
    // Only a template on its own links by dropping; a pair is unlinked from its editor.
    if (linkedPlatforms.length < 2) return;
    if (!partnerOf(t)) {
        row.draggable = true;
        row.addEventListener('dragstart', (e) => {
            dragTemplateId = t.streamTemplateId;
            e.dataTransfer.effectAllowed = 'link';
            e.dataTransfer.setData('text/plain', String(t.streamTemplateId));
            row.classList.add('is-dragging');
        });
        row.addEventListener('dragend', () => {
            dragTemplateId = null;
            row.classList.remove('is-dragging');
            document.querySelectorAll('.plan__row.is-linkdrop').forEach((n) => n.classList.remove('is-linkdrop'));
        });
    }
    const canDrop = () => {
        const from = dragTemplateId != null && templates.find((x) => x.streamTemplateId === dragTemplateId);
        return from && from.streamTemplateId !== t.streamTemplateId && from.platform !== t.platform;
    };
    row.addEventListener('dragover', (e) => {
        if (!canDrop()) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'link';
        row.classList.add('is-linkdrop');
    });
    row.addEventListener('dragleave', (e) => {
        if (!row.contains(e.relatedTarget)) row.classList.remove('is-linkdrop');
    });
    row.addEventListener('drop', (e) => {
        if (!canDrop()) return;
        e.preventDefault();
        row.classList.remove('is-linkdrop');
        const from = dragTemplateId;
        dragTemplateId = null;
        linkTemplates(from, t.streamTemplateId);
    });
}

/* ---------- the list */

function renderTemplateList() {
    const list = el('template-list');
    list.textContent = '';
    const count = el('template-count');
    count.hidden = templates.length === 0;
    count.textContent = String(templates.length);

    if (!templates.length) {
        // The website's ghost row: where the first template will go, and the way to make it.
        const li = tplEl('li', 'plan__ghost');
        const button = tplEl('button', 'plan__ghostbtn');
        button.type = 'button';
        const slot = tplEl('span', 'plan__ghostthumb');
        slot.innerHTML = TPL_ICON.plus;
        button.append(slot, tplEl('span', 'plan__ghostlabel', 'New template'));
        button.addEventListener('click', (event) => onNewTemplate(event, button));
        li.appendChild(button);
        list.appendChild(li);
        return;
    }

    // A linked pair is one framed block where the earlier of the two sits, Twitch first (as on the website).
    const done = new Set();
    templates.forEach((t) => {
        if (done.has(t.streamTemplateId)) return;
        const partner = partnerOf(t);
        if (!partner) {
            done.add(t.streamTemplateId);
            list.appendChild(templateRow(t, 'li'));
            return;
        }
        const [a, b] = t.platform === 'TWITCH' ? [t, partner] : [partner, t];
        done.add(a.streamTemplateId);
        done.add(b.streamTemplateId);
        const group = tplEl('li', 'plan__pair');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'Linked templates');
        const head = tplEl('div', 'plan__pairhead');
        const label = tplEl('span', 'plan__pairlabel');
        label.innerHTML = TPL_ICON.link;
        label.appendChild(tplEl('span', null, 'Linked'));
        const both = tplEl('button');
        both.type = 'button';
        drawApplyPair(both, a, b, false);
        both.addEventListener('click', () => applyPair(a, b));
        head.append(label, both);
        group.append(head, templateRow(a, 'div'), templateRow(b, 'div'));
        list.appendChild(group);
    });
}

/** One template's row: a list item on its own, a plain block inside a pair. */
function templateRow(t, tag) {
    const id = t.streamTemplateId;
    const shown = id === selectedTemplateId && draft ? draft : t;
    const li = tplEl(tag, `plan__row${id === selectedTemplateId ? ' is-selected' : ''}`);
    li.dataset.platform = (shown.platform || 'TWITCH').toLowerCase();
    wireLinkDrag(li, t);

    const main = tplEl('button', 'plan__rowmain');
    main.type = 'button';
    const text = tplEl('span', 'plan__rowtext');
    const [line1, line2] = rowLines(shown);
    text.appendChild(tplEl('span', 'plan__name', line1));
    const st = applyStates.get(id);
    if (st && st.message) {
        text.appendChild(tplEl('span', 'plan__sub is-error', st.message));
    } else {
        text.appendChild(tplEl('span', 'plan__sub', line2));
    }
    main.append(thumbFor(shown), text);
    main.addEventListener('click', () => selectTemplate(id));

    const apply = tplEl('button');
    apply.type = 'button';
    drawApply(apply, id, false);
    apply.addEventListener('click', () => applyTemplate(id));

    li.append(main, apply);
    return li;
}

/* ---------- the editor */

/** Which platform's fields the editor shows: the template's own (one platform per template, as on the website). */
function editorPlatform(template) {
    if (template && template.platform) return template.platform;
    return linkedPlatforms[0] || 'TWITCH';
}

function setTemplateStatus(message) {
    const node = el('template-status');
    node.textContent = message || '';
    node.hidden = !message;
}

function setSaveState(state, message) {
    const node = el('template-save-state');
    node.className = `plan__save${state ? ` is-${state}` : ''}`;
    node.innerHTML = state === 'saved' ? TPL_ICON.check : state === 'error' ? TPL_ICON.cross : '';
    node.title = { saving: 'Saving…', saved: 'Saved', error: message || 'Could not save' }[state] || '';
    if (state === 'saved') {
        setTimeout(() => {
            if (node.classList.contains('is-saved')) setSaveState(null);
        }, FLASH_MS);
    }
}

function counter(id, used, max) {
    const node = el(id);
    node.textContent = `${used}/${max}`;
    node.classList.toggle('is-over', used > max);
}

function updateCounters() {
    if (!draft) return;
    counter('tw-title-count', (draft.twitchTitle || '').length, TWITCH_TITLE_MAX);
    counter('yt-title-count', (draft.youtubeTitle || '').length, YOUTUBE_TITLE_MAX);
    counter('tw-tags-count', csvToList(draft.twitchTags).length, TWITCH_TAGS_MAX);
    counter('yt-tags-count', csvToList(draft.youtubeTags).join(',').length, YOUTUBE_TAGS_CHARS);
}

function fillTemplateForm(template) {
    draft = template ? { ...template } : null;
    el('template-empty').hidden = !!draft;
    el('template-edbody').hidden = !draft;
    clearTimeout(saveTimer);
    setSaveState(null);
    setTemplateStatus('');
    closeCategoryMenu();
    if (!draft) return;

    const platform = editorPlatform(draft);
    el('tpl-twitch').hidden = platform !== 'TWITCH';
    el('tpl-youtube').hidden = platform !== 'YOUTUBE';
    const mark = el('template-platform');
    mark.innerHTML = ICON[platform.toLowerCase()] || '';
    mark.className = `plan__edplatform plan__edplatform--${platform.toLowerCase()}`;
    mark.title = PLATFORM_LABELS[platform] || platform;
    // One platform linked: no need to say which.
    mark.hidden = linkedPlatforms.length < 2;

    el('tw-title').value = draft.twitchTitle || '';
    el('yt-title').value = draft.youtubeTitle || '';
    el('yt-description').value = draft.youtubeDescription || '';
    el('yt-category').value = draft.youtubeCategoryId || '';
    el('yt-language').value = draft.youtubeLanguage || '';
    el('yt-synthetic').checked = Boolean(draft.youtubeSyntheticMedia);
    renderCategory();
    twitchTags.render();
    youtubeTags.render();
    updateCounters();
    drawApply(el('template-apply'), draft.streamTemplateId, true);
    drawLinkControls();
    const st = applyStates.get(draft.streamTemplateId);
    setTemplateStatus(st && st.message ? st.message : '');
}

/** The editor's Link icon, Apply both and the "Linked with …" line, for the open template. */
function drawLinkControls() {
    const button = el('template-link');
    const both = el('template-apply-both');
    const line = el('template-linked');
    el('template-link-menu').hidden = true;
    const open = draft && templates.find((t) => t.streamTemplateId === draft.streamTemplateId);
    if (!open || linkedPlatforms.length < 2) {
        button.hidden = true;
        both.hidden = true;
        line.hidden = true;
        return;
    }
    const partner = partnerOf(open);
    button.hidden = false;
    button.innerHTML = TPL_ICON.link;
    button.classList.toggle('is-on', !!partner);
    const word = partner ? 'Linked: change or unlink' : 'Link with a template of the other platform';
    button.title = word;
    button.setAttribute('aria-label', word);
    both.hidden = !partner;
    line.hidden = !partner;
    if (!partner) return;
    drawApplyPair(both, open, partner, true);
    line.innerHTML = TPL_ICON.link;
    line.appendChild(tplEl('span', 'plan__linkedword', 'Linked with'));
    const mark = tplEl('span', `plan__linkedmark plan__linkedmark--${partner.platform.toLowerCase()}`);
    mark.innerHTML = ICON[partner.platform.toLowerCase()] || '';
    line.append(mark, tplEl('span', 'plan__linkedname', rowLines(partner)[0]));
}

/** The Link menu: the other platform's templates, the partner ticked, Unlink last. */
function openLinkMenu(event) {
    const menu = el('template-link-menu');
    if (!menu.hidden) { menu.hidden = true; return; }
    const open = draft && templates.find((t) => t.streamTemplateId === draft.streamTemplateId);
    if (!open) return;
    const partner = partnerOf(open);
    const other = open.platform === 'TWITCH' ? 'YOUTUBE' : 'TWITCH';
    menu.textContent = '';
    const choices = templates.filter((t) => t.platform === other);
    menu.appendChild(tplEl('div', 'plan__menuhead', choices.length
        ? `Link with a ${PLATFORM_LABELS[other]} template` : `No ${PLATFORM_LABELS[other]} templates yet`));
    choices.forEach((c) => {
        const item = tplEl('button', `plan__menuitem plan__menuitem--${other.toLowerCase()}`);
        item.type = 'button';
        item.setAttribute('role', 'menuitemradio');
        const on = !!partner && partner.streamTemplateId === c.streamTemplateId;
        item.setAttribute('aria-checked', String(on));
        item.innerHTML = ICON[other.toLowerCase()] || '';
        const text = tplEl('span', 'plan__menutext');
        text.appendChild(tplEl('span', null, rowLines(c)[0]));
        if (!on && c.linkedTemplateId != null) text.appendChild(tplEl('small', null, 'Linked to another: picking moves it here'));
        item.appendChild(text);
        if (on) item.insertAdjacentHTML('beforeend', TPL_ICON.check);
        item.addEventListener('click', () => {
            menu.hidden = true;
            if (!on) linkTemplates(open.streamTemplateId, c.streamTemplateId);
        });
        menu.appendChild(item);
    });
    if (partner) {
        const item = tplEl('button', 'plan__menuitem');
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.innerHTML = TPL_ICON.x;
        item.appendChild(tplEl('span', null, 'Unlink'));
        item.addEventListener('click', () => {
            menu.hidden = true;
            linkTemplates(open.streamTemplateId, null);
        });
        menu.appendChild(item);
    }
    menu.hidden = false;
    event.stopPropagation();
}

function selectTemplate(id) {
    if (id === selectedTemplateId) return;
    flushSave();
    selectedTemplateId = id;
    fillTemplateForm(templates.find((t) => t.streamTemplateId === id) || null);
    renderTemplateList();
}

/* ---------- autosave */

/** Blank strings become null, which the server reads as "keep what is on the channel". */
const blankToNull = (v) => {
    const s = v == null ? '' : String(v).trim();
    return s === '' ? null : s;
};

/**
 * The wire shape: the whole template as loaded, with the fields this page edits laid over it. Starting from the
 * loaded template keeps what only the website edits (language, content labels, delay) instead of wiping it.
 */
function wireTemplate(t) {
    return {
        ...t,
        name: derivedName(t),
        twitchTitle: blankToNull(t.twitchTitle),
        twitchCategory: blankToNull(t.twitchCategory),
        twitchCategoryId: blankToNull(t.twitchCategoryId),
        twitchTags: blankToNull(t.twitchTags),
        youtubeTitle: blankToNull(t.youtubeTitle),
        youtubeDescription: blankToNull(t.youtubeDescription),
        youtubeCategoryId: blankToNull(t.youtubeCategoryId),
        youtubeTags: blankToNull(t.youtubeTags),
        youtubeLanguage: blankToNull(t.youtubeLanguage),
        // Never offered in the UI — see the hint in the pane.
        youtubeMadeForKids: false,
        youtubeSyntheticMedia: Boolean(t.youtubeSyntheticMedia),
    };
}

/** An edit: kept in the draft, shown in the list at once, saved a moment after typing stops. */
function editDraft(patch) {
    if (!draft) return;
    Object.assign(draft, patch);
    updateCounters();
    renderTemplateList();
    clearTimeout(saveTimer);
    setSaveState('saving');
    saveTimer = setTimeout(flushSave, SAVE_DELAY_MS);
}

/** Save now if anything is waiting (switching template, leaving the pane, applying). Saves run one at a time. */
function flushSave() {
    if (!saveTimer || !draft) return saving;
    clearTimeout(saveTimer);
    saveTimer = null;
    const snapshot = { ...draft };
    const id = snapshot.streamTemplateId;
    saving = saving.then(async () => {
        const result = await window.lbcbot.saveStreamTemplate(id, wireTemplate(snapshot));
        const stillOpen = draft && draft.streamTemplateId === id;
        if (!result || !result.ok) {
            if (stillOpen) setSaveState('error', reasonOf(result, 'Could not save — see Activity.'));
            if (stillOpen) setTemplateStatus(reasonOf(result, 'Could not save — see Activity.'));
            return;
        }
        const saved = result.data || snapshot;
        templates = templates.map((t) => (t.streamTemplateId === id ? { ...t, ...saved } : t));
        if (stillOpen) {
            // Keep what was typed since this save left; take the server's copy for what it changes (cleaned tags).
            if (!saveTimer) setSaveState('saved');
            setTemplateStatus('');
        }
        renderTemplateList();
    });
    return saving;
}

/* ---------- category picker (Twitch) */

let categoryTimer = null;
let categoryResults = [];
let categoryCursor = -1;
let categorySeq = 0;

function renderCategory() {
    const picked = el('tw-category-picked');
    const clear = el('tw-category-clear');
    const search = el('tw-category-search');
    const has = draft && draft.twitchCategory;
    picked.hidden = !has;
    clear.hidden = !has;
    search.hidden = !!has;
    el('tw-category').value = '';
    picked.textContent = '';
    if (!has) return;
    const art = boxArtUrl(draft.twitchCategoryId, 36, 48);
    const slot = tplEl('span', 'plan__catart');
    if (art) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = art;
        img.addEventListener('error', () => { slot.innerHTML = TPL_ICON.grid; });
        slot.appendChild(img);
    } else {
        slot.innerHTML = TPL_ICON.grid;
    }
    const label = draft.twitchCategoryYear ? `${draft.twitchCategory} (${draft.twitchCategoryYear})` : draft.twitchCategory;
    picked.append(slot, tplEl('span', 'plan__catname', label));
    picked.title = 'Change the category';
}

function openCategorySearch() {
    el('tw-category-picked').hidden = true;
    el('tw-category-clear').hidden = true;
    el('tw-category-search').hidden = false;
    const input = el('tw-category');
    input.value = '';
    input.focus();
}

function closeCategoryMenu() {
    const menu = el('tw-category-menu');
    menu.hidden = true;
    menu.textContent = '';
    el('tw-category').setAttribute('aria-expanded', 'false');
    categoryResults = [];
    categoryCursor = -1;
}

function drawCategoryMenu(message) {
    const menu = el('tw-category-menu');
    menu.textContent = '';
    if (message) {
        menu.appendChild(tplEl('li', 'plan__catnote', message));
    }
    // Two categories with one name (Spyro 1998 vs 2018) can only be told apart by their pictures, so say "this one".
    categoryResults.forEach((game, index) => {
        const li = tplEl('li', `plan__catopt${index === categoryCursor ? ' is-cursor' : ''}`);
        li.setAttribute('role', 'option');
        const slot = tplEl('span', 'plan__catart plan__catart--big');
        const url = game.box_art_url ? game.box_art_url.replace('{width}', '48').replace('{height}', '64') : boxArtUrl(game.id, 48, 64);
        if (url) {
            const img = document.createElement('img');
            img.alt = '';
            img.src = url;
            slot.appendChild(img);
        }
        li.append(slot, tplEl('span', 'plan__catname', game.name));
        // mousedown, not click: the input's blur would close the menu before a click lands.
        li.addEventListener('mousedown', (event) => {
            event.preventDefault();
            pickCategory(game);
        });
        menu.appendChild(li);
    });
    menu.hidden = !message && !categoryResults.length;
    el('tw-category').setAttribute('aria-expanded', String(!menu.hidden));
}

function pickCategory(game) {
    closeCategoryMenu();
    editDraft({ twitchCategory: game.name, twitchCategoryId: game.id, twitchCategoryYear: null });
    renderCategory();
}

function onCategoryInput() {
    const typed = el('tw-category').value.trim();
    clearTimeout(categoryTimer);
    if (typed.length < 2) {
        el('tw-category-spin').hidden = true;
        closeCategoryMenu();
        return;
    }
    el('tw-category-spin').hidden = false;
    const seq = ++categorySeq;
    // Debounced: this is a Twitch API call per keystroke otherwise.
    categoryTimer = setTimeout(async () => {
        const results = await window.lbcbot.searchTwitchCategories(typed);
        if (seq !== categorySeq) return; // a later keystroke owns the menu now
        el('tw-category-spin').hidden = true;
        categoryResults = (results || []).slice(0, 8);
        categoryCursor = categoryResults.length ? 0 : -1;
        drawCategoryMenu(categoryResults.length ? null : 'No matching category');
    }, 300);
}

function onCategoryKey(event) {
    const menu = el('tw-category-menu');
    if (event.key === 'Escape') {
        if (!menu.hidden) {
            closeCategoryMenu();
        } else if (draft && draft.twitchCategory) {
            renderCategory();
        }
        return;
    }
    if (menu.hidden || !categoryResults.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        categoryCursor = (categoryCursor + step + categoryResults.length) % categoryResults.length;
        drawCategoryMenu(null);
    } else if (event.key === 'Enter' && categoryCursor >= 0) {
        event.preventDefault();
        pickCategory(categoryResults[categoryCursor]);
    }
}

/* ---------- tags as chips */

/**
 * One chip box per platform. Typing a comma or Enter turns the text into a chip; Backspace in an empty box removes
 * the last; pasting "a, b, c" makes three. Twitch's rules are applied as you type (letters and numbers, 25 long,
 * 10 at most), the same cleaning the website does.
 */
function tagBox({ boxId, field, clean, limitReached }) {
    const box = el(boxId);
    const input = tplEl('input', 'plan__taginput');
    input.type = 'text';
    input.id = `${boxId}-input`;
    input.spellcheck = false;
    input.autocomplete = 'off';

    const list = () => csvToList(draft && draft[field]);
    const save = (tags) => editDraft({ [field]: tags.join(', ') });

    function add(raw, refocus = true) {
        const tags = list();
        raw.split(',').map(clean).filter(Boolean).forEach((tag) => {
            if (limitReached(tags, tag)) return;
            if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
        });
        save(tags);
        input.value = '';
        render();
        if (refocus) input.focus();
    }

    function render() {
        box.textContent = '';
        list().forEach((tag, index) => {
            const chip = tplEl('span', 'plan__chip');
            chip.appendChild(tplEl('span', null, tag));
            const remove = iconButton('plan__chipx', `Remove ${tag}`, TPL_ICON.x);
            remove.addEventListener('click', () => {
                const tags = list();
                tags.splice(index, 1);
                save(tags);
                render();
                input.focus();
            });
            chip.appendChild(remove);
            box.appendChild(chip);
        });
        input.placeholder = '';
        box.appendChild(input);
    }

    input.addEventListener('keydown', (event) => {
        if ((event.key === 'Enter' || event.key === ',') && input.value.trim()) {
            event.preventDefault();
            add(input.value);
        } else if (event.key === 'Backspace' && !input.value && list().length) {
            const tags = list();
            tags.pop();
            save(tags);
            render();
            input.focus();
        }
    });
    input.addEventListener('paste', (event) => {
        const text = (event.clipboardData || window.clipboardData).getData('text');
        if (text && text.includes(',')) {
            event.preventDefault();
            add(text);
        }
    });
    // A tag typed and left without a comma still counts.
    input.addEventListener('blur', () => { if (input.value.trim()) add(input.value, false); });
    box.addEventListener('mousedown', (event) => {
        if (event.target === box) {
            event.preventDefault();
            input.focus();
        }
    });
    return { render };
}

const twitchTags = tagBox({
    boxId: 'tw-tags',
    field: 'twitchTags',
    clean: (raw) => raw.replace(/[^\p{L}\p{N}]/gu, '').slice(0, TWITCH_TAG_LEN),
    limitReached: (tags) => tags.length >= TWITCH_TAGS_MAX,
});
const youtubeTags = tagBox({
    boxId: 'yt-tags',
    field: 'youtubeTags',
    clean: (raw) => raw.trim().replace(/[<>]/g, ''),
    limitReached: (tags, tag) => [...tags, tag].join(',').length > YOUTUBE_TAGS_CHARS,
});

/* ---------- actions */

async function applyTemplate(id) {
    const current = applyStates.get(id);
    if (current && current.state === 'busy') return;
    // Apply what is on screen, not what was last saved.
    if (draft && draft.streamTemplateId === id) await flushSave();
    applyStates.set(id, { state: 'busy' });
    redrawApply(id);
    const result = await window.lbcbot.applyStreamTemplate(id);
    let next;
    if (!result || !result.ok) {
        next = { state: 'error', message: reasonOf(result, 'Could not apply — see Activity.') };
    } else {
        /*
         * One platform per template, so one outcome matters; but read both, not an overall verdict, in case a legacy
         * template still carries the two.
         */
        const outcomes = ['twitch', 'youtube'].map((p) => result.data && result.data[p]).filter((o) => o && o.attempted);
        const failed = outcomes.filter((o) => !o.ok);
        next = !outcomes.length
            ? { state: 'error', message: 'Nothing in this template to apply.' }
            : failed.length
                ? { state: 'error', message: failed.map((o) => o.message).join(' ') }
                : { state: 'ok' };
    }
    applyStates.set(id, next);
    redrawApply(id);
    // The tick or cross flashes, then the button is ready again; a failure's reason stays under the name until the
    // next Apply, so it can still be read after looking away.
    setTimeout(() => {
        if (applyStates.get(id) !== next) return;
        if (next.state === 'ok') applyStates.delete(id);
        else applyStates.set(id, { state: 'idle', message: next.message });
        redrawApply(id);
    }, next.state === 'ok' ? FLASH_MS : FLASH_MS * 2);
}

function redrawApply(id) {
    renderTemplateList();
    const open = draft && templates.find((t) => t.streamTemplateId === draft.streamTemplateId);
    const partner = partnerOf(open);
    if (open && partner && (partner.streamTemplateId === id || open.streamTemplateId === id)) {
        drawApplyPair(el('template-apply-both'), open, partner, true);
    }
    if (draft && draft.streamTemplateId === id) {
        drawApply(el('template-apply'), id, true);
        const st = applyStates.get(id);
        setTemplateStatus(st && st.message ? st.message : '');
    }
}

async function createTemplate(body, focusTitle) {
    const result = await window.lbcbot.saveStreamTemplate(null, body);
    if (!result || !result.ok || !result.data) {
        setTemplateStatus(reasonOf(result, 'Could not make the template — see Activity.'));
        return null;
    }
    await refreshTemplates(result.data.streamTemplateId);
    if (focusTitle) {
        el(result.data.platform === 'YOUTUBE' ? 'yt-title' : 'tw-title').focus();
    }
    return result.data;
}

/** New: one click with one platform linked; with two, a small menu picks which (as on the website). */
function onNewTemplate(event, anchor) {
    const menu = el('template-new-menu');
    if (linkedPlatforms.length < 2) {
        flushSave();
        createTemplate({ name: 'Untitled', platform: linkedPlatforms[0] || 'TWITCH' }, true);
        return;
    }
    if (!menu.hidden) {
        menu.hidden = true;
        return;
    }
    menu.textContent = '';
    linkedPlatforms.forEach((platform) => {
        const item = tplEl('button', `plan__menuitem plan__menuitem--${platform.toLowerCase()}`);
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.innerHTML = ICON[platform.toLowerCase()] || '';
        item.appendChild(tplEl('span', null, `${PLATFORM_LABELS[platform]} template`));
        item.addEventListener('click', () => {
            menu.hidden = true;
            flushSave();
            createTemplate({ name: 'Untitled', platform }, true);
        });
        menu.appendChild(item);
    });
    // Under whichever + was pressed: the header's, or the empty list's ghost row.
    menu.classList.toggle('is-ghost', anchor !== el('template-new'));
    menu.hidden = false;
    event.stopPropagation();
}

async function duplicateTemplate() {
    if (!draft) return;
    await flushSave();
    const copy = wireTemplate(draft);
    delete copy.streamTemplateId;
    delete copy.sortOrder;
    delete copy.linkedTemplateId;
    const made = await createTemplate(copy, false);
    if (made) setSaveState('saved');
}

/** Delete at once, then offer Undo along the bottom — no confirm for something that can be put back. */
async function deleteTemplate() {
    if (!draft) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    const gone = { ...draft };
    const result = await window.lbcbot.deleteStreamTemplate(gone.streamTemplateId);
    if (!result || !result.ok) {
        setTemplateStatus(reasonOf(result, 'Could not delete — see Activity.'));
        return;
    }
    applyStates.delete(gone.streamTemplateId);
    selectedTemplateId = null;
    fillTemplateForm(null);
    await refreshTemplates(null);
    showUndo(`Deleted “${rowLines(gone)[0]}”`, async () => {
        // Back where it was in the list: the old sort order goes with it, and its pair if the partner is still there.
        const body = wireTemplate(gone);
        delete body.streamTemplateId;
        delete body.linkedTemplateId;
        const made = await createTemplate(body, false);
        const partner = gone.linkedTemplateId;
        if (made && partner != null && templates.some((t) => t.streamTemplateId === partner && t.linkedTemplateId == null)) {
            const result = await window.lbcbot.linkStreamTemplate(made.streamTemplateId, partner);
            if (result && result.ok) takeLinks(result.data);
        }
    });
}

/** The snack along the bottom, with Undo running `action` (a delete, a link). */
function showUndo(text, action) {
    undoTemplate = action;
    el('template-snack-text').textContent = text;
    el('template-snack').hidden = false;
    clearTimeout(undoTimer);
    undoTimer = setTimeout(hideUndo, UNDO_MS);
}

function hideUndo() {
    clearTimeout(undoTimer);
    el('template-snack').hidden = true;
    undoTemplate = null;
}

async function undoLast() {
    const action = undoTemplate;
    hideUndo();
    if (action) await action();
}

async function refreshTemplates(selectId) {
    const loaded = await window.lbcbot.getStreamTemplates();
    templates = Array.isArray(loaded) ? loaded : [];
    if (selectId !== undefined) {
        selectedTemplateId = selectId;
    }
    if (selectedTemplateId && !templates.some((t) => t.streamTemplateId === selectedTemplateId)) {
        selectedTemplateId = null;
    }
    // A refresh while typing keeps what was typed: the draft is newer than the server's copy until it saves.
    const keepDraft = saveTimer && draft && draft.streamTemplateId === selectedTemplateId;
    if (!keepDraft) {
        fillTemplateForm(templates.find((t) => t.streamTemplateId === selectedTemplateId) || null);
    }
    renderTemplateList();
}

function wireTemplates() {
    const ytCategory = el('yt-category');
    YT_CATEGORIES.forEach(([id, label]) => {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = label;
        ytCategory.appendChild(option);
    });

    el('template-new').addEventListener('click', (event) => onNewTemplate(event, el('template-new')));
    document.addEventListener('click', (event) => {
        const menu = el('template-new-menu');
        if (!menu.hidden && !menu.contains(event.target)) menu.hidden = true;
        const linkMenu = el('template-link-menu');
        if (!linkMenu.hidden && !linkMenu.contains(event.target)) linkMenu.hidden = true;
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            el('template-new-menu').hidden = true;
            el('template-link-menu').hidden = true;
        }
    });

    el('tw-title').addEventListener('input', (e) => editDraft({ twitchTitle: e.target.value.replace(/\n/g, ' ') }));
    el('yt-title').addEventListener('input', (e) => editDraft({ youtubeTitle: e.target.value.replace(/\n/g, ' ') }));
    // A title is one line: Enter would put a newline in it, so it does nothing.
    ['tw-title', 'yt-title'].forEach((id) => {
        el(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
    });
    el('yt-description').addEventListener('input', (e) => editDraft({ youtubeDescription: e.target.value }));
    el('yt-category').addEventListener('change', (e) => editDraft({ youtubeCategoryId: e.target.value }));
    el('yt-language').addEventListener('input', (e) => editDraft({ youtubeLanguage: e.target.value }));
    el('yt-synthetic').addEventListener('change', (e) => editDraft({ youtubeSyntheticMedia: e.target.checked }));

    el('tw-category').addEventListener('input', onCategoryInput);
    el('tw-category').addEventListener('keydown', onCategoryKey);
    el('tw-category').addEventListener('blur', () => {
        setTimeout(() => {
            closeCategoryMenu();
            el('tw-category-spin').hidden = true;
            // Left without picking: show the category it already had.
            if (draft && draft.twitchCategory) renderCategory();
        }, 0);
    });
    el('tw-category-picked').addEventListener('click', openCategorySearch);
    el('tw-category-clear').addEventListener('click', () => {
        editDraft({ twitchCategory: null, twitchCategoryId: null, twitchCategoryYear: null });
        renderCategory();
    });

    el('template-apply').addEventListener('click', () => { if (draft) applyTemplate(draft.streamTemplateId); });
    el('template-duplicate').addEventListener('click', duplicateTemplate);
    el('template-delete').addEventListener('click', deleteTemplate);
    el('template-undo').addEventListener('click', undoLast);
    el('template-link').addEventListener('click', openLinkMenu);
    el('template-apply-both').addEventListener('click', () => {
        const open = draft && templates.find((t) => t.streamTemplateId === draft.streamTemplateId);
        const partner = partnerOf(open);
        if (partner) applyPair(open, partner);
    });
    el('template-linked').addEventListener('click', () => {
        const partner = partnerOf(draft && templates.find((t) => t.streamTemplateId === draft.streamTemplateId));
        if (partner) selectTemplate(partner.streamTemplateId);
    });

    // Leaving the pane or the app saves what is waiting.
    window.addEventListener('beforeunload', () => { flushSave(); });
    document.querySelectorAll('.nav__item').forEach((b) => b.addEventListener('click', () => flushSave()));
}

function wire() {
    wireAccountMenu();
    window.lbcbot.onAddAccountDone((outcome) => {
        addNote = outcome.ok ? null : { text: outcome.error, bad: true };
        renderAccounts();
    });

    el('refresh-platforms').addEventListener('click', refreshPlatforms);
    el('open-integrations').addEventListener('click', () => window.lbcbot.openIntegrations());

    wireObs();

    // Pasting the Connection URL is the whole setup — no button press needed. Enter or Connect does the same.
    el('gs-connect').addEventListener('click', connectGreenSplit);
    el('gs-disconnect').addEventListener('click', () => window.lbcbot.disconnectGreenSplit());
    el('gs-forget').addEventListener('click', async () => {
        await window.lbcbot.forgetGreenSplit();
        el('gs-url').value = '';
        setGreenSplitHint(null);
    });
    el('gs-url').addEventListener('paste', () => setTimeout(connectGreenSplit, 0));
    el('gs-url').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') connectGreenSplit();
    });
    el('gs-url').addEventListener('input', () => setGreenSplitHint(null));
    el('gs-port').addEventListener('change', () => {
        const port = Number(el('gs-port').value.trim());
        if (Number.isInteger(port) && port > 0 && port < 65536) {
            window.lbcbot.updateSettings({ greensplitLivesplitPort: port });
        } else {
            // Not a port: put the saved one back rather than keep something that can never connect.
            el('gs-port').value = el('gs-port').dataset.saved || '';
        }
    });

    el('refresh-overlays').addEventListener('click', refreshOverlays);
    wireSceneMenu();

    el('refresh-dashboards').addEventListener('click', refreshDashboards);
    // No dashboards: no id, so the main process opens the website's dashboard list, which makes a first one.
    el('open-dashboard').addEventListener('click', () => openDashboardFromPane(null));

    const persist = () => window.lbcbot.updateSettings({
        forwardObsEvents: el('forward-events').checked,
        autoConnectObs: el('auto-connect').checked,
        forwardGreensplitEvents: el('gs-forward').checked,
        autoConnectGreensplit: el('gs-auto-connect').checked,
        testTools: el('test-tools').checked,
    });
    ['forward-events', 'auto-connect', 'gs-forward', 'gs-auto-connect', 'test-tools']
        .forEach((id) => el(id).addEventListener('change', persist));

    el('check-updates').addEventListener('click', async () => {
        el('update-status').textContent = 'Checking…';
        applyUpdateStatus(await window.lbcbot.checkForUpdates());
    });
    el('download-update').addEventListener('click', async () => {
        const result = await window.lbcbot.openUpdateDownload();
        if (!result || !result.ok) el('update-status').textContent = (result && result.error) || "Couldn't open the download.";
    });
    el('restart-update').addEventListener('click', async () => {
        el('restart-update').disabled = true;
        // Said in place and painted before the app quits for the silent install: two frames, not a timer.
        el('update-status').textContent = installingLine(lastUpdateStatus && lastUpdateStatus.version);
        await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); });
        const result = await window.lbcbot.restartForUpdate();
        if (!result || !result.ok) {
            el('restart-update').disabled = false;
            el('update-status').textContent = (result && result.error) || 'Could not start the update.';
        }
    });

    window.lbcbot.onState(applyState);
    window.lbcbot.onUpdateStatus(applyUpdateStatus);
    window.lbcbot.onLog(appendLog);
    window.lbcbot.onObsStatus((status) => {
        // The sidebar's OBS line: on while any OBS is connected.
        setStatus('obs', (status.connections || []).some((c) => c.connected));
        applyObsStatus(status);
    });
    window.lbcbot.onGreenSplitStatus(applyGreenSplitStatus);
}

(async function init() {
    wireNav();
    wire();
    wireTemplates();
    const { logLines, update } = await window.lbcbot.getState();
    (logLines || []).forEach(appendLog);
    // Pulled rather than waited for: the first check can finish before this window mounts, and an update sitting
    // ready to install must not be invisible until the next six-hour tick.
    applyUpdateStatus(update);
    fillTemplateForm(null);
    await refreshOverlays();
    await refreshDashboards();
    await refreshPlatforms();
    await refreshTemplates();
})();
