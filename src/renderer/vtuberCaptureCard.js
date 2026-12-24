/*
 * The VTuber page's Capture card (HANDOFF-vtuber-capture CAP-2, capture-plan.md §2.1 "One button"): shown with the app's test tools on, and
 * always while a session runs. Every camera with a small preview, a check to include it and the Front pick (the camera the model's input
 * comes from); Record and Stop; while it records the time, each camera's frames a second and drops, the disk left, and the move prompter
 * (the move list main holds, advanced by its timer or a key: → next, ← back, Space pause). Each move's start and end goes to main as a mark.
 *
 * <p>Main records (main/vtuberCapture.js, its own hidden window) and names every file; this page only asks. Before Record the previews are
 * this page's own small streams, shown only while the page is on screen; Record lets them go first, so the capture window opens each camera
 * at its full size, and while it records the previews are the recorded frames themselves (main passes on a small JPEG twice a second).
 * The live tracker starts (again) after the cameras opened, on the Front camera, so its readings go into the session's live record.
 *
 * <p>CAP-R: a second button records while he streams (stream mode: no prompter, the window may be minimised; one click on, Stop off,
 * never on by itself). A hint says which camera is OBS's and how to share it (OBS's Virtual Camera, set to that one webcam). After each
 * session the quick report's lines (main/vtuberCaptureReport.js) show under the bar until the next Record.
 *
 * <p>CAP-S: virtual cameras (OBS's, NVIDIA Broadcast's…) start unticked; the ticks and Front are saved in main by each camera's name, so the
 * page and the app can close and open again; the hours count only the ticked cameras, at their measured bytes an hour; "Use at most N GB" caps
 * the recordings. A camera that failed (OBS's before its Virtual Camera is started) is tried again every few seconds, and by the refresh
 * button (vtuberCaptureCams.js holds the list's rules).
 */

const api = window.lbcbot.vtuber.capture;
const C = window.vtuberCaptureCams;
const $ = (id) => document.getElementById(id);
const PREVIEW = { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 15, max: 15 } };
const TICK_MS = 200;
const sessionNow = () => performance.timeOrigin + performance.now();

const card = {
    on: false, running: false, starting: false, picked: false, ending: false,
    /** { key, kind 'device' | 'standin', id, i, name, include, k (its number in the session, or null), stream, opening, why, el } */
    cams: [], front: null,
    /** The ticks and Front as saved in main ({ name: ticked }, a name), and the cap (GB). */
    picks: {}, savedFront: null, capGb: 250, capMin: 1, capMax: 100000, retryT: null,
    moves: [], disk: null, status: null, msg: '', bad: false, mode: 'moves', reportId: null, report: null,
    /** CAP-7p: the last finished session as main reads it ({ id, startMs, ms, cameras, phone: { k, line } | null }), and its phone video's add. */
    last: null, phone: { busy: false, done: 0, msg: '', bad: false },
    p: { i: -1, paused: false, done: false, due: 0, len: 1 }, t0: 0, timer: null,
    /** The tracker as this session found it: { started, wasOn, starting, held (the last session's wasOn, while it still had the tracker) }, one per session (a late start of the last never touches the next's). */
    tk: null,
};
/** How long Record waits on a preview still opening (a camera prompt left open, a hung camera) before it goes on without it. */
const OPEN_WAIT_MS = 2000;
/** OBS's own camera, as each system lists it. */
const OBS_CAM = C.OBS;
const BUSY = C.BUSY;
let tracker = null;

/** `t`: the VTuber page's tracker: { on(), start(cameraId|null), stop(), onScreen() }. */
export function initCaptureCard(t) {
    tracker = t;
    wire();
    refresh();
}

/* ---- What main says ------------------------------------------------------------------------------------------------------------------ */

const included = () => card.cams.filter((c) => c.include);

/** What main is asked for the disk: the ticked cameras' names, for their measured rates. */
const diskAsk = () => ({ names: included().map((c) => c.name) });

async function refresh() {
    const g = await api.get(diskAsk()).catch(() => null);
    card.on = !!(g && g.on);
    if (card.on) {
        card.moves = Array.isArray(g.moves) ? g.moves : [];
        card.disk = g.disk || null;
        card.standins = Array.isArray(g.standins) ? g.standins : [];
        takePrefs(g.prefs);
        takeLast(g.last);
        if (g.status && g.status.running && !card.running) { card.running = true; card.status = g.status; }
    }
    // (The hours for the cameras just listed, as ticked: read again however they came out.)
    card.diskNames = null;
    await listCams();
}

