'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { ObsBridge } = require('../src/main/obs');
const {
    Vtuber, ShownWatch, makeMoods, makeRate, cleanSettings, validHotkey, overlayIdOf, followingOf, DEFAULT_HOTKEYS, SHOWN_EVENTS, MOOD_KEY,
    WALK_MAX_WAIT_MS, ARMS_DEFAULT, HANDS_DEFAULT,
} = require('../src/main/vtuber');

const urlOf = (overlayId, host = 'https://lbcbot.com') => `${host}/component-view?isComponentView=true&componentType=OVERLAY&data=${
    Buffer.from(JSON.stringify({ key: 'lbco_secret', overlayId })).toString('base64')}`;

/**
 * An OBS stand-in with scenes: `scenes` name -> items; `inputs` name -> url. It answers what ShownWatch asks and records each call.
 * `hold` keeps every CallVendorRequest unanswered (OBS busy) until `answer()`.
 */
class FakeObs extends EventEmitter {
    constructor({ scenes, inputs, program = 'Main', preview = null, hold = false }) {
        super();
        Object.assign(this, { scenes, inputs: { ...inputs }, program, preview, hold });
        this.calls = [];
        this.held = [];
    }

    answer() { for (const go of this.held.splice(0)) go({}); }

    async connect() {}

    async disconnect() {}

    async call(name, args = {}) {
        this.calls.push([name, args]);
        switch (name) {
            case 'GetCurrentProgramScene': return { sceneName: this.program, currentProgramSceneName: this.program };
            case 'GetStudioModeEnabled': return { studioModeEnabled: !!this.preview };
            case 'GetCurrentPreviewScene': return { sceneName: this.preview, currentPreviewSceneName: this.preview };
            case 'GetSceneItemList':
            case 'GetGroupSceneItemList':
                if (!this.scenes[args.sceneName]) throw new Error('No source was found');
                return { sceneItems: this.scenes[args.sceneName].map((i) => ({ ...i })) };
            case 'GetInputSettings': return { inputSettings: { url: this.inputs[args.inputName] || '' } };
            case 'CallVendorRequest': return this.hold ? new Promise((go) => { this.held.push(go); }) : { vendorName: 'obs-browser', requestType: 'emit_event', responseData: {} };
            default: return {};
        }
    }

    count(name) { return this.calls.filter(([n]) => n === name).length; }

    /** Listeners on the events the page's watch uses, beyond the bridge's own (obs.js wireEvents). */
    listening() { return SHOWN_EVENTS.reduce((n, e) => n + this.listenerCount(e), 0) - (this.own || 0); }
}

const scenesWith = (avatarShown = true) => ({
    Main: [
        { sceneItemId: 1, sourceName: 'Camera', inputKind: 'av_capture_input', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true },
        { sceneItemId: 2, sourceName: 'Inner', sourceType: 'OBS_SOURCE_TYPE_SCENE', sceneItemEnabled: true },
        { sceneItemId: 3, sourceName: 'Alerts', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true },
    ],
    Inner: [{ sceneItemId: 1, sourceName: 'Box', sourceType: 'OBS_SOURCE_TYPE_SCENE', isGroup: true, sceneItemEnabled: true }],
    Box: [{ sceneItemId: 1, sourceName: 'LBCBot - Avatar', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: avatarShown }],
    Other: [{ sceneItemId: 1, sourceName: 'LBCBot - Second', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true }],
});
const INPUTS = { 'LBCBot - Avatar': urlOf('7'), Alerts: urlOf('9'), 'LBCBot - Second': urlOf('7') };
const FOLLOWING = () => ({ following: new Set(['7']), all: new Set(['7', '9']) });

/** A Vtuber over one FakeObs behind a real ObsBridge, on a hand-wound clock with timers that run when `flush()` says. */
function setup({ obsOptions = {}, readFollowing = FOLLOWING, shortcuts, saved = {}, record = null, onRecord } = {}) {
    const client = new FakeObs({ scenes: scenesWith(), inputs: INPUTS, ...obsOptions });
    const bridge = new ObsBridge({ client, settings: () => ({ obsUrl: 'ws://127.0.0.1:4455' }), name: () => 'Main PC' });
    bridge.connected = true;
    client.own = SHOWN_EVENTS.reduce((n, e) => n + client.listenerCount(e), 0);
    let clock = 1_000_000, wall = 0;
    const timers = new Map();
    let nextTimer = 1;
    const statuses = [];
    let store = saved;
    const registered = new Map();
    const keys = shortcuts || {
        register: (accel, fn) => { if (registered.has(accel)) return false; registered.set(accel, fn); return true; },
        unregister: (accel) => { registered.delete(accel); },
    };
    const v = new Vtuber({
        bridges: () => [bridge],
        readFollowing,
        shortcuts: keys,
        load: () => store,
        save: (value) => { store = JSON.parse(JSON.stringify(value)); },
        onStatus: (s) => statuses.push(s),
        now: () => clock + wall,
        mono: () => clock,
        record,
        ...(onRecord ? { onRecord } : {}),
        setTimer: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; },
        clearTimer: (id) => timers.delete(id),
    });
    const flush = async () => {
        for (let i = 0; i < 5; i += 1) {
            const fns = [...timers.values()];
            timers.clear();
            for (const fn of fns) fn();
            await new Promise((r) => setImmediate(r));
        }
    };
    return { v, bridge, client, statuses, flush, registered, tick: (ms) => { clock += ms; }, setWall: (ms) => { wall += ms; }, stored: () => store };
}

const FACE = { v: 1, hy: 12.34, hp: -3, hr: 1, ex: 0.1, ey: 0, bl: 0.05, br: 0.05, mo: 0.3, aa: 0.4, ha: 0, re: 0 };
const vendorCalls = (client) => client.calls.filter(([n]) => n === 'CallVendorRequest').map(([, a]) => a);

test('nothing is asked of OBS, and no listener attached, until tracking starts; none after it stops', async () => {
    const { v, client, flush } = setup();
    await v.ready();
    assert.equal(v.frame(FACE), 'not-tracking');
    assert.equal(client.calls.length, 0);
    assert.equal(client.listening(), 0);
    await v.start();
    await flush();
    assert.ok(client.listening() >= SHOWN_EVENTS.length);
    v.stop();
    assert.equal(client.listening(), 0);
    const before = client.calls.length;
    // (Events the bridge itself doesn't use: its own SceneItemEnableStateChanged forwarding reads the scene, as before VT-9.)
    client.emit('CurrentPreviewSceneChanged', { sceneName: 'Main' });
    client.emit('SceneItemCreated', { sceneName: 'Box', sourceName: 'LBCBot - Avatar' });
    await flush();
    assert.equal(client.calls.length, before);
    assert.equal(v.frame(FACE), 'not-tracking');
});

