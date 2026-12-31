'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { ObsBridge } = require('../src/main/obs');
const { Vtuber } = require('../src/main/vtuber');
const { cleanOther, needsWebcam, usesOther, addressesOf, DEFAULTS } = require('../src/main/vtuberOther');
const send = require('../tools/vmc-send');

const { bundle, bone, apply, turn } = send;
/** The ports these use, on this computer alone. */
const PORT = 4231;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Whatever a test opened, shut after it, passed or not. */
const cleanup = [];
test.afterEach(async () => { for (const shut of cleanup.splice(0)) await shut(); });
const until = async (ok, ms = 3000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await wait(5); return ok(); };

/** A pretend OBS with the avatar's overlay showing: it answers what the app asks and keeps each frame it's sent, and when. */
class PretendObs extends EventEmitter {
    constructor() { super(); this.frames = []; }

    async connect() {}

    async disconnect() {}

    async call(name, args = {}) {
        const url = `https://lbcbot.com/component-view?componentType=OVERLAY&data=${Buffer.from(JSON.stringify({ key: 'none', overlayId: '7' })).toString('base64')}`;
        switch (name) {
            case 'GetCurrentProgramScene': return { sceneName: 'Main' };
            case 'GetSceneItemList': return { sceneItems: [{ sceneItemId: 1, sourceName: 'Avatar', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true }] };
            case 'GetInputSettings': return { inputSettings: { url } };
            case 'CallVendorRequest': this.frames.push({ at: performance.now(), f: args.requestData.event_data }); return {};
            default: return {};
        }
    }
}

/** The page's main half as the app has it, over a real ObsBridge and the pretend OBS. `opened`, `timers`: what it opened and set going. */
async function app({ saved = {}, clock = null, other = {}, inUse = async () => new Set() } = {}) {
    const client = new PretendObs(), opened = [], timers = [], statuses = [];
    const bridge = new ObsBridge({ client, settings: () => ({ obsUrl: 'ws://127.0.0.1:4455' }), name: () => 'PC' });
    bridge.connected = true;
    let store = saved;
    const v = new Vtuber({
        bridges: () => [bridge], readFollowing: () => ({ following: new Set(['7']), all: new Set(['7']) }), shortcuts: { register: () => true, unregister() {} },
        load: () => store, save: (x) => { store = JSON.parse(JSON.stringify(x)); }, onStatus: (s) => statuses.push(s),
        ...(clock ? { now: clock, mono: clock } : {}),
        other: {
            inUse, createSocket: (o) => { const s = dgram.createSocket(o); opened.push(s); return s; },
            setTimer: (fn, ms) => { timers.push(ms); return setTimeout(fn, ms); }, ...other,
        },
    });
    cleanup.push(async () => { v.gone(); await v.other.door.close(); });
    const start = async () => { await v.start(); await until(() => v.status.shown.length); };
    return { v, client, opened, timers, statuses, start, stored: () => store, frames: client.frames };
}

/** The stand-in tracker, on a socket of its own on this computer. */
async function sender(port = PORT) {
    const s = dgram.createSocket('udp4'), heard = [];
    s.on('message', (m) => heard.push(m));
    await new Promise((r) => s.bind({ port: 0, address: '127.0.0.1' }, r));
    cleanup.push(() => new Promise((r) => { try { s.close(r); } catch { r(); } }));
    return { heard, say: (b) => new Promise((r) => s.send(b, port, '127.0.0.1', r)), stop: () => new Promise((r) => s.close(r)) };
}
/** Play the stand-in's person from `from` for `seconds`, `hz` a second, by the clock. */
async function play(s, { from = 0, seconds = 1, hz = 60, ...options }) {
    const t0 = performance.now();
    for (let i = 0; i < seconds * hz; i += 1) {
        for (const p of send.packets(send.messagesAt(from + i / hz, options))) s.say(p);
        await wait(Math.max(0, t0 + ((i + 1) * 1000) / hz - performance.now()));
    }
}

const FACE = { v: 1, hy: 12.34, hp: -3, hr: 1, lx: 0.2, ex: 0.1, ey: 0, bl: 0.05, br: 0.4, mo: 0.3, aa: 0.4, ha: 0.2, re: 0 };
const ARM = { v: 2, al: 1, ulx: 0.6, uly: -0.8, ulz: 0, flx: 0, fly: 1, flz: 0 };