function takePrefs(p) {
    if (!p) return;
    card.picks = p.picks && typeof p.picks === 'object' ? { ...p.picks } : {};
    card.savedFront = typeof p.front === 'string' ? p.front : null;
    if (Number.isInteger(p.capGb)) card.capGb = p.capGb;
    if (Number.isInteger(p.min)) card.capMin = p.min;
    if (Number.isInteger(p.max)) card.capMax = p.max;
}

/** Save a choice in main (autosaved: a tick, Front, the cap). */
function save(choices) {
    return api.prefs(choices).then((r) => { if (r && r.ok) takePrefs(r.prefs); return r; }).catch(() => null);
}

async function listCams() {
    // (Listings can overlap (a refresh, a devicechange): the newest wins, an older one that ends later is dropped.)
    const seq = card.listSeq = (card.listSeq || 0) + 1;
    let devices = [];
    try { devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId); } catch { /* none */ }
    if (seq !== card.listSeq) return;
    const r = C.listCams({ devices, standins: card.on ? card.standins || [] : [], picks: card.picks, savedFront: card.savedFront, old: card.cams, front: card.front });
    card.cams = r.cams;
    card.front = r.front;
    for (const c of r.gone) closePreview(c);
    if (!r.same) build();
    syncPreviews();
    paint();
    diskIfChanged();
}

/** The hours read again when the ticked cameras changed (a re-list; a camera that failed, or came back). */
function diskIfChanged() {
    if (card.on && included().map((c) => c.name).join('\n') !== card.diskNames) refreshDisk();
}

/** The refresh button: the cameras listed again, and every one that failed tried again. */
async function lookAgain() {
    if (busy()) return;
    await listCams();
    if (wantPreviews()) for (const c of card.cams) if (c.kind === 'device' && c.why && !c.opening && !c.stream) { c.tried = Date.now(); c.openP = openPreview(c); }
    refreshDisk();
}

const busy = () => card.running || card.starting || card.picked || card.ending;

/** A camera that failed, tried again every few seconds while the card is on screen and not recording: one at a time, only failed ones. */
function scheduleRetry() {
    const want = wantPreviews() && card.cams.some((c) => c.kind === 'device' && c.why && !c.stream);
    if (!want) { clearTimeout(card.retryT); card.retryT = null; return; }
    if (card.retryT) return;
    card.retryT = setTimeout(() => {
        card.retryT = null;
        const c = C.retryNext(card.cams, { now: Date.now(), onScreen: wantPreviews(), busy: busy() });
        if (c) { c.tried = Date.now(); c.openP = openPreview(c); }
        scheduleRetry();
    }, C.RETRY_MS);
}

/* ---- The cameras' tiles --------------------------------------------------------------------------------------------------------------- */

function build() {
    const box = $('vt-cap-cams');
    box.textContent = '';
    for (const c of card.cams) {
        const tile = document.createElement('div');
        tile.className = 'vt-cap__cam';
        tile.innerHTML = '<div class="vt-cap__pic"><video muted playsinline></video><canvas width="160" height="90"></canvas><span class="vt-cap__tag" hidden>OBS</span><span class="vt-cap__rate" hidden></span><p class="vt-cap__why" hidden></p></div>'
            + '<div class="vt-cap__row"><label class="vt-cap__inc"><input type="checkbox" /><span></span></label>'
            + '<label class="vt-cap__front" title="Front: the camera your avatar reads"><input type="radio" name="vt-cap-front" />Front</label></div>';
        const el = {
            tile, video: tile.querySelector('video'), canvas: tile.querySelector('canvas'), rate: tile.querySelector('.vt-cap__rate'), tag: tile.querySelector('.vt-cap__tag'),
            why: tile.querySelector('.vt-cap__why'), inc: tile.querySelector('.vt-cap__inc input'), name: tile.querySelector('.vt-cap__inc span'),
            frontBox: tile.querySelector('.vt-cap__front'), front: tile.querySelector('.vt-cap__front input'),
        };
        el.inc.addEventListener('change', () => {
            c.include = el.inc.checked; c.hand = true; c.auto = false;
            const was = card.front;
            if (!c.include && card.front === c.key) card.front = (included()[0] || {}).key || null;
            if (c.include && !included().some((x) => x.key === card.front)) card.front = c.key;
            // (Saved by name, so the next time the page or the app opens it's ticked as he left it.)
            const choice = {};
            if (C.savable(c.pick)) { card.picks[c.pick] = c.include; choice.picks = { [c.pick]: c.include }; }
            const f = card.cams.find((x) => x.key === card.front);
            if (card.front !== was && f && C.savable(f.pick)) { card.savedFront = f.pick; choice.front = f.pick; }
            if (Object.keys(choice).length) save(choice);
            card.msg = ''; paint(); refreshDisk();
        });
        el.front.addEventListener('change', () => {
            if (!el.front.checked) return;
            card.front = c.key;
            if (C.savable(c.pick)) { card.savedFront = c.pick; save({ front: c.pick }); }
            paint();
        });
        c.el = el;
        // (A camera kept through a re-list keeps its picture in its new tile.)
        if (c.stream) { el.video.srcObject = c.stream; el.video.play().catch(() => {}); }
        if (c.kind === 'standin') standinPicture(c);
        box.appendChild(tile);
    }
}