test('a following source shown (in a group in a nested scene) is found, and the frame goes to OBS as obs-browser emit_event', async () => {
    const { v, client, flush } = setup();
    await v.start();
    await flush();
    assert.deepEqual(v.status.shown, [{ obs: 'Main PC', sources: ['LBCBot - Avatar'] }]);
    assert.equal(v.frame(FACE), 'sent');
    const [req] = vendorCalls(client);
    assert.equal(req.vendorName, 'obs-browser');
    assert.equal(req.requestType, 'emit_event');
    assert.equal(req.requestData.event_name, 'lbcbot-avatar-track');
    assert.equal(req.requestData.event_data.v, 1);
    assert.equal(req.requestData.event_data.hy, 12.3);
    assert.equal(req.requestData.event_data.aa, 0.4);
    // (The other browser source, of an overlay that doesn't follow, never counts.)
    assert.ok(!v.status.shown[0].sources.includes('Alerts'));
});

test('a frame is untrusted numbers: each clamped, anything else dropped, a non-frame never sent', async () => {
    const { v, client, flush } = setup();
    await v.start();
    await flush();
    assert.equal(v.frame({ v: 1, hy: 1e9, bl: -4, mo: 'open', url: 'https://evil', __proto__: { ha: 1 }, nested: { a: 1 } }), 'sent');
    const sent = vendorCalls(client)[0].requestData.event_data;
    assert.equal(sent.hy, 60);
    assert.equal(sent.bl, 0);
    assert.equal(sent.mo, 0);
    assert.equal(sent.ha, 0);
    assert.equal(sent.url, undefined);
    assert.equal(sent.nested, undefined);
    assert.ok(Object.values(sent).every((n) => typeof n === 'number' && Number.isFinite(n)));
    for (const bad of [null, 'v=1', [1, 2], { v: 3, hy: 1 }, { v: '2', hy: 1 }, 42]) assert.equal(v.frame(bad), 'bad');
    assert.equal(vendorCalls(client).length, 1);
});

test('nothing is sent while no following source is shown: hidden, another scene, then shown again, all from OBS events', async () => {
    const { v, client, flush } = setup({ obsOptions: { scenes: scenesWith(false) } });
    await v.start();
    await flush();
    assert.deepEqual(v.status.shown, []);
    assert.equal(v.frame(FACE), 'none-shown');
    client.scenes.Box[0].sceneItemEnabled = true;
    client.emit('SceneItemEnableStateChanged', { sceneName: 'Box', sceneItemId: 1, sceneItemEnabled: true });
    await flush();
    assert.equal(v.frame(FACE), 'sent');
    client.program = 'Other'; // its source is of the following overlay too
    client.emit('CurrentProgramSceneChanged', { sceneName: 'Other' });
    await flush();
    assert.deepEqual(v.status.shown[0].sources, ['LBCBot - Second']);
    client.inputs['LBCBot - Second'] = urlOf('9'); // pointed at another overlay
    client.emit('InputSettingsChanged', { inputName: 'LBCBot - Second', inputSettings: {} });
    await flush();
    assert.deepEqual(v.status.shown, []);
    assert.equal(v.frame(FACE), 'none-shown');
});

test('studio mode: a following source in the preview counts too', async () => {
    const scenes = { ...scenesWith(), Main: [] };
    const { v, flush } = setup({ obsOptions: { scenes, preview: 'Other' } });
    await v.start();
    await flush();
    assert.deepEqual(v.status.shown[0].sources, ['LBCBot - Second']);
});

test('capped near 30 a second: 60 frames a second send 30, a burst sends 2', async () => {
    const { v, client, flush, tick } = setup();
    await v.start();
    await flush();
    const results = [];
    // (Each frame its own task, as each IPC message is: an answered emit is out of flight before the next.)
    for (let i = 0; i < 120; i += 1) { tick(1000 / 60); results.push(v.frame(FACE)); await new Promise((r) => setImmediate(r)); }
    const sent = vendorCalls(client).length;
    assert.ok(sent >= 59 && sent <= 62, `sent ${sent} of 120 over 2 s`);
    assert.equal(results.filter((r) => r === 'capped').length, 120 - sent);
    tick(1000);
    const burst = Array.from({ length: 10 }, () => v.frame(FACE));
    assert.deepEqual(burst.filter((r) => r === 'sent').length, 2);
});

test('a slow OBS loses frames, never queues them: at most 3 in flight', async () => {
    const { v, client, flush, tick } = setup({ obsOptions: { hold: true } });
    await v.start();
    await flush();
    const results = [];
    for (let i = 0; i < 10; i += 1) { tick(40); results.push(v.frame(FACE)); }
    assert.equal(vendorCalls(client).length, 3);
    assert.deepEqual(results.slice(3), Array(7).fill('busy'));
});

test('lost OBS stops the sending and the watching; back, it starts again', async () => {
    const { v, bridge, client, flush, tick } = setup();
    await v.start();
    await flush();
    assert.equal(v.frame(FACE), 'sent');
    bridge.connected = false;
    v.obsChanged();
    assert.equal(client.listening(), 0);
    assert.equal(v.status.obs, 'off');
    tick(100);
    assert.equal(v.frame(FACE), 'none-shown');
    bridge.connected = true;
    v.obsChanged();
    await flush();
    tick(100);
    assert.equal(v.frame(FACE), 'sent');
    assert.equal(vendorCalls(client).length, 2);
});

test('the following overlays: a shown AVATAR widget whose 3D body has Follow my face on', () => {
    const avatar = (cfg, extra = {}) => ({ widgetType: 'AVATAR', avatar: { avatarConfig: JSON.stringify(cfg) }, ...extra });
    const body = { body: '3D', character: { modelId: 42 } };
    const { following, all } = followingOf([
        { overlayId: 7, widgets: [{ widgetType: 'TEXT' }, avatar({ ...body, tracked: true })] },
        { overlayId: 8, widgets: [avatar({ ...body, tracked: false })] },
        { overlayId: 9, widgets: [avatar({ ...body, tracked: true }, { visible: false })] },
        { overlayId: 10, widgets: [{ widgetType: 'AVATAR', avatar: { avatarConfig: '{not json' } }] },
        { overlayId: 11, widgets: [{ widgetType: 'TEXT', avatar: { avatarConfig: JSON.stringify({ ...body, tracked: true }) } }] },
        // (Its pictures, or a 3D body with no character picked: nothing moves with the face, so nothing is sent for it.)
        { overlayId: 12, widgets: [avatar({ body: 'PNG', character: { modelId: 42 }, tracked: true })] },
        { overlayId: 13, widgets: [avatar({ body: '3D', character: null, tracked: true })] },
        null,
    ]);
    assert.deepEqual([...following], ['7']);
    assert.deepEqual([...all], ['7', '8', '9', '10', '11', '12', '13']);
    assert.deepEqual([...followingOf('nope').all], []);
});