test('its settings: what is saved and read back checked; the switch starts on this computer, with the face and head from it and the arms from the webcam', () => {
    assert.deepEqual(cleanOther(null), { ...DEFAULTS });
    assert.deepEqual([DEFAULTS.on, DEFAULTS.port, DEFAULTS.net, DEFAULTS.face, DEFAULTS.head, DEFAULTS.hands], [false, 39539, 'pc', 'other', 'other', 'webcam']);
    const odd = cleanOther({ on: 'yes', port: '4231', net: 'everyone', face: 'phone', head: 1, hands: '__proto__', swap: 1, zero: [0, 0, 0, 2], more: 1 });
    assert.deepEqual(odd, { ...DEFAULTS });
    for (const port of [0, 80, 1023, 65536, 4231.5, NaN, -1]) assert.equal(cleanOther({ port }).port, 39539, String(port));
    for (const zero of [[0, 0, 0], [0, 0, 0, NaN], 'none', [0, 0, 0, 0]]) assert.equal(cleanOther({ zero }).zero, null);
    const good = { on: true, port: 4231, net: 'network', face: 'webcam', head: 'other', hands: 'other', swap: true, zero: [0, 0, 0, 1] };
    assert.deepEqual(cleanOther(good), good);
});

test('the webcam is let go only when there is nothing left for it to do', () => {
    const other = { ...DEFAULTS, on: true };
    const need = (o, arms = true) => needsWebcam({ other: o && { ...other, ...o }, arms });
    assert.deepEqual([need(null), need({ on: false, hands: 'other' }), need({}), need({ hands: 'other' }), need({}, false), need({ face: 'webcam', hands: 'other' }), need({ head: 'webcam' }, false)],
        [true, true, true, false, false, true, true]);
    // (And what goes on without it, when it can't be had: whatever the other tracker moves.)
    const goes = (o) => usesOther({ other: o && { ...other, ...o } });
    assert.deepEqual([goes(null), goes({ on: false }), goes({}), goes({ face: 'webcam', head: 'webcam' }), goes({ face: 'webcam', head: 'webcam', hands: 'other' })], [false, false, true, false, true]);
});

test("this PC's addresses to type into a phone: the home network's first, no virtual machine's or VPN's while there's a real one", () => {
    const v4 = (address, internal = false) => ({ address, family: 'IPv4', internal });
    assert.deepEqual(addressesOf({
        'vEthernet (WSL)': [v4('172.20.0.1')], Tailscale: [v4('100.101.1.1')], 'Loopback Pseudo-Interface 1': [v4('127.0.0.1', true)], 'Bluetooth': [v4('169.254.3.4')],
        Ethernet: [{ address: 'fe80::1', family: 'IPv6', internal: false }, v4('10.1.2.3')], 'Wi-Fi': [v4('192.168.1.20')],
    }), ['192.168.1.20', '10.1.2.3']);
    assert.deepEqual(addressesOf({ 'vEthernet (WSL)': [v4('172.20.0.1')] }), ['172.20.0.1']);
    assert.deepEqual(addressesOf({}), []);
});

test('with the switch off nothing changes: no socket, no timer, what is saved as it was, and to OBS the very frames the webcam makes', async () => {
    for (const saved of [{}, { other: { ...DEFAULTS, port: PORT } }]) {
        let now = 1000;
        const { v, frames, opened, timers, start, stored } = await app({ saved, clock: () => now });
        await v.otherHere();
        await start();
        const { packTrack, readTrack } = v.shared.track;
        const want = [];
        for (let i = 0; i < 60; i += 1) {
            now += 34;
            const raw = { ...FACE, ...(i % 3 ? ARM : {}), v: i % 3 ? 2 : 1, hy: i / 3, ...(i % 7 ? {} : { fl: 1 }) };
            assert.equal(v.frame(raw), 'sent');
            want.push(packTrack(readTrack(raw, {})));
            await new Promise((r) => setImmediate(r));
        }
        assert.equal(v.frame(null), 'bad');
        assert.deepEqual(frames.map((x) => x.f), want);
        assert.deepEqual([opened.length, timers.length, v.other.door.state, v.other.webcam.face.v], [0, 0, 'closed', null]);
        await v.update({ smile: true });
        assert.equal('other' in stored(), 'other' in saved);
        v.gone();
        assert.deepEqual([opened.length, timers.length], [0, 0]);
    }
});