function standinPicture(c) {
    const cv = c.el.canvas, cx = cv.getContext('2d');
    cv.width = 320; cv.height = 180;
    cx.fillStyle = '#161a24'; cx.fillRect(0, 0, 320, 180);
    cx.fillStyle = '#6f7896'; cx.font = '14px system-ui, sans-serif'; cx.textAlign = 'center';
    cx.fillText('Stand-in camera', 160, 95);
}

async function refreshDisk() {
    if (card.running) return;
    card.diskNames = included().map((c) => c.name).join('\n');
    const g = await api.get(diskAsk()).catch(() => null);
    if (g && g.on) { card.disk = g.disk; takeLast(g.last); paint(); }
}

/* ---- CAP-7p: his phone's video, added to the last session -------------------------------------------------------------------------- */

/** The last session as main read it; a new one clears what was said about the one before. */
function takeLast(last) {
    const was = card.last ? card.last.id : null;
    card.last = last && typeof last.id === 'string' ? last : null;
    if (!card.phone.busy && (!card.last || card.last.id !== was)) card.phone = { busy: false, done: 0, msg: '', bad: false };
}

/** Main asks for the file in its own dialog, then reads, checks and copies it; the progress comes back by onPhone. */
async function addPhone() {
    const last = card.last;
    if (!last || last.phone || card.phone.busy || busy()) return;
    card.phone = { busy: true, done: 0, copying: false, msg: '', bad: false };
    paint();
    const r = await api.phoneAdd(last.id).catch(() => null);
    card.phone = { busy: false, done: 0, msg: '', bad: false };
    if (r && r.ok) { last.phone = { k: r.k, line: r.line }; last.cameras = (Number(last.cameras) || 0) + 1; } // (CAP-7p2: the phone counts)
    else if (!(r && r.canceled)) { card.phone.msg = (r && r.why) || "Couldn't add that video."; card.phone.bad = true; }
    paint();
}

async function removePhone() {
    const last = card.last;
    if (!last || !last.phone || card.phone.busy || busy()) return;
    card.phone = { ...card.phone, busy: true }; // (CAP-7p2: a second press meanwhile does nothing)
    const r = await api.phoneRemove(last.id, last.phone.k).catch(() => null);
    if (r && r.ok) { last.phone = null; last.cameras = Math.max(0, (Number(last.cameras) || 0) - 1); card.phone = { busy: false, done: 0, msg: '', bad: false }; } else card.phone = { busy: false, done: 0, msg: (r && r.why) || "Couldn't take it out.", bad: true };
    paint();
}

const when = (ms) => new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function paintPhone() {
    const box = $('vt-cap-last'), last = card.last, ph = card.phone;
    box.hidden = !last || card.running || card.starting || card.ending;
    if (box.hidden) return;
    const n = Number(last.cameras) || 0;
    $('vt-cap-last-what').textContent = `Last session: ${when(last.startMs)} · ${clock(last.ms / 1000)} · ${n} camera${n === 1 ? '' : 's'}`;
    const has = !!last.phone;
    const add = $('vt-cap-phone');
    add.hidden = has;
    add.disabled = ph.busy;
    $('vt-cap-phone-undo').hidden = !has;
    const copying = ph.busy && !!ph.copying;
    $('vt-cap-phone-bar').hidden = !copying;
    $('vt-cap-phone-bar').firstElementChild.style.width = `${Math.round(ph.done * 100)}%`;
    const msg = $('vt-cap-phone-msg');
    const text = copying ? `Copying the video… ${Math.floor(ph.done * 100)}%` : has ? last.phone.line : ph.msg;
    msg.textContent = text;
    msg.hidden = !text;
    msg.classList.toggle('is-bad', !copying && !has && ph.bad);
    $('vt-cap-phone-hint').hidden = has;
}

/* ---- Previews before Record ---------------------------------------------------------------------------------------------------------- */

const wantPreviews = () => card.on && !card.running && !card.starting && !!tracker && tracker.onScreen();