test("a source's overlay from its URL ('+' in the base64 kept); anything else none", () => {
    assert.equal(overlayIdOf(urlOf('7')), '7');
    assert.equal(overlayIdOf(urlOf(123456)), '123456');
    // ({"key":"~~~","overlayId":"5"} has a '+' in its base64, put in the URL as it is.)
    const plus = Buffer.from(JSON.stringify({ key: '~~~', overlayId: '5' })).toString('base64');
    assert.ok(plus.includes('+'));
    assert.equal(overlayIdOf(`https://lbcbot.com/component-view?componentType=OVERLAY&data=${plus}`), '5');
    // One in two halves round the game: the avatar is in the front one, so the back one never has frames sent for it.
    const half = (h) => `https://lbcbot.com/component-view?componentType=OVERLAY&data=${encodeURIComponent(Buffer.from(JSON.stringify({ key: 'k', overlayId: 7, half: h })).toString('base64'))}`;
    assert.deepEqual([overlayIdOf(half('front')), overlayIdOf(half('behind'))], ['7', null]);
    for (const bad of ['', 'https://twitch.tv', 'https://lbcbot.com/component-view?componentType=CHAT&data=e30=', urlOf({ evil: 1 }), 'not a url', null]) {
        assert.equal(overlayIdOf(bad), null);
    }
});

test("an overlay the last read didn't have, shown, reads the list again (at most every 30 s)", async () => {
    let reads = 0;
    const { v, client, flush, tick } = setup({ readFollowing: () => { reads += 1; return reads === 1 ? { following: new Set(), all: new Set(['9']) } : FOLLOWING(); } });
    await v.start();
    await flush();
    assert.equal(reads, 1); // (Started inside 30 s of the read: not again yet.)
    tick(31_000);
    client.emit('SceneItemCreated', { sceneName: 'Box', sourceName: 'LBCBot - Avatar' });
    await flush();
    await flush();
    assert.equal(reads, 2);
    assert.deepEqual(v.status.shown[0].sources, ['LBCBot - Avatar']);
});

test("the hotkeys' mood: a press toggles it, another switches, eased over 200 ms; the camera's moods set aside while one is on", () => {
    let clock = 0;
    const m = makeMoods({ now: () => clock });
    const frame = () => ({ ha: 0.8, an: 0, sa: 0, re: 0, su: 0 });
    assert.deepEqual(m.apply(frame()), frame(), 'no mood pressed: the camera\'s own');
    assert.equal(m.press('sad'), 'sad');
    clock += 100;
    let f = m.apply(frame());
    assert.equal(f.sa, 0.5);
    assert.equal(f.ha, 0, 'the camera\'s happy set aside');
    clock += 150;
    assert.equal(m.apply(frame()).sa, 1);
    assert.equal(m.press('happy'), 'happy', 'another switches');
    clock += 100;
    f = m.apply(frame());
    assert.equal(f.sa, 0.5);
    assert.equal(f.ha, 0.5);
    assert.equal(m.press('happy'), null, 'the same again: off');
    clock += 500;
    assert.deepEqual(m.apply(frame()), frame(), 'faded out: the camera\'s again');
    assert.equal(m.press('bored'), null);
});

test('hotkeys are registered only while tracking; one taken by another app says so; a press sets the mood that goes out', async () => {
    const taken = new Set(['Control+Shift+3']);
    const held = new Map();
    const shortcuts = {
        register: (a, fn) => { if (taken.has(a) || held.has(a)) return false; held.set(a, fn); return true; },
        unregister: (a) => held.delete(a),
    };
    const { v, client, flush, tick } = setup({ shortcuts });
    await v.ready();
    assert.equal(held.size, 0);
    await v.start();
    await flush();
    assert.equal(held.size, 5, 'four moods and Save the last 2 minutes');
    assert.equal(v.status.hotkeys.sad, 'taken');
    assert.equal(v.status.hotkeys.happy, 'ok');
    held.get('Control+Shift+1')();
    assert.equal(v.status.mood, 'happy');
    tick(300);
    v.frame(FACE);
    assert.equal(vendorCalls(client).at(-1).requestData.event_data.ha, 1);
    v.stop();
    assert.equal(held.size, 0);
    assert.equal(v.status.mood, null);
    assert.equal(v.pressMood('happy'), null, 'not tracking: no mood');
});

test('a hotkey a person can set has Control, Alt or Command and one key', () => {
    for (const ok of ['Control+Shift+1', 'Alt+F5', 'CommandOrControl+Alt+K', 'Control+num5']) assert.ok(validHotkey(ok), ok);
    for (const bad of ['A', 'Shift+A', 'Control+', 'Control+Control+1', 'Control+Shift+Enter+1', 'Hyper+1', '', null, 'Control+' + 'x'.repeat(80)]) {
        assert.ok(!validHotkey(bad), String(bad));
    }
});

test("Calibrate's save and load: checked on the way in, the same back; a bad one is none", async () => {
    const { v } = setup();
    const { frame } = await v.ready();
    const shapes = { eyeBlinkLeft: 0.1, mouthSmileLeft: 0.2, jawOpen: 0.05 };
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, -3, -45, 1];
    const cal = frame.calibrationOf(shapes, matrix);
    const saved = await v.update({ calibration: { ...cal, extra: 'x' } });
    assert.deepEqual(saved.calibration, frame.readCalibration(cal));
    assert.equal(saved.calibration.extra, undefined);
    const back = await v.settings();
    assert.deepEqual(back.calibration, saved.calibration);
    // (A tracker given it reads the face as calibrated: the same numbers as the one that took it.)
    const a = frame.makeFaceFrames({ filter: false }), b = frame.makeFaceFrames({ filter: false });
    a.calibrate(shapes, matrix);
    assert.ok(b.setCalibration(back.calibration));
    const tilted = [0.98, 0, -0.17, 0, 0, 1, 0, 0, 0.17, 0, 0.98, 0, 4, -3, -45, 1];
    assert.deepEqual(b.frame(shapes, tilted, 1), a.frame(shapes, tilted, 1));
    assert.equal((await v.update({ calibration: { v: 2, rot: [] } })).calibration, null);
    assert.equal((await v.update({ calibration: 'x' })).calibration, null);
});

