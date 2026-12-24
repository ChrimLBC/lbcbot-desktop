/*
 * "Other tracker" on the VTuber page (VT-36): the switch, where that app is, what to type into it, a light that says what's arriving, and for the
 * face, the head and the arms which of the two moves the avatar. Main (main/vtuberOther.js) has the port open and makes the frames: this shows
 * its state and saves the choices. The words are for somebody who streams, not for somebody who knows the protocol.
 */
const $ = (id) => document.getElementById(id);
const PARTS = [['face', 'face'], ['head', 'head'], ['hands', 'arms and hands']];

/** "face and head", "face, arms and hands" (the last has its own "and"). */
const listed = (words) => words.join(words.at(-1) === 'head' ? ' and ' : ', ');

/** What the light says, from main's status: { dot, text }. `off`: Start hasn't been pressed, so nothing moves yet. */
export function lineOf(o, off = false) {
    if (o.door === 'taken') return { dot: 'bad', text: `Another app is already using port ${o.port}.` };
    if (o.door === 'stopped') return { dot: 'bad', text: `Port ${o.port} stopped working.` };
    if (o.door !== 'open') return { dot: 'off', text: '' };
    const parts = PARTS.filter(([k]) => o.arriving[k]).map(([, word]) => word);
    const more = o.others ? ' A second app is sending too: only the first is used.' : '';
    if (parts.length) return { dot: 'on', text: `Arriving: ${listed(parts)}.${off ? ' Press Start to move your avatar.' : ''}${more}` };
    if (o.heard) return { dot: 'wait', text: `Connected, but no face, head or arms have moved yet.${more}` };
    if (o.others) return { dot: 'wait', text: 'A second app is sending. The first keeps its place until it has been quiet for 5 seconds.' };
    return { dot: 'off', text: 'Nothing is arriving yet.' };
}

/**
 * `state`: the page's; `paint()`: the page drawn again; `fitWebcam()`: what the webcam has to do may have changed. Answers what the page asks of it.
 */
export function initOther({ api, state, paint, fitWebcam }) {
    const now = () => (state.status && state.status.other) || null;
    const on = () => !!(now() && now().on);
    const save = async (other) => {
        try { state.settings = await api.update({ other }); } catch { /* not saved: the page shows what is */ }
        paint();
        if (['on', 'face', 'head', 'hands'].some((k) => k in other)) fitWebcam();
    };

    const self = {
        /** The webcam's arms and hands are used. */
        webcamArms: () => !on() || now().hands === 'webcam',
        /** The webcam has something to do (main's needsWebcam, which decides whether it's asked for). */
        needsWebcam: () => !on() || now().face === 'webcam' || now().head === 'webcam' || (now().hands === 'webcam' && !(state.settings && state.settings.arms === false)),
        /** It moves some of the avatar (main's usesOther): that goes on when the webcam can't. */
        goesOn: () => on() && PARTS.some(([k]) => now()[k] === 'other'),
        /** The webcam's face is used: for the face or for the head. */
        webcamFace: () => !on() || now().face === 'webcam' || now().head === 'webcam',
        /** What the preview's corner says while it runs, [text, kind], or null: the webcam's own. */
        pill() {
            if (self.webcamFace()) return null;
            const a = now().arriving;
            return a.face || a.head || a.hands ? ['Tracking', 'on'] : ['Waiting', 'warn'];
        },
        /** What stands in for the picture while the webcam is off with everything running. */
        why: () => (on() && state.phase === 'on' && !self.needsWebcam() ? 'Your webcam is off: the other tracker does it all.' : ''),
        paint() {
            const o = now();
            if (!o) return;
            const windows = state.platform === 'win32', mac = state.platform === 'darwin', net = o.net === 'network';
            $('vto').classList.toggle('is-on', o.on);
            $('vto-on').checked = o.on;
            $('vto-body').hidden = !o.on;
            $('vto-swap').checked = o.swap;
            for (const n of document.querySelectorAll('#vto input[type="radio"]')) n.checked = o[n.dataset.key] === n.value;
            // (Said before the network is ever picked: the question is the system's own, and comes the moment the port opens to it.)
            const when = windows ? 'when Windows asks' : 'if your Mac asks', asks = windows || mac;
            $('vto-ask').textContent = net ? `${asks ? `Choose Allow ${when}. ` : ''}While this is on and LBCBot is open, anyone on that network could move your avatar.`
                : `For a phone or another PC, pick your network${asks ? `, and choose Allow ${when}` : ''}.`;

            const line = lineOf(o, state.phase === 'off'), port = $('vto-port');
            $('vto-dot').className = `dot dot--${line.dot}`;
            $('vto-text').textContent = line.text;
            $('vto-text').classList.toggle('is-bad', line.dot === 'bad');
            $('vto-free').hidden = !(o.door === 'taken' && o.free);
            $('vto-free').textContent = o.free ? `Use ${o.free}` : '';
            $('vto-again').hidden = o.door !== 'taken' && o.door !== 'stopped';
            $('vto-address').textContent = !net ? '127.0.0.1' : o.addresses.length ? o.addresses.join('  or  ') : 'This PC is on no network';
            if (document.activeElement !== port) port.value = String(o.port);
            $('vto-ahead').disabled = !o.arriving.head;

            // The webcam's own switches and Calibrate, away while they'd do nothing.
            const arms = self.webcamArms();
            $('vt-arms').closest('label').classList.toggle('is-away', !arms);
            if (!arms) $('vt-hands-switch').classList.add('is-away');
            // (Nor is there a picture to count or save without the webcam.)
            if (state.phase === 'on' && !state.stream) { $('vt-save').classList.add('is-away'); $('vt-save').disabled = true; $('vt-count').hidden = true; }
            if (!self.webcamFace() || (state.phase === 'on' && !state.stream)) { $('vt-calibrate').classList.add('is-away'); $('vt-calibrate').disabled = true; }
        },
    };

    $('vto-on').addEventListener('change', (e) => save({ on: e.target.checked }));
    for (const n of document.querySelectorAll('#vto input[type="radio"]')) n.addEventListener('change', () => { if (n.checked) save({ [n.dataset.key]: n.value }); });
    $('vto-swap').addEventListener('change', (e) => save({ swap: e.target.checked }));
    $('vto-port').addEventListener('change', (e) => {
        const port = Number(e.target.value), good = Number.isInteger(port) && port >= 1024 && port <= 65535;
        // (Not a port: the one it was.)
        if (good) save({ port }); else e.target.value = String(now().port);
    });
    $('vto-port').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
    $('vto-free').addEventListener('click', () => { const o = now(); if (o && o.free) save({ port: o.free }); });
    $('vto-again').addEventListener('click', () => api.other.again());
    $('vto-ahead').addEventListener('click', async (e) => {
        const button = e.currentTarget, saved = await api.other.ahead().catch(() => null);
        if (!saved) return;
        state.settings = saved;
        button.classList.add('is-ok');
        setTimeout(() => button.classList.remove('is-ok'), 1400);
    });
    return self;
}