function syncPreviews() {
    const want = wantPreviews();
    for (const c of card.cams) {
        if (c.kind !== 'device') continue;
        if (want && !c.stream && !c.opening && !c.why) c.openP = openPreview(c);
        else if (!want) closePreview(c);
    }
    scheduleRetry();
}

async function openPreview(c) {
    c.opening = true;
    let stream = null, failed = null;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { ...PREVIEW, deviceId: { exact: c.id } }, audio: false });
    } catch (e) {
        failed = e || {};
    }
    c.opening = false;
    // (A session that has taken its picks owns the cameras: a late failure (its camera held by the capture window) changes nothing.)
    if (!stream && (card.picked || card.running)) return;
    if (!stream) {
        // (A camera that won't open is left out, unless he ticked it (here or saved): a Record would only get a session without it. Said in
        // words: OBS's camera with its Virtual Camera not started, another app holding it, or no picture.)
        C.settle(c, { err: failed, picks: card.picks });
        if (!c.include && card.front === c.key) card.front = (included()[0] || {}).key || null;
        paint();
        scheduleRetry();
        diskIfChanged();
        return;
    }
    if (!wantPreviews() || !card.cams.includes(c)) { stream.getTracks().forEach((t) => t.stop()); return; }
    C.settle(c, { stream, picks: card.picks });
    // (Back from a failure: his saved Front is his Front again, ticked.)
    if (c.include && (c.pick === card.savedFront || !included().some((x) => x.key === card.front))) card.front = c.key;
    c.stream = stream;
    c.el.video.srcObject = stream;
    c.el.video.play().catch(() => {});
    // (Labels come once a camera has been opened here: the names are read again.)
    if (/^Camera \d+$/.test(c.name)) listCams();
    paint();
    diskIfChanged();
}

function closePreview(c) {
    if (c.stream) c.stream.getTracks().forEach((t) => t.stop());
    c.stream = null;
    if (c.el) c.el.video.srcObject = null;
}

/* ---- Record and Stop ----------------------------------------------------------------------------------------------------------------- */

/** `mode`: 'moves' (the prompter's list) or 'stream' (quiet, while he streams). */
async function record(mode = 'moves') {
    if (!included().length || card.running || card.starting || card.phone.busy) return;
    card.mode = mode === 'stream' ? 'stream' : 'moves';
    card.reportId = null; card.report = null;
    if (card.disk && card.disk[card.mode] && card.disk[card.mode].canStart === false) return;
    card.starting = true;
    card.msg = 'Opening the cameras…'; card.bad = false;
    // (A last session's tracker still starting hasn't been put back: this session puts it back to how that one found it.)
    const prev = card.tk;
    const tk = { started: false, wasOn: false, starting: false, held: prev && prev.started ? prev.wasOn : null };
    card.tk = tk;
    paint();
    // (A preview still opening lets its camera go as it lands: each is waited for, so the capture window finds every camera free, but
    // never past OPEN_WAIT_MS: a stream that lands later stops itself, as the card is starting.)
    await Promise.race([Promise.all(card.cams.map((c) => c.openP)), new Promise((r) => setTimeout(r, OPEN_WAIT_MS))]);
    // (The picks taken after the wait: a preview that failed meanwhile has left its camera out.)
    const picks = included();
    card.picked = true;
    card.cams.forEach((c) => { c.k = null; c.why = c.kind === 'device' ? '' : c.why; closePreview(c); });
    if (!picks.length) { card.starting = false; card.picked = false; handBack(tk, tk.held); card.msg = "The recording didn't start: no camera opened."; card.bad = true; syncPreviews(); paint(); return; }
    paint();
    // (The live tracker lets its camera go too, so the capture window is first to open each camera, at its full size.)
    const wasOn = tk.held != null ? tk.held : tracker.on();
    if (tracker.on() && picks.some((c) => c.kind === 'device')) await tracker.stop();
    const front = picks.findIndex((c) => c.key === card.front);
    const r = await api.start({
        cameras: picks.map((c) => (c.kind === 'device' ? { deviceId: c.id, name: c.name } : { standin: c.i, name: c.name })),
        front: front >= 0 ? front : null, pageOrigin: performance.timeOrigin, pageNow: sessionNow(), mode: card.mode,
    }).catch((e) => ({ ok: false, why: String((e && e.message) || e) }));
    card.starting = false; card.picked = false;
    if (!r || !r.ok) {
        card.msg = (r && r.why) || "The recording didn't start."; card.bad = true;
        if (tk.held != null) handBack(tk, wasOn); else if (wasOn && !tracker.on()) tracker.start(null);
        syncPreviews(); paint();
        return;
    }
    picks.forEach((c, k) => { c.k = k; });
    (r.cameras || []).forEach((x) => { const c = picks[x.k]; if (c && x.state !== 'on') c.why = `Won't record: ${x.why || 'it did not open'}`; });
    card.running = true; card.t0 = performance.now(); card.msg = ''; card.status = null;
    // (Off the button: Space is the prompter's pause from here, and must never press Stop.)
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    paint();
    // The tracker on the Front camera (a stand-in front: its own camera), for the session's live record.
    const fc = picks[front];
    if (!tracker.on() || (fc && fc.kind === 'device') || tk.held != null) {
        // (Marked before the wait: a session that ends while the tracker starts still puts it back as it was.)
        tk.started = true; tk.wasOn = wasOn; tk.starting = true;
        try {
            if (tracker.on()) await tracker.stop();
            await tracker.start(fc && fc.kind === 'device' ? fc.id : null);
        } catch { /* said below: it isn't on */ }
        tk.starting = false;
        // (A newer session has taken over putting the tracker back as this one found it (its `held`): never stopped under it.)
        if (card.tk !== tk) { tk.started = false; return; }
        if (!card.running) { putTrackerBack(tk); return; }
        if (!tracker.on()) { card.msg = "The face reader didn't start: only the video is recorded."; card.bad = true; }
    }
    if (!card.running) return;
    // (Stream mode: no prompter, only the clock.)
    if (card.mode !== 'stream') goTo(0, 'button');
    clearInterval(card.timer);
    card.timer = setInterval(tick, TICK_MS);
}