test("the page's other settings: the camera, each hotkey (a bad one keeps the default, '' is none), the smile", async () => {
    const { v, stored } = setup();
    let s = await v.update({ cameraId: 'abc', smile: true, hotkeys: { happy: 'Alt+H', sad: 'Q', angry: '' } });
    assert.equal(s.cameraId, 'abc');
    assert.equal(s.smile, true);
    assert.deepEqual(s.hotkeys, { ...DEFAULT_HOTKEYS, happy: 'Alt+H', angry: '' });
    s = await v.update({ cameraId: 'x'.repeat(300), smile: 'yes' });
    assert.equal(s.cameraId, '');
    assert.equal(s.smile, false);
    assert.equal(s.hotkeys.happy, 'Alt+H', 'kept from before');
    assert.deepEqual(cleanSettings(stored(), null).hotkeys, s.hotkeys);
    assert.deepEqual(cleanSettings(undefined, null), { cameraId: '', calibration: null, hotkeys: { ...DEFAULT_HOTKEYS }, smile: false, arms: ARMS_DEFAULT, hands: HANDS_DEFAULT });
});

test('the Arms and Hands switches: saved when true or false, anything else leaves them; the arms on and the hands off at first', async () => {
    const { v } = setup();
    let s = await v.settings();
    assert.equal(ARMS_DEFAULT, true);
    assert.equal(HANDS_DEFAULT, false, 'Hands cost more than the face and the arms together (tools/vtuber-check.js): off until switched on');
    assert.deepEqual([s.arms, s.hands], [true, false]);
    s = await v.update({ arms: false, hands: true });
    assert.deepEqual([s.arms, s.hands], [false, true]);
    s = await v.update({ arms: 'yes', hands: 1, smile: true });
    assert.deepEqual([s.arms, s.hands, s.smile], [false, true, true], 'a non-boolean changes nothing');
    assert.deepEqual(await v.settings(), s);
    assert.deepEqual([cleanSettings({ arms: 'no', hands: null }, null).arms, cleanSettings({ hands: 'on' }, null).hands], [ARMS_DEFAULT, HANDS_DEFAULT]);
});

test("a Calibrate is the face's alone (VT-25e): an arm rest sent or saved before (a raised one) is dropped, the face's kept", async () => {
    const { v } = setup();
    const { frame } = await v.ready();
    const cal = frame.calibrationOf({ jawOpen: 0.05 }, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -45, 1]);
    const raised = { v: 1, l: { u: [0, -1, 0], f: [0, -1, 0] }, r: { u: [0.6, 0.2, 0.77], f: [0, 0.9, 0.43] } };
    const saved = await v.update({ calibration: { ...cal, arms: raised } });
    assert.deepEqual(saved.calibration, frame.readCalibration(cal));
    assert.equal('arms' in saved.calibration, false);
    const old = setup({ saved: { calibration: { ...cal, arms: raised } } }).v; // (as v1.3.18 saved it)
    const read = await old.settings();
    assert.equal(read.calibration && 'arms' in read.calibration, false, 'a rest saved before is not read back');
    assert.deepEqual(read.calibration, frame.readCalibration(cal));
    assert.equal((await v.update({ calibration: { arms: raised } })).calibration, null, 'arms alone are no Calibrate');
});

test('a frame with arms and hands (version 2) goes to OBS as numbers only: directions made unit, curls clamped, a side not seen left out', async () => {
    const { v, client, flush } = setup();
    await v.start();
    await flush();
    const ARMS = { ...FACE, v: 2, al: 1, ulx: 0, uly: -2, ulz: 0, flx: 0, fly: 5, flz: 0, nl: 1, hlx: 0, hly: 1, hlz: 0, plx: 0, ply: 0, plz: 1,
        cl0: 0.2, cl1: 9, cl2: 1, cl3: 1, cl4: -1, ar: 0, urx: 'x', url: 'https://evil' };
    assert.equal(v.frame(ARMS), 'sent');
    const sent = vendorCalls(client)[0].requestData.event_data;
    assert.deepEqual([sent.v, sent.al, sent.uly, sent.fly, sent.nl, sent.plz, sent.cl1, sent.cl4, sent.hy], [2, 1, -1, 1, 1, 1, 1, 0, 12.3]);
    assert.ok(!('ar' in sent) && !('urx' in sent) && !('url' in sent));
    assert.ok(Object.values(sent).every((n) => typeof n === 'number' && Number.isFinite(n)));
    assert.ok(JSON.stringify(sent).length < 700, `${JSON.stringify(sent).length} bytes`);
});

test('the rate: hz on average, burst at once', () => {
    let clock = 0;
    const r = makeRate({ hz: 30, burst: 2, now: () => clock });
    assert.ok(r.take() && r.take() && !r.take());
    clock += 34;
    assert.ok(r.take() && !r.take());
});

test("src/shared is the web app's tracker as SOURCE.json says (tools/sync-tracker.sh), and each model is the one NOTICE names", () => {
    const dir = path.join(__dirname, '..', 'src', 'shared');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'SOURCE.json'), 'utf8'));
    assert.match(manifest.commit, /^[0-9a-f]{40}$/);
    for (const [file, { sha256 }] of Object.entries(manifest.files)) {
        const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, file))).digest('hex');
        assert.equal(got, sha256, `${file} differs from the web app's at ${manifest.commit.slice(0, 8)}: change it there, then sync`);
    }
    // Each model the page reads (the face; since VT-10 Pose lite and Hands) is shipped, and named with its sha256 in NOTICE.
    const notice = fs.readFileSync(path.join(__dirname, '..', 'src', 'assets', 'vtuber', 'NOTICE'), 'utf8');
    const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'vtuber.js'), 'utf8');
    const models = [...page.matchAll(/'\.\.\/assets\/vtuber\/([\w.]+\.task)'/g)].map((m) => m[1]);
    assert.deepEqual(models.sort(), ['face_landmarker.task', 'hand_landmarker.task', 'pose_landmarker_lite.task']);
    for (const name of models) {
        const model = fs.readFileSync(path.join(__dirname, '..', 'src', 'assets', 'vtuber', name));
        assert.ok(notice.includes(crypto.createHash('sha256').update(model).digest('hex')), `${name}'s sha256 in NOTICE`);
    }
    const pkg = require('../package.json');
    assert.equal(pkg.dependencies['@mediapipe/tasks-vision'], '1.2.3', 'pinned exactly: its wasm is shipped as it is');
});

test('Stop while Start waits (the system asking about the camera): that Start lands nowhere, no shortcut held', async () => {
    const { v, registered, flush } = setup();
    await v.ready();
    const gen = v.gen; // (index.js reads it, then asks the system)
    v.stop();
    const status = await v.start(gen);
    await flush();
    assert.equal(status.tracking, false);
    assert.equal(registered.size, 0);
    assert.equal(v.frame(FACE), 'not-tracking');
    // (A Start after it goes ahead.)
    assert.equal((await v.start(v.gen)).tracking, true);
    assert.equal(registered.size, 6, 'five moods and Save the last 2 minutes');
});

test("while the page records a shortcut the held ones let go, and they're held again after", async () => {
    const { v, registered, flush } = setup();
    await v.start();
    await flush();
    assert.equal(registered.size, 6);
    await v.holdKeys(false);
    assert.equal(registered.size, 0);
    await v.holdKeys(true);
    assert.equal(registered.size, 6);
    v.stop();
    await v.holdKeys(true); // (stopped meanwhile: nothing is taken)
    assert.equal(registered.size, 0);
});