test('the door is open only with the switch on and the page there; switched off, or the page gone, the port is free at once', async () => {
    const { v, opened, statuses } = await app({ saved: { other: { ...DEFAULTS, on: true, port: PORT } } });
    await v.settings();
    assert.equal(opened.length, 0);
    await v.otherHere();
    assert.ok(await until(() => v.status.other.door === 'open'));
    assert.deepEqual([opened.length, opened[0].address().address, opened[0].address().port], [1, '127.0.0.1', PORT]);
    // (Its other settings change what's done with what comes, not the door.)
    await v.update({ other: { swap: true, hands: 'other' } });
    assert.equal(opened.length, 1);
    await v.update({ other: { port: PORT + 1 } });
    assert.ok(await until(() => opened.length === 2 && v.status.other.door === 'open'));
    assert.equal(opened[1].address().port, PORT + 1);
    await v.update({ other: { on: false } });
    assert.ok(await until(() => v.status.other.door === 'closed'));
    await v.update({ other: { on: true, port: PORT } });
    assert.ok(await until(() => v.status.other.door === 'open'));
    v.gone();
    assert.ok(await until(() => v.status.other.door === 'closed'));
    assert.throws(() => opened.at(-1).address());
    assert.ok(statuses.some((s) => s.other.door === 'open') && statuses.at(-1).other.door === 'closed');
});

test('the page gone while its settings are still being read: no door is opened behind it', async () => {
    const { v, opened } = await app({ saved: { other: { ...DEFAULTS, on: true, port: PORT, net: 'network' } }, other: { createSocket: () => assert.fail('no socket') } });
    const here = v.otherHere();
    v.gone();
    await here;
    await wait(50);
    assert.deepEqual([opened.length, v.other.door.state, v.other.page], [0, 'closed', false]);
});

test("a glove's hand with no arm to put it on isn't said to be arriving, though somebody is heard; a second app is said even while the first is quiet", async () => {
    const { v } = await app({ saved: { other: { ...DEFAULTS, on: true, port: PORT, hands: 'other' } } });
    await v.otherHere();
    await until(() => v.status.other.door === 'open');
    const s = await sender(), second = await sender();
    for (let i = 0; i < 10; i += 1) { await s.say(bundle(bone('RightHand', turn('z', i * 5)), apply())); await wait(20); }
    assert.deepEqual([v.status.other.heard, v.status.other.arriving.hands], [true, false]);
    for (let i = 0; i < 10; i += 1) { await s.say(bundle(bone('RightUpperArm'), bone('RightLowerArm'), bone('RightHand', turn('z', i * 5)), apply())); await wait(20); }
    assert.equal(v.status.other.arriving.hands, true);
    await wait(1100);
    await second.say(bundle(bone('Head'), apply()));
    await wait(30);
    assert.deepEqual([v.status.other.heard, v.status.other.others], [false, true]);
});

test('a saved record says which parts were the other tracker\'s, and nothing of it while the switch is off', async () => {
    const { v, start } = await app({ saved: { other: { ...DEFAULTS, port: PORT } } });
    await start();
    v.frame(FACE);
    const noted = () => v.ring.events().filter((e) => e.kind === 'settings' || e.type === 'settings' || JSON.stringify(e).includes('calibration')).map((e) => JSON.stringify(e)).at(-1);
    assert.doesNotMatch(noted(), /other/);
    await v.update({ other: { on: true, port: PORT, swap: true } });
    assert.match(noted(), /"other":\{"face":"other","head":"other","hands":"webcam","swap":true\}/);
});

test('the port taken: said, with a free one that opens when it is picked, and the same one once it has been let go', async () => {
    const holder = dgram.createSocket('udp4');
    await new Promise((r) => holder.bind({ port: PORT, address: '127.0.0.1' }, r));
    cleanup.push(async () => { try { holder.close(); } catch { /* let go already */ } });
    const { v } = await app({ saved: { other: { ...DEFAULTS, on: true, port: PORT } } });
    await v.otherHere();
    assert.ok(await until(() => v.status.other.door === 'taken'));
    const { free } = v.status.other;
    assert.ok(free > PORT && free <= PORT + 8, String(free));
    await v.update({ other: { port: free } });
    assert.ok(await until(() => v.status.other.door === 'open'));
    await v.update({ other: { port: PORT } });
    assert.ok(await until(() => v.status.other.door === 'taken'));
    await new Promise((r) => holder.close(r));
    v.other.again();
    assert.ok(await until(() => v.status.other.door === 'open'));
    v.gone();
    await until(() => v.status.other.door === 'closed');
});