async function stopRec() {
    if (!card.running || card.ending) return;
    card.ending = true;
    if (card.p.i >= 0 && !card.p.paused && !card.p.done) await mark(null, 'stop');
    paint();
    const r = await api.stop().catch(() => null);
    ended(r, false);
}

/** A session that never ran, after a last one still starting the tracker: it puts the tracker back as that one found it. */
function handBack(tk, wasOn) {
    if (tk.held == null) return;
    tk.started = true; tk.wasOn = wasOn;
    putTrackerBack(tk);
}

/** The tracker as it was before Record: off, or on its own saved camera (not the Front camera it was moved to). */
function putTrackerBack(tk) {
    if (!tk || !tk.started) return;
    tk.started = false;
    const wasOn = tk.wasOn;
    Promise.resolve(tracker.stop()).then(() => (wasOn && !card.running && !card.starting ? tracker.start(null) : null)).catch(() => {});
}

/** The session over (Stop, or main stopped it: a full disk, a camera gone). */
function ended(r, byItself) {
    clearInterval(card.timer);
    card.timer = null;
    card.running = false; card.ending = false;
    card.p = { i: -1, paused: false, done: false, due: 0, len: 1 };
    const secs = r && Number.isFinite(r.seconds) ? r.seconds : (performance.now() - card.t0) / 1000;
    const n = r && Array.isArray(r.cameras) ? r.cameras.length : 0;
    card.msg = byItself && r && r.why ? `Stopped: ${r.why}. Saved ${clock(secs)}.` : `Saved ${clock(secs)} from ${n} camera${n === 1 ? '' : 's'}.`;
    card.bad = !!(byItself && r && r.why && r.why !== 'stopped');
    // (The quick report follows in a few seconds, for a session that kept frames.)
    card.reportId = r && r.id && Array.isArray(r.cameras) && r.cameras.some((c) => c.kept > 0) ? r.id : null;
    card.report = r && r.report ? r.report : null;
    if (card.tk && !card.tk.starting) putTrackerBack(card.tk);
    // (A stand-in's tile back to its picture: the last thumb drawn over it was the session's.)
    card.cams.forEach((c) => { if (c.kind === 'device') c.why = ''; else if (c.el) standinPicture(c); });
    syncPreviews();
    refreshDisk();
    paint();
}

/* ---- The prompter --------------------------------------------------------------------------------------------------------------------- */

function mark(move, by) {
    return api.mark(move, sessionNow(), by).catch(() => null);
}

function goTo(i, by) {
    const m = card.moves[i];
    if (!m || !card.running) return;
    mark(m.n, by);
    const len = Math.max(1, m.s) * 1000;
    card.p = { i, paused: false, done: false, due: performance.now() + len, len };
    paint();
}

function next(by) {
    if (!card.running || card.p.done || card.p.i < 0) return;
    if (card.p.paused) { goTo(Math.min(card.p.i + 1, card.moves.length - 1), by); return; }
    if (card.p.i < card.moves.length - 1) { goTo(card.p.i + 1, by); return; }
    mark(null, 'done');
    card.p.done = true;
    paint();
}