test("a mood's key in the frame is trackFrame's own (a sync that renames one fails here)", async () => {
    const { v } = setup();
    const { track } = await v.ready();
    assert.deepEqual(MOOD_KEY, { ...track.TRACK_MOODS });
});

test('another scene collection: its sources are read afresh (the same name can be another overlay)', async () => {
    const { v, client, flush } = setup();
    await v.start();
    await flush();
    assert.deepEqual(v.status.shown[0].sources, ['LBCBot - Avatar']);
    client.inputs['LBCBot - Avatar'] = urlOf('9');
    client.emit('CurrentSceneCollectionChanged', { sceneCollectionName: 'Other' });
    await flush();
    assert.deepEqual(v.status.shown, []);
});

/** A ShownWatch on a clock whose timers run when due. */
function clockedWatch() {
    const client = new FakeObs({ scenes: scenesWith(), inputs: { ...INPUTS, Clock: '' } });
    let clock = 0;
    const timers = [];
    const watch = new ShownWatch({
        bridge: { obs: client, connected: true },
        follows: (id) => id === '7',
        now: () => clock,
        setTimer: (fn, ms) => { const t = { fn, due: clock + ms }; timers.push(t); return t; },
        clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    });
    const advance = async (ms) => {
        clock += ms;
        for (const t of timers.filter((x) => x.due <= clock)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
        await new Promise((r) => setImmediate(r));
    };
    return { client, watch, advance, walks: () => client.count('GetCurrentProgramScene') };
}

test("another input's settings changing (a clock, a now-playing text) starts no walk", async () => {
    const { client, watch, advance, walks } = clockedWatch();
    await watch.start();
    const before = walks();
    for (let i = 0; i < 10; i += 1) { client.emit('InputSettingsChanged', { inputName: 'Clock', inputSettings: { text: `12:0${i}` } }); await advance(1000); }
    assert.equal(walks(), before);
    watch.stop();
});

test('events coming faster than the wait still walk: never later than the most a walk waits', async () => {
    const { client, watch, advance, walks } = clockedWatch();
    await watch.start();
    const before = walks();
    // (A scene item toggled every 100 ms for 2 s: the wait for a quiet moment never ends.)
    for (let i = 0; i < 20; i += 1) { client.emit('SceneItemEnableStateChanged', { sceneName: 'Main', sceneItemId: 1 }); await advance(100); }
    assert.ok(walks() - before >= Math.floor(2000 / (WALK_MAX_WAIT_MS + 150)), `walked ${walks() - before} times in 2 s`);
    watch.stop();
});

/* ---- The record (VT-25c) ------------------------------------------------------------------------------------------------------------ */

const os = require('node:os');
const zlib = require('node:zlib');
const { POSE_LEN, FACE_TAIL } = require('../src/main/vtuberRecord');

/** A page's reading for frame `n`: renderer/vtuber.js's readingOf's shape, with the face's names on the first. */
const readingFor = (n) => ({
    n,
    t: Float64Array.from([n * 33.5, 1e6 + n * 33.5, 1.7e12 + n * 33, 4, 640, 480]),
    st: Int8Array.from([1, 0, 1, 1, 0, -1, 1, 0, 1, 0, 0, 1]),
    g: Float32Array.from([40.5, 33, 1, NaN, NaN, NaN]),
    fr: Float32Array.from({ length: 1 + FACE_TAIL }, (_, i) => i / 3 + n),
    p: Float32Array.from({ length: POSE_LEN }, (_, i) => i / 7),
    h: null,
    ...(n === 1 ? { names: ['jawOpen'] } : {}),
});

test('the record: every frame read kept with what became of it and the frame as OBS got it; saved to the app\'s own folder, by button or shortcut; Stop lets it go', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-record-'));
    const saved = [];
    const { v, client, flush, tick, registered } = setup({ record: { dir, app: { version: '9.9.9', platform: 'test' } }, onRecord: (r) => saved.push(r) });
    await v.ready();
    assert.deepEqual(await v.saveRecord(), { ok: false, why: 'not-tracking' });
    await v.start();
    await flush();
    for (let n = 1; n <= 5; n += 1) {
        assert.equal(v.frame({ ...FACE, hy: n }, readingFor(n)), 'sent');
        await flush();
        tick(40);
    }
    assert.equal(v.frame(null, readingFor(6)), 'none', 'no frame made (no face, no arm): its reading is still kept');
    assert.equal(v.frame({ ...FACE, hy: 7 }, { n: 7, t: [1, 2] }), 'sent', 'a reading that is not right: the frame goes, nothing is kept');
    assert.equal(v.frame({ ...FACE, hy: 8 }), 'sent', 'no reading at all (an older page): as before');
    assert.equal(v.frame({ nonsense: true }, readingFor(9)), 'bad');
    await flush();

    const got = await v.saveRecord();
    assert.equal(got.ok, true);
    assert.equal(path.dirname(got.file), dir, 'main picks the folder; the page never names a path');
    assert.equal(got.frames, 7);
    assert.deepEqual(saved.map((r) => r.file), [got.file]);
    const rec = JSON.parse(zlib.gunzipSync(fs.readFileSync(got.file)).toString('utf8'));
    assert.equal(rec.app.version, '9.9.9');
    assert.deepEqual(rec.names, ['jawOpen']);
    assert.equal(rec.delegate, 'GPU');
    assert.deepEqual(rec.settings, { arms: true, hands: false, smile: false, calibration: null });
    assert.deepEqual(rec.frames.map((f) => [f.n, f.result]), [[1, 'sent'], [2, 'sent'], [3, 'sent'], [4, 'sent'], [5, 'sent'], [6, 'none'], [9, 'bad']]);
    const toObs = vendorCalls(client).map((a) => a.requestData.event_data);
    assert.deepEqual(rec.frames.slice(0, 5).map((f) => f.frame), [toObs[0], toObs[1], toObs[2], toObs[3], toObs[4]], 'each frame exactly as OBS got it');
    assert.ok(rec.frames.slice(0, 5).every((f) => f.rttMs === 0), "OBS's answer timed");
    assert.equal(rec.frames[5].frame, null);
    assert.equal(rec.frames[0].pose.img.length, 33);
    assert.equal(rec.frames[0].face.s[0], Math.fround(1));
    assert.deepEqual(rec.frames[0].gate, { l: [40.5, 33, 1], r: [null, null, null] });
    assert.equal(rec.events[0].kind, 'start');

    // The shortcut saves too (Control+Shift+9 unless changed), into a new file.
    tick(1000);
    registered.get('Control+Shift+9')();
    for (let n = 0; n < 500 && saved.length < 2; n += 1) await new Promise((r) => setTimeout(r, 10)); // until it's written, however busy the machine
    assert.equal(saved.length, 2);
    assert.notEqual(saved[1].file, got.file);
    assert.equal(fs.readdirSync(dir).length, 2);

    v.stop();
    assert.equal(v.ring.size, 0, 'Stop lets the frames go');
    assert.deepEqual(await v.saveRecord(), { ok: false, why: 'not-tracking' });
    assert.equal(v.frame(FACE, readingFor(10)), 'not-tracking');
    assert.equal(v.ring.size, 0);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a setting changed while it records is noted in the record; with no folder given there is no save', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-record-'));
    const { v, flush, tick } = setup({ record: { dir, app: {} } });
    await v.start();
    await flush();
    v.frame(FACE, readingFor(1));
    tick(40);
    await v.update({ hands: true });
    v.frame(FACE, readingFor(2));
    const got = await v.saveRecord();
    const rec = JSON.parse(zlib.gunzipSync(fs.readFileSync(got.file)).toString('utf8'));
    assert.deepEqual(rec.events.map((e) => [e.kind, e.hands]), [['start', false], ['settings', true]]);
    assert.equal(rec.settings.hands, true);
    v.stop();
    fs.rmSync(dir, { recursive: true, force: true });

    const none = setup();
    await none.v.start();
    await none.flush();
    none.v.frame(FACE, readingFor(1));
    assert.deepEqual(await none.v.saveRecord(), { ok: false, why: 'off' });
    none.v.stop();
});