test('a run through the real link: the stand-in over a real port, the webcam beside it, 30 frames a second to OBS, each part from the one chosen', async () => {
    const { v, frames, start } = await app({ saved: { other: { ...DEFAULTS, on: true, port: PORT } } });
    await v.otherHere();
    await start();
    await until(() => v.status.other.door === 'open');
    const s = await sender(), second = await sender();
    // The face and head from the other tracker, the arms from the webcam at 30 a second.
    let on = true;
    const webcam = (async () => { let ct = 5000000; while (on) { v.frame({ ...FACE, ...ARM, ct }); ct += 33; await wait(1000 / 30); } })();
    cleanup.push(() => { on = false; });
    const other = setInterval(() => second.say(bundle(bone('Head', turn('y', 50)), apply())), 50);
    await play(s, { from: 13, seconds: 3 }); // (smiling)
    assert.deepEqual(v.status.other.arriving, { face: true, head: true, hands: false });
    assert.deepEqual([v.status.other.heard, v.status.other.others], [true, true]);
    clearInterval(other);
    const got = frames.splice(0), late = got.slice(-20);
    const span = (got.at(-1).at - got[0].at) / 1000;
    assert.ok(got.length <= 30 * span + 3 && got.length >= 20 * span, `${got.length} in ${span.toFixed(1)} s`);
    for (const { f } of late) {
        assert.ok(f.ha > 0.95 && Math.abs(f.hy) < 3 && f.br !== FACE.br, JSON.stringify(f)); // (theirs; the second sender's head at -50 never)
        assert.deepEqual([f.al, f.ulx, f.fly, 'ar' in f], [1, 0.6, 1, false]); // (the webcam's)
        assert.ok(f.ct >= 5000000 && 'ag' in f === false, JSON.stringify(f)); // (the webcam's time: it leads)
    }
    // It goes quiet: no face, said (the overlay eases the last one out), the webcam's never in its place, its arms going on.
    await wait(1500);
    const quiet = frames.splice(0);
    for (const { f } of quiet) assert.ok(f.ha > 0.95 && Math.abs(f.hy) < 3 && f.al === 1, JSON.stringify(f));
    assert.deepEqual([quiet.filter((x) => x.f.fl === 1).length > 30, quiet.at(-1).f.fl, v.status.other.arriving.face], [true, 1, false]);
    on = false;
    await webcam;
    // All of it from the other tracker and no webcam: its own frames go, still 30 a second at most, the wave's right arm up and the mood button's mood on top.
    await v.update({ other: { hands: 'other' } });
    frames.splice(0);
    v.pressMood('angry');
    await play(s, { from: 3, seconds: 2 });
    const alone = frames.splice(0), sp = (alone.at(-1).at - alone[0].at) / 1000;
    assert.ok(alone.length <= 30 * sp + 3 && alone.length >= 15 * sp, `${alone.length} in ${sp.toFixed(1)} s`);
    const w = alone.at(-1).f;
    // (The other tracker's own time: from 3 s on, in step with when they went; none while a webcam frame was a second ago or less.)
    const timed = alone.filter((x) => 'ct' in x.f);
    assert.ok(timed.length > 10 && timed.every((x) => x.f.ct >= 3000 && x.f.ct <= 5000), JSON.stringify(timed[0]));
    assert.ok(Math.abs((timed.at(-1).f.ct - timed[0].f.ct) - (timed.at(-1).at - timed[0].at)) < 60, JSON.stringify([timed[0], timed.at(-1)]));
    assert.ok(w.ar === 1 && w.nr === 1 && w.fry > 0.7 && w.urx < -0.9 && w.prz > 0.9 && w.an === 1, JSON.stringify(w));
    // "Look straight ahead now": the head as it is, saved.
    await play(s, { from: 18.8, seconds: 0.4 });
    const saved = await v.lookAhead();
    assert.ok(saved.other.zero && v.status.other.ahead);
    await wait(150); // (its next frame then isn't one let go by)
    frames.splice(0);
    await s.say(send.packets(send.messagesAt(19.18))[1]);
    await wait(60);
    assert.ok(Math.abs(frames.at(-1).f.hy) < 1.5, JSON.stringify(frames.at(-1).f));
    v.gone();
    await until(() => v.status.other.door === 'closed');
    // Nothing was ever answered.
    assert.deepEqual([s.heard.length, second.heard.length], [0, 0]);
    await s.stop(); await second.stop();
    const n = frames.length;
    await wait(100);
    assert.equal(frames.length, n);
});

test('nothing goes to OBS from it before Start or after Stop, though the page says what is arriving', async () => {
    const { v, frames, start } = await app({ saved: { other: { ...DEFAULTS, on: true, port: PORT, hands: 'other' } } });
    await v.otherHere();
    await until(() => v.status.other.door === 'open');
    const s = await sender();
    await play(s, { from: 3, seconds: 0.8 });
    assert.deepEqual([frames.length, v.status.other.arriving.hands], [0, true]);
    await start();
    await play(s, { from: 4, seconds: 0.3 });
    assert.ok(frames.length > 3);
    v.stop();
    const n = frames.length;
    await play(s, { from: 5, seconds: 0.3 });
    assert.deepEqual([frames.length, v.status.other.door], [n, 'open']);
    v.gone();
    await until(() => v.status.other.door === 'closed');
    await s.stop();
});