function back() {
    if (!card.running || card.p.i < 0) return;
    goTo(card.p.done ? card.moves.length - 1 : Math.max(0, card.p.i - 1), 'back');
}

function pause() {
    if (!card.running || card.p.done || card.p.i < 0) return;
    // (Again: the move from its start, a new mark.)
    if (card.p.paused) { goTo(card.p.i, 'button'); return; }
    mark(null, 'pause');
    card.p.paused = true;
    paint();
}

function tick() {
    if (!card.running) return;
    if (!card.p.paused && !card.p.done && card.p.i >= 0 && performance.now() >= card.p.due) next('timer');
    paintClock();
}

function onKey(e) {
    if (!card.running || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !tracker.onScreen()) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName))) return;
    const act = { ArrowRight: () => next('key'), ArrowLeft: back, ' ': pause }[e.key];
    if (!act) return;
    e.preventDefault();
    // (A key held down moves one step, not one a repeat.)
    if (!e.repeat) act();
}

/* ---- Drawing -------------------------------------------------------------------------------------------------------------------------- */

const clock = (s) => {
    const t = Math.max(0, Math.floor(s)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};

function paintClock() {
    const secs = card.running ? (performance.now() - card.t0) / 1000 : 0;
    $('vt-cap-time').textContent = clock(secs);
    $('nav-rec-time').textContent = clock(secs);
    const p = card.p;
    const left = p.paused || p.done ? 0 : Math.max(0, Math.min(1, 1 - (p.due - performance.now()) / p.len));
    $('vt-cap-left').style.width = `${(p.done ? 1 : left) * 100}%`;
}

function paint() {
    const shown = card.on || card.running;
    $('vt-cap').hidden = !shown;
    $('nav-rec').hidden = !card.running;
    if (!shown) return;
    const st = card.status;
    // The disk: what's free and the hours it holds (recording: what's free now).
    const disk = $('vt-cap-disk');
    const d = card.disk;
    // (Recording: the session's own bytes an hour once it has run a minute; before: the ticked cameras' last measured rates, or the estimate.)
    const line = card.running ? C.diskLine(st && st.disk, true) : C.diskLine(d, false);
    const low = !card.running && line.low;
    const lowStream = !card.running && !!(d && d.stream && d.stream.canStart === false);
    disk.textContent = line.text;
    disk.title = card.running && st && st.disk ? (st.disk.measured ? 'At this session’s own rate' : 'At the estimate, until a minute has run') : '';
    const nearCap = card.running && st && st.disk && st.disk.by === 'cap' && Number.isFinite(st.disk.hours) && st.disk.hours < 0.25;
    disk.classList.toggle('is-bad', low || nearCap);
    // The cap and the refresh button, before Record only.
    const cap = $('vt-cap-cap');
    $('vt-cap-capbox').hidden = card.running || card.starting;
    if (document.activeElement !== cap) cap.value = String(card.capGb);
    cap.min = String(card.capMin); cap.max = String(card.capMax);
    $('vt-cap-again').hidden = card.running || card.starting || card.ending;
    $('vt-cap-none').hidden = card.cams.length > 0;
    $('vt-cap-cams').hidden = !card.cams.length;
    const busy = card.running || card.starting || card.ending;
    for (const c of card.cams) {
        const el = c.el;
        if (!el) continue;
        el.name.textContent = c.name;
        el.name.title = c.name;
        el.inc.checked = c.include;
        el.inc.disabled = busy;
        el.front.checked = card.front === c.key;
        el.front.disabled = busy;
        el.frontBox.classList.toggle('is-away', !c.include);
        el.tile.classList.toggle('is-out', !c.include);
        const live = card.running && c.k !== null;
        const sc = live && st && Array.isArray(st.cameras) ? st.cameras[c.k] : null;
        el.video.hidden = live || c.kind !== 'device';
        el.canvas.hidden = !el.video.hidden;
        if (sc && sc.state === 'on') {
            const dropped = Object.values(sc.dropped || {}).reduce((a, x) => a + x, 0);
            const eased = st.level > 0 ? ' · eased off' : st.mode === 'stream' && sc.still ? ' · still' : '';
            // (A camera slower than it promised, its exposure already tried: vtuberCapturePace.js.)
            const slow = !!(sc.pace && sc.pace.slow && sc.got) && !OBS_CAM.test(c.name);
            el.rate.textContent = `${sc.fps}${slow ? ` of ${Math.round(sc.got.frameRate)}` : ''} fps · ${dropped} dropped${eased}`;
            el.rate.title = slow ? 'This camera is slower than it should be. Turn off its low light compensation, or give it a USB port of its own on the back of the PC.' : '';
            el.rate.classList.toggle('is-bad', dropped > 0 || slow);
            el.rate.hidden = false;
        } else el.rate.hidden = true;
        const why = sc && sc.state !== 'on' && sc.state !== 'opening' ? `Won't record: ${sc.why || sc.state}` : c.why;
        el.why.textContent = why;
        el.why.hidden = !why;
        el.tag.hidden = !OBS_CAM.test(c.name);
    }
    // OBS's camera: which it is, and how to share his webcam with it (before Record only).
    const hint = $('vt-cap-hint');
    const obsCam = card.cams.some((c) => OBS_CAM.test(c.name)), taken = card.cams.some((c) => c.why === BUSY);
    hint.textContent = obsCam
        ? 'OBS Virtual Camera is your stream’s picture. Set it to your webcam alone: in OBS, Virtual Camera ⚙ → Output type: Source → your webcam.'
        : taken ? 'Is OBS using that camera? In OBS, Virtual Camera ⚙ → Output type: Source → that webcam, then Start Virtual Camera and pick OBS Virtual Camera here.' : '';
    hint.hidden = taken || obsCam ? card.running || card.starting : true;
    // Where the tape goes (CAP-7m), before Record only: it is put on before a session, not during one.
    $('vt-cap-tape').hidden = card.running || card.starting;
    // The bar: Record (or Stop), the time and the prompter's buttons.
    const rec = $('vt-cap-rec');
    rec.classList.toggle('is-running', card.running);
    rec.title = card.running ? 'Stop' : 'Record';
    rec.setAttribute('aria-label', rec.title);
    rec.disabled = card.starting || card.ending || (!card.running && card.phone.busy) || (!card.running && (!included().length || low));
    // Stream mode: its own button to start; Stop is the one Stop.
    const sb = $('vt-cap-stream');
    sb.hidden = card.running || card.starting;
    sb.disabled = card.starting || card.ending || (!card.running && card.phone.busy) || (!card.running && (!included().length || lowStream));
    $('vt-cap-time').hidden = !card.running;
    ['vt-cap-back', 'vt-cap-pause', 'vt-cap-next-btn'].forEach((id) => { $(id).hidden = !card.running; });
    $('vt-cap-pause').setAttribute('aria-pressed', String(card.p.paused));
    $('vt-cap-pause').title = card.p.paused ? 'Do this move again (Space)' : 'Pause the moves (Space)';
    $('vt-cap-pause').disabled = card.p.done;
    $('vt-cap-next-btn').disabled = card.p.done;
    // The prompter.
    const p = card.p, m = card.moves[p.i];
    $('vt-cap-prompt').hidden = !card.running || !m;
    $('vt-cap-prompt').classList.toggle('is-paused', p.paused);
    if (card.running && m) {
        $('vt-cap-n').textContent = p.done ? 'Done' : `${m.n}/${card.moves.length}`;
        $('vt-cap-move').textContent = p.done ? 'All the moves are done. Stop when you’re ready.' : m.text;
        const nx = card.moves[p.i + 1];
        $('vt-cap-next').textContent = p.done ? '' : p.paused ? 'Paused. Space does this move again.' : nx ? `Next: ${nx.text}` : 'Last move';
    }
    const msg = $('vt-cap-msg');
    let text = card.msg, bad = card.bad;
    let warn = false;
    // (A session that stopped by itself keeps saying why until he acts; then the reason there's no Record.)
    if (!card.running && !card.starting && low && !(card.bad && card.msg)) { text = line.why; bad = true; }
    else if (!card.running && !card.starting && lowStream && !(card.bad && card.msg)) { text = C.diskLine({ ...d, moves: d.stream }, false).why; bad = true; } else if (!card.running && !card.starting && !included().length && card.cams.length) text = 'Pick a camera.';
    else if (card.running && !text && st && st.level > 0) { text = 'Easing off so OBS stays smooth.'; warn = true; } else if (card.running && !text && card.mode === 'stream') text = 'Stream mode: recording quietly.';
    msg.textContent = text;
    msg.classList.toggle('is-bad', !!bad);
    msg.classList.toggle('is-warn', warn && !bad);
    // The quick report, under the bar until the next Record.
    const rep = $('vt-cap-report');
    const lines = card.report && Array.isArray(card.report.lines) ? card.report.lines : null;
    rep.textContent = '';
    if (!card.running && !card.starting && (lines || card.reportId)) {
        const items = lines ? (lines.length ? lines : [{ ok: false, text: "Couldn't check the recording." }]) : [{ ok: true, text: 'Checking what each camera saw…' }];
        for (const l of items) {
            const li = document.createElement('li');
            li.textContent = String(l.text || '');
            if (!l.ok) li.className = 'is-warn';
            rep.appendChild(li);
        }
        rep.hidden = false;
    } else rep.hidden = true;
    paintPhone();
    paintClock();
}

/* ---- Wiring --------------------------------------------------------------------------------------------------------------------------- */

function wire() {
    $('vt-cap-rec').addEventListener('click', () => (card.running ? stopRec() : record('moves')));
    $('vt-cap-stream').addEventListener('click', () => { if (!card.running) record('stream'); });
    $('vt-cap-again').addEventListener('click', lookAgain);
    $('vt-cap-phone').addEventListener('click', addPhone);
    $('vt-cap-phone-undo').addEventListener('click', removePhone);
    api.onPhone((p) => {
        if (!p || !card.phone.busy || !card.last || p.id !== card.last.id) return;
        card.phone.copying = p.phase === 'hash' || p.phase === 'copy';
        card.phone.done = Number.isFinite(p.done) ? Math.min(1, Math.max(0, p.done)) : 0;
        paintPhone();
    });
    // The cap, autosaved: a whole number of GB in range on Enter or leaving the box (never a part-typed one); anything else puts it back.
    const cap = $('vt-cap-cap');
    const saveCap = (final) => {
        const v = Number(cap.value);
        if (Number.isInteger(v) && v >= card.capMin && v <= card.capMax) {
            if (v !== card.capGb) { card.capGb = v; save({ capGb: v }).then(() => refreshDisk()); }
        } else if (final) cap.value = String(card.capGb);
    };
    cap.addEventListener('change', () => saveCap(true));
    $('vt-cap-back').addEventListener('click', back);
    $('vt-cap-pause').addEventListener('click', pause);
    $('vt-cap-next-btn').addEventListener('click', () => next('button'));
    window.addEventListener('keydown', onKey);
    window.addEventListener('lbcbot:test-tools', (e) => { if (!!e.detail !== card.on) refresh(); });
    navigator.mediaDevices.addEventListener('devicechange', () => { if (card.on) listCams(); });
    // (The previews only while the page is on screen; the cameras, the disk and what main offers read again each time it comes on.)
    let shownBefore = tracker.onScreen();
    const onShow = () => {
        const shown = tracker.onScreen();
        if (shown && !shownBefore && !card.running) refresh(); else syncPreviews();
        shownBefore = shown;
    };
    new MutationObserver(onShow).observe($('pane-vtuber'), { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', onShow);
    api.onStatus((st) => {
        if (!st) return;
        card.status = st;
        // (The report comes once the session's files are whole: the last session's row reads them again then, for its phone video.)
        if (!st.running && st.report && st.id === card.reportId) { if (!card.report) refreshDisk(); card.report = st.report; }
        if (!st.running && card.running && !card.ending) ended(st, true);
        else paint();
    });
    api.onThumb((k, data) => {
        const c = card.cams.find((x) => x.k === k);
        if (!card.running || !c || !c.el || !tracker.onScreen()) return;
        createImageBitmap(new Blob([data], { type: 'image/jpeg' })).then((bmp) => {
            // (A thumb still decoding when the session ended never paints over the tile's own picture.)
            if (!card.running || c.k !== k) { bmp.close(); return; }
            const cv = c.el.canvas;
            if (cv.width !== bmp.width || cv.height !== bmp.height) { cv.width = bmp.width; cv.height = bmp.height; }
            cv.getContext('2d').drawImage(bmp, 0, 0);
            bmp.close();
        }).catch(() => { /* not a picture */ });
    });
}

/** For the card's checks (tools/vtuber-capture-card-check.js): what it holds, in numbers. */
window.captureCardState = () => ({
    on: card.on, running: card.running, starting: card.starting, msg: card.msg, front: card.front, move: card.p.i, paused: card.p.paused, done: card.p.done,
    mode: card.mode, report: card.report, hint: $('vt-cap-hint').hidden ? '' : $('vt-cap-hint').textContent,
    disk: $('vt-cap-disk').textContent, capGb: card.capGb, retrying: !!card.retryT,
    last: card.last, phone: { ...card.phone, text: $('vt-cap-phone-msg').hidden ? '' : $('vt-cap-phone-msg').textContent, hint: !$('vt-cap-phone-hint').hidden },
    cams: card.cams.map((c) => ({ key: c.key, kind: c.kind, name: c.name, pick: c.pick, virtual: c.virtual, include: c.include, k: c.k, why: c.why, preview: !!c.stream, front: card.front === c.key })),
});