// ---- The frame's two times (VT-37) ----

const clocks = () => import('../src/renderer/vtuberReading.js');
/** A reading whose picture came to hand on the wall clock's `wall` less its read of `readMs`. */
const readAt = (n, wall, readMs) => { const r = readingFor(n); r.t[2] = wall; r.t[3] = readMs; return r; };

test("a frame's two times: the page's `ct` goes as it is; `ag` is main's own, the read and the wait since; neither where it isn't known, and the version stays", async () => {
    const { v, client, flush, tick } = setup();
    await v.start();
    await flush();
    tick(9);
    assert.equal(v.frame({ ...FACE, ct: 4210.4 }, readAt(1, 1_000_000, 14.2)), 'sent');
    await flush();
    tick(40);
    assert.equal(v.frame({ ...FACE, ct: 4243, ag: 3 }), 'sent', 'no reading (an older page): how old it is is not known, whatever the page says');
    await flush();
    tick(40);
    assert.equal(v.frame(FACE, readAt(3, 1_000_089 + 5000, 12)), 'sent', "the computer's clock set back meanwhile: the read alone, never below it");
    await flush();
    tick(40);
    assert.equal(v.frame({ ...FACE, ct: -1 }, readAt(4, NaN, NaN)), 'sent');
    await flush();
    tick(40);
    assert.equal(v.frame({ ...FACE, ct: 'soon' }, readAt(5, 0, 5)), 'sent', 'a time that cannot be is left out, and the frame still goes');
    const got = vendorCalls(client).map((a) => a.requestData.event_data);
    assert.deepEqual(got.map((f) => [f.v, f.hy, f.ct, f.ag]), [[1, 12.3, 4210, 23], [1, 12.3, 4243, undefined], [1, 12.3, undefined, 12], [1, 12.3, undefined, undefined], [1, 12.3, undefined, undefined]]);
    assert.ok(!('ct' in got[2]) && !('ag' in got[1]));
});

test('how long the frames take, for the page: the middle age as sent and OBS\'s round trip, this run\'s alone; not known till OBS has answered', async () => {
    const { v, flush, tick } = setup();
    const { delayOf } = await clocks();
    await v.start();
    await flush();
    assert.equal(v.timing().agedMs, null);
    assert.equal(delayOf(0, v.timing()), null, 'nothing answered yet: no figure');
    for (const [n, readMs] of [[1, 10], [2, 30], [3, 20]]) { v.frame(FACE, readAt(n, v.now(), readMs)); await flush(); tick(40); }
    assert.equal(v.timing().agedMs, 20);
    [...v.times.values()][0].rtts = [6, 6, 6];
    assert.equal(delayOf(4.5, v.timing()), 27, 'late to hand 4.5, 20 old as sent, half of a round trip of 6: 27.5, said as at least 27');
    assert.equal(delayOf(4.5, null), null);
    // (OBS stuck: three frames in flight, the rest let go, no answer. The old times aren't said for ever.)
    tick(2100);
    assert.equal(v.timing().agedMs, null, 'no answer for 2 s: not known');
    for (const n of [4, 5]) { v.frame(FACE, readAt(n, v.now(), 40)); await flush(); tick(40); }
    assert.equal(v.timing().agedMs, 40, 'answering again: read afresh, not mixed with the times from before');
    v.stop();
    const started = v.start();
    assert.equal(v.timing().agedMs, null, 'a new run starts its own, before it has looked at OBS again');
    await started;
});

test('two OBSs show the avatar: the page\'s figure is the quicker one\'s, so "at least" holds for both; one that goes quiet no longer counts', async () => {
    const { v, client, bridge, flush, tick } = setup({ obsOptions: { hold: true } });
    const far = new FakeObs({ scenes: scenesWith(), inputs: INPUTS, hold: true });
    const other = new ObsBridge({ client: far, settings: () => ({ obsUrl: 'ws://127.0.0.1:4456' }), name: () => 'Other PC' });
    other.connected = true;
    v.bridges = () => [other, bridge];
    await v.start();
    await flush();
    const both = async (n) => {
        assert.equal(v.frame(FACE, readAt(n, v.now(), 20)), 'sent');
        tick(2); client.answer(); await flush();
        tick(58); far.answer(); await flush();
    };
    for (let n = 1; n <= 3; n += 1) await both(n);
    assert.deepEqual({ ...v.timing(), frames: 0 }, { frames: 0, medianMs: 2, p95Ms: 2, agedMs: 20 });
    // (The near one stuck, the far one going on: the far one's figure, not the near one's from before.)
    for (let n = 4; n <= 50; n += 1) { v.frame(FACE, readAt(n, v.now(), 20)); tick(60); far.answer(); await flush(); }
    assert.equal(v.timing().medianMs, 60);
    v.stop();
});

test('an answer that comes after a Stop and a new Start is not among the new run\'s times', async () => {
    const { v, client, flush, tick } = setup({ obsOptions: { hold: true } });
    await v.start();
    await flush();
    for (let n = 1; n <= 3; n += 1) v.frame(FACE, readAt(n, v.now(), 90));
    v.stop();
    await v.start();
    await flush();
    tick(400);
    client.answer();
    await flush();
    assert.deepEqual([v.timing().medianMs, v.timing().agedMs], [0, null]);
    v.stop();
});

