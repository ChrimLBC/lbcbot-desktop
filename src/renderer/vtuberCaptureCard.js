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
 */

const api = window.lbcbot.vtuber.capture;
const $ = (id) => document.getElementById(id);
const PREVIEW = { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 15, max: 15 } };
const TICK_MS = 200;
const sessionNow = () => performance.timeOrigin + performance.now();

const card = {
    on: false, running: false, starting: false, picked: false, ending: false,
    /** { key, kind 'device' | 'standin', id, i, name, include, k (its number in the session, or null), stream, opening, why, el } */
    cams: [], front: null, picks: new Map(),
    moves: [], disk: null, status: null, msg: '', bad: false, mode: 'moves', reportId: null, report: null,
    p: { i: -1, paused: false, done: false, due: 0, len: 1 }, t0: 0, timer: null,
    /** The tracker as this session found it: { started, wasOn, starting, held (the last session's wasOn, while it still had the tracker) }, one per session (a late start of the last never touches the next's). */
    tk: null,
};
/** How long Record waits on a preview still opening (a camera prompt left open, a hung camera) before it goes on without it. */
const OPEN_WAIT_MS = 2000;
/** OBS's own camera, as each system lists it. */
const OBS_CAM = /OBS Virtual Camera|OBS-Camera/i;
const BUSY = 'Another app is using this camera.';
let tracker = null;

/** `t`: the VTuber page's tracker: { on(), start(cameraId|null), stop(), onScreen() }. */
export function initCaptureCard(t) {
    tracker = t;
    wire();
    refresh();
}

/* ---- What main says ------------------------------------------------------------------------------------------------------------------ */

const included = () => card.cams.filter((c) => c.include);

async function refresh() {
    const g = await api.get(Math.max(1, included().length)).catch(() => null);
    card.on = !!(g && g.on);
    if (card.on) {
        card.moves = Array.isArray(g.moves) ? g.moves : [];
        card.disk = g.disk || null;
        card.standins = Array.isArray(g.standins) ? g.standins : [];
        if (g.status && g.status.running && !card.running) { card.running = true; card.status = g.status; }
    }
    await listCams();
}

async function listCams() {
    let devices = [];
    try { devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId); } catch { /* none */ }
    const list = [
        ...devices.map((d, i) => ({ key: `d:${d.deviceId}`, kind: 'device', id: d.deviceId, name: d.label || `Camera ${i + 1}` })),
        ...(card.on ? card.standins || [] : []).map((s) => ({ key: `s:${s.i}`, kind: 'standin', i: s.i, name: `Stand-in ${s.i + 1} · ${s.fps} fps` })),
    ];
    const old = new Map(card.cams.map((c) => [c.key, c]));
    const same = list.length === card.cams.length && list.every((c, j) => card.cams[j].key === c.key);
    card.cams = list.map((c) => {
        const was = old.get(c.key);
        if (was) { was.name = c.name; return was; }
        return { ...c, include: card.picks.has(c.key) ? card.picks.get(c.key) : true, k: null, stream: null, opening: false, why: '', el: null };
    });
    for (const [key, c] of old) if (!card.cams.some((x) => x.key === key)) closePreview(c);
    if (!card.cams.some((c) => c.key === card.front)) card.front = (card.cams.find((c) => c.kind === 'device') || card.cams[0] || {}).key || null;
    if (!same) build();
    syncPreviews();
    paint();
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
        el.inc.addEventListener('change', () => { c.include = el.inc.checked; card.picks.set(c.key, c.include); if (!c.include && card.front === c.key) card.front = (included()[0] || {}).key || null; if (c.include && !included().some((x) => x.key === card.front)) card.front = c.key; card.msg = ''; paint(); refreshDisk(); });
        el.front.addEventListener('change', () => { if (el.front.checked) { card.front = c.key; paint(); } });
        c.el = el;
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
    const g = await api.get(Math.max(1, included().length)).catch(() => null);
    if (g && g.on) { card.disk = g.disk; paint(); }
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
        c.why = failed.name === 'NotReadableError' || failed.name === 'AbortError' ? BUSY : "This camera won't open.";
        // (A camera that won't open is left out, unless it was picked by hand: a Record would only get a session without it.)
        if (!card.picks.has(c.key)) {
            c.include = false;
            if (card.front === c.key) card.front = (included()[0] || {}).key || null;
        }
        paint();
        return;
    }
    if (!wantPreviews() || !card.cams.includes(c)) { stream.getTracks().forEach((t) => t.stop()); return; }
    c.stream = stream;
    c.el.video.srcObject = stream;
    c.el.video.play().catch(() => {});
    // (Labels come once a camera has been opened here: the names are read again.)
    if (/^Camera \d+$/.test(c.name)) listCams();
    paint();
}

function closePreview(c) {
    if (c.stream) c.stream.getTracks().forEach((t) => t.stop());
    c.stream = null;
    if (c.el) c.el.video.srcObject = null;
}

/* ---- Record and Stop ----------------------------------------------------------------------------------------------------------------- */

/** `mode`: 'moves' (the prompter's list) or 'stream' (quiet, while he streams). */
async function record(mode = 'moves') {
    if (!included().length || card.running || card.starting) return;
    card.mode = mode === 'stream' ? 'stream' : 'moves';
    card.reportId = null; card.report = null;
    if (card.disk && card.disk.canStart === false) return;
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
        cameras: picks.map((c) => (c.kind === 'device' ? { deviceId: c.id } : { standin: c.i })),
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
const gb = (b) => `${(b / 1e9).toFixed(b >= 100e9 ? 0 : 1)} GB`;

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
    let low = false;
    if (card.running && st && st.disk && Number.isFinite(st.disk.free)) disk.textContent = `${gb(st.disk.free)} free`;
    else if (d && Number.isFinite(d.free)) {
        low = d.canStart === false;
        disk.textContent = low ? `Disk nearly full: ${gb(d.free)} free` : `${gb(d.free)} free · about ${Math.floor(d.hours)} h`;
    } else disk.textContent = '';
    disk.classList.toggle('is-bad', low);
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
            el.rate.textContent = `${sc.fps} fps · ${dropped} dropped${eased}`;
            el.rate.classList.toggle('is-bad', dropped > 0);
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
    rec.disabled = card.starting || card.ending || (!card.running && (!included().length || low));
    // Stream mode: its own button to start; Stop is the one Stop.
    const sb = $('vt-cap-stream');
    sb.hidden = card.running || card.starting;
    sb.disabled = rec.disabled;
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
    if (!card.running && !card.starting && low) { text = 'Not enough room on the disk for an hour.'; bad = true; } else if (!card.running && !card.starting && !included().length && card.cams.length) text = 'Pick a camera.';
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
    paintClock();
}

/* ---- Wiring --------------------------------------------------------------------------------------------------------------------------- */

function wire() {
    $('vt-cap-rec').addEventListener('click', () => (card.running ? stopRec() : record('moves')));
    $('vt-cap-stream').addEventListener('click', () => { if (!card.running) record('stream'); });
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
        if (!st.running && st.report && st.id === card.reportId) card.report = st.report;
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
    cams: card.cams.map((c) => ({ key: c.key, kind: c.kind, name: c.name, include: c.include, k: c.k, why: c.why, preview: !!c.stream })),
});