test('OBS stuck with frames in flight, or a sleep: the ones it was stuck on are not how long frames take; nor is a computer clock set back meanwhile', async () => {
    const { v, client, flush, tick, setWall } = setup({ obsOptions: { hold: true } });
    await v.start();
    await flush();
    const one = async (n, ms) => { assert.equal(v.frame(FACE, readAt(n, v.now(), 20)), 'sent'); tick(ms); client.answer(); await flush(); tick(40); };
    for (let n = 1; n <= 3; n += 1) { assert.equal(v.frame(FACE, readAt(n, v.now(), 20)), 'sent'); tick(40); }
    tick(5000);
    client.answer();
    await flush();
    assert.deepEqual([v.timing().medianMs, v.timing().agedMs], [0, null], 'answered at last: nothing known yet, not 5 s');
    await one(4, 6);
    assert.deepEqual([v.timing().medianMs, v.timing().agedMs], [6, 20], 'the next one says');
    // (One stuck frame among quick ones: the quick ones' answers came lately, so nothing is read afresh, and it still isn't counted.)
    v.frame(FACE, readAt(5, v.now(), 20));
    const [late] = client.held.splice(0);
    for (let n = 6; n <= 40; n += 1) await one(n, 60);
    assert.equal(v.timing().p95Ms, 60);
    v.times.values().next().value.rtts = [];
    late({});
    await flush();
    assert.equal(v.timing().medianMs, 0);
    // The computer's clock set back 5 s between a frame and its answer.
    v.frame(FACE, readAt(41, v.now(), 20));
    setWall(-5000);
    tick(6);
    client.answer();
    await flush();
    assert.equal(v.timing().medianMs, 6);
    v.stop();
});

test('an OBS that slows down until every answer is over 2 s old: the figure from when it was quick goes', async () => {
    const { v, client, flush, tick } = setup({ obsOptions: { hold: true } });
    await v.start();
    await flush();
    let n = 0;
    const send = () => { n += 1; assert.equal(v.frame(FACE, readAt(n, v.now(), 20)), 'sent'); };
    for (let k = 0; k < 20; k += 1) { send(); tick(6); client.answer(); await flush(); tick(40); }
    assert.deepEqual([v.timing().medianMs, v.timing().agedMs], [6, 20]);
    // (Slower bit by bit, or the times would be read afresh by themselves: answered after 0.85 s, 1.7 s, then 2.55 s each, and never 2 s without one.)
    const oldest = async () => { client.held.splice(0, 1)[0]({}); await flush(); };
    send(); tick(850); send(); await oldest(); tick(850); send(); tick(850); await oldest();
    assert.equal(v.timing().agedMs, 20, 'slower, and still known');
    send(); tick(850); send(); tick(850);
    for (let k = 0; k < 6; k += 1) { await oldest(); send(); tick(850); }
    assert.equal(v.timing().agedMs, null);
    // Quick again: read afresh.
    client.answer(); await flush();
    for (let k = 0; k < 3; k += 1) { send(); tick(9); client.answer(); await flush(); tick(40); }
    assert.deepEqual([v.timing().medianMs, v.timing().agedMs], [9, 20]);
    v.stop();
});

test('a frame no OBS had room for says no age in the record: it never went', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-record-'));
    const { v, flush, tick } = setup({ record: { dir, app: {} }, obsOptions: { hold: true } });
    await v.start();
    await flush();
    const got = [];
    for (let n = 1; n <= 4; n += 1) { got.push(v.frame({ ...FACE, ct: n * 40 }, readAt(n, v.now(), 14))); tick(40); }
    assert.deepEqual(got, ['sent', 'sent', 'sent', 'busy']);
    assert.deepEqual(v.ring.entries().map((e) => [e.frame.ct, e.frame.ag]), [[40, 14], [80, 14], [120, 14], [160, undefined]]);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("the camera's time of a frame on the page's clock: the quickest frame's gap, a late frame's lateness taken off", async () => {
    const { cameraClock } = await clocks();
    const c = cameraClock(1000), late = [0, 12, 3, 30, 0, 7], out = late.map((l, i) => c.read(5e6 + i * 33, 1500 + i * 33 + l));
    assert.deepEqual(out.map((x) => x.late), late);
    assert.deepEqual(out.map((x) => x.ct), late.map((_, i) => 500 + i * 33), 'evenly apart as the camera made them, however they came to hand');
    // (Nine held up 300 ms and in hand together: each its own time still.)
    const bunch = Array.from({ length: 9 }, (_, i) => c.read(5e6 + (6 + i) * 33, 1500 + 6 * 33 + 300));
    assert.deepEqual(bunch.map((x) => x.ct), bunch.map((_, i) => 500 + (6 + i) * 33));
});

test('a camera whose stamp says nothing: 0, none, or one that goes back is the time in hand, and the next good ones are read afresh', async () => {
    const { cameraClock } = await clocks();
    for (const bad of [0, NaN, undefined, -5]) assert.deepEqual(cameraClock(100).read(bad, 160), { ct: 60, late: 0 });
    const c = cameraClock(0);
    c.read(9e6, 100); c.read(9e6 + 33, 140);
    assert.equal(c.read(0, 170).ct, 170);
    assert.deepEqual(c.read(9e6 + 100, 215), { ct: 200, late: 15 }, 'the fit from before a stamp of 0 still holds');
    assert.deepEqual(c.read(50, 260), { ct: 260, late: 0 }, 'back to a small stamp: a camera opened again');
    assert.deepEqual(c.read(83, 313), { ct: 293, late: 20 }, '…and it is fitted from there');
});

test('a sleep, another camera, and a camera clock a little slow over hours: a frame is never read as minutes late', async () => {
    const { cameraClock } = await clocks();
    const c = cameraClock(0);
    for (let i = 0; i < 100; i += 1) c.read(7e6 + i * 33, 1000 + i * 33);
    // (The page's clock went on two hours while the camera's stood; and the other way round.)
    assert.deepEqual(c.read(7e6 + 3333, 7_200_000 + 4333), { ct: 7_204_333, late: 0 });
    assert.equal(c.read(7e6 + 3366 + 7_200_000, 7_200_000 + 4366).late, 0);
    // (Another camera a second later, its clock 200 ms behind this one's: unsaid, that would read as 200 ms late.)
    const d = cameraClock(0);
    d.read(5000, 1000); d.read(5033, 1033);
    d.again();
    assert.deepEqual(d.read(5866, 2066), { ct: 2066, late: 0 });
    // (Six hours at 30 a second on a clock 100 parts in a million slow: 2.2 s behind by the end.)
    const slow = cameraClock(0);
    let worst = 0;
    for (let i = 0; i < 6 * 3600 * 30; i += 1) { const at = (i * 100) / 3; worst = Math.max(worst, slow.read(1 + at * (1 - 1e-4), at + 50).late); }
    assert.ok(worst < 2.5, `${worst}`);
});

/**
 * The page's own camera loop: its functions cut out of renderer/vtuber.js as they are (the page itself needs a browser), over stand-ins for the
 * camera, the tracker and main, on a hand-wound clock. `shown()`: the figure as last painted.
 */
async function pageLoop() {
    const { cameraClock, medianOf, delayOf } = await clocks();
    const src = `\n${fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'vtuber.js'), 'utf8').replace(/\r\n/g, '\n')}`;
    const cut = (head, end) => { const i = src.indexOf(`\n${head}`); assert.ok(i >= 0, `renderer/vtuber.js has no "${head}"`); return src.slice(i, src.indexOf(end, i + 1) + end.length); };
    let clock = 5000, shown = null, nextTimer = 1;
    const timers = new Map(), sent = [], main = { asked: 0, held: null };
    const state = { run: 1, stream: null, reader: null, tracker: null, face: false, lastFaceAt: 0, calDue: 0, loading: 0, delay: null, delayAt: -Infinity, delayGone: 0,
        status: { shown: ['LBCBot - Avatar'] }, clock: cameraClock(clock), stats: { frames: 0, faces: 0, sent: 0, lat: [], rec: [], late: [] } };
    state.tracker = { landmarks: [{ x: 0.5, y: 0.5 }], pose: null, hands: null, read: () => ({ ...FACE }) };
    const given = {
        state, cameraClock, medianOf, delayOf,
        performance: { now: () => clock },
        setTimeout: (fn, ms) => { timers.set(nextTimer, { at: clock + ms, fn }); return nextTimer++; },
        clearTimeout: (id) => timers.delete(id),
        MediaStreamTrackProcessor: function made({ track }) { return { readable: { getReader: () => track } }; },
        api: {
            frame: (f) => sent.push(f),
            timing: () => { main.asked += 1; const got = { frames: 1, medianMs: 2, p95Ms: 2, agedMs: 20 }; return main.held ? new Promise((go) => { main.held.push(() => go(got)); }) : Promise.resolve(got); },
        },
        paint: () => { shown = state.delay; },
        onScreen: () => true,
        readingOf: () => null, readCtx: () => null, calibrate: async () => {}, draw() {}, count() {}, stopStream() {},
        fail: (_run, { why }) => assert.fail(why),
    };
    const page = new Function(...Object.keys(given), [
        ...['DELAY_EVERY_MS', 'LOST_MS', 'READ_FAILS', 'sending'].map((name) => cut(`const ${name} = `, ';\n')),
        ...['function useStream(', 'async function pump(', 'async function askDelay('].map((head) => cut(head, '\n}\n')),
        'return { useStream };',
    ].join('\n'))(...Object.values(given));
    const flush = () => new Promise((r) => { setImmediate(r); });
    /** Time passes, the timers that come due run. */
    const wind = async (ms) => {
        const end = clock + ms;
        for (;;) {
            const [due] = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at);
            if (!due) break;
            timers.delete(due[0]);
            clock = Math.max(clock, due[1].at);
            due[1].fn();
        }
        clock = end;
        await flush();
    };
    /** A camera (its stream, its track and the track's reader in one); `from`: its own clock at its first frame. */
    const camera = (from) => {
        let next = null, stamp = from, was = 0;
        const cam = {
            getVideoTracks: () => [cam],
            read: () => new Promise((go) => { next = go; }),
            cancel: async () => { if (next) next({ done: true }); },
            /** `n` frames at 30 a second, each in hand `late(i)` ms late. */
            give: async (n, late = () => 0) => {
                for (let i = 0; i < n; i += 1) {
                    await wind(33 + late(i) - was); // (the one after a late one is in hand that much sooner after it)
                    was = late(i);
                    stamp += 33;
                    next({ value: { timestamp: stamp * 1000, close() {} } });
                    await flush();
                }
            },
        };
        return cam;
    };
    return { page, state, sent, main, camera, wind, flush, shown: () => shown };
}

test("the page's camera loop: each frame goes with its time, and main is asked once a second how long frames take", async () => {
    const { page, sent, main, camera, shown } = await pageLoop();
    const cam = camera(70_000);
    page.useStream(cam);
    await cam.give(60, (i) => (i % 3 === 2 ? 12 : 0));
    assert.deepEqual(sent.map((f) => f.ct), Array.from({ length: 60 }, (_, i) => 33 * (i + 1)), "the camera's even steps, the late ones' lateness taken off");
    assert.equal(main.asked, 2, 'in two seconds');
    assert.equal(shown(), 21, '20 old as sent and half of a round trip of 2, a third of the frames late: the middle one is not');
});

test('the camera hangs without ending: the figure goes two seconds after it was last asked for, and is back with the frames', async () => {
    const { page, camera, wind, shown } = await pageLoop();
    const cam = camera(70_000);
    page.useStream(cam);
    await cam.give(1);
    assert.equal(shown(), 21);
    await wind(1990);
    assert.equal(shown(), 21);
    await wind(20);
    assert.equal(shown(), null);
    await cam.give(1);
    assert.equal(shown(), 21);
});

test("another camera picked: the figure goes at once, the one before's lateness with it, and the frames' times go on", async () => {
    const { page, state, sent, camera, wind, shown } = await pageLoop();
    // (The other's clock half a second apart from the first's: read against the first's, each of its frames would be half a second late.)
    const cam = camera(70_000), other = camera(70_660);
    page.useStream(cam);
    await cam.give(20, (i) => (i && i < 19 ? 15 : 0));
    assert.equal(shown(), 21);
    assert.equal(state.stats.late.length, 20);
    page.useStream(other);
    assert.equal(shown(), null);
    assert.equal(state.stats.late.length, 0);
    await wind(500);
    await other.give(40);
    assert.equal(shown(), 21);
    const cts = sent.map((f) => f.ct);
    assert.deepEqual(cts.slice(1).map((ct, i) => ct - cts[i]), Array.from({ length: 59 }, (_, i) => (i === 19 ? 533 : 33)));
});

test('main slow to say how long frames take: said if it answers within two seconds, and never put back once the figure has gone', async () => {
    const { page, main, camera, wind, flush, shown } = await pageLoop();
    const cam = camera(70_000), answer = async () => { for (const go of main.held.splice(0)) go(); await flush(); };
    main.held = [];
    page.useStream(cam);
    await cam.give(1);
    await wind(1500);
    await answer();
    assert.equal(shown(), 21);
    await wind(600);
    assert.equal(shown(), null);
    // (Asked, then the camera hangs, and main answers after two and a half seconds.)
    await cam.give(1);
    await wind(2500);
    await answer();
    assert.equal(shown(), null);
    await wind(3_600_000);
    assert.equal(shown(), null);
});
