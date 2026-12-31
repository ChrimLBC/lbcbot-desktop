'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { readOsc, PACKET_MOST } = require('../src/main/osc');
const { VmcIn, cleanMessage, portsInUse, PACKET_BYTES, QUIET_MS, MESSAGES_MOST } = require('../src/main/vmcIn');
const { partsOf, BLENDS } = require('../src/main/vmcFrame');
const { mix, makeParts, makeShown, see, FRESH_MS, OUT_MS } = require('../src/main/vmcMix');
const send = require('../tools/vmc-send');

const { message, bundle, bone, blend, apply, ok, time, turn, turns } = send;
const at = (f) => import(pathToFileURL(path.join(__dirname, '..', 'src', 'shared', f)).href);
const shared = async () => ({ track: await at('avatar/trackFrame.js'), frame: await at('tracker/faceFrame.js'), arms: await at('tracker/armFrame.js') });
const near = (a, b, off, what) => assert.ok(Math.abs(a - b) <= off, `${what}: ${a}, not ${b}`);

/* ---- The packets --------------------------------------------------------------------------------------------------------------------- */

test("the reader: OSC's own example, each type, and texts filled up to four bytes", () => {
    // (The bytes of the OSC 1.0 page's own examples, not this repo's writer's.)
    const hex = (s) => Buffer.from(s.replace(/\s/g, ''), 'hex');
    assert.deepEqual(readOsc(hex('2f6f7363 696c6c61 746f722f 342f6672 65717565 6e637900 2c660000 43dc0000')), { messages: [{ address: '/oscillator/4/frequency', args: [440] }], looked: 1 });
    const [m] = readOsc(hex('2f666f6f 00000000 2c696973 66660000 000003e8 ffffffff 68656c6c 6f000000 3f9df3b6 40b5b22d')).messages;
    assert.deepEqual([m.address, ...m.args.map((a) => (typeof a === 'number' ? Math.round(a * 1000) / 1000 : a))], ['/foo', 1000, -1, 'hello', 1.234, 5.678]);
    const [n] = readOsc(message('/a', 'TFbs', true, false, Buffer.from([1, 2, 3, 4, 5]), 'four')).messages;
    assert.deepEqual([n.args[0], n.args[1], [...n.args[2]], n.args[3]], [true, false, [1, 2, 3, 4, 5], 'four']);
    assert.deepEqual(readOsc(message('/a')).messages, [{ address: '/a', args: [] }]);
});

test('the reader: a bundle, and one inside it; two inside each other give nothing; a type nobody asked for is left out alone', () => {
    const names = (b) => readOsc(b).messages.map((m) => m.address);
    assert.deepEqual(names(bundle(message('/a'), message('/b', 'i', 1))), ['/a', '/b']);
    assert.deepEqual(names(bundle(message('/a'), bundle(message('/b'), message('/c')))), ['/a', '/b', '/c']);
    assert.deepEqual(names(bundle(message('/a'), bundle(message('/b'), bundle(message('/c'))))), []);
    assert.deepEqual(names(bundle(message('/a'), Buffer.concat([message('/odd', 'd'), Buffer.alloc(8)]), message('/b'))), ['/a', '/b']);
    assert.deepEqual(names(bundle()), []);
});

test('the reader: a message costs little however big: one with a long text or many values is left out, the rest read; bundles inside count', () => {
    const names = (b) => readOsc(b).messages.map((m) => m.address), long = 'x'.repeat(129);
    for (const big of [message('/long', 's', long), message(`/${long}`), message('/many', 'T'.repeat(17), ...Array(17).fill(true)), message('/types', 'f'.repeat(200), ...Array(200).fill(1))]) {
        assert.deepEqual(names(bundle(message('/a'), big, message('/b'))), ['/a', '/b']);
        assert.deepEqual(names(big), []);
    }
    assert.deepEqual(names(message('/just', `s${'T'.repeat(15)}`, long.slice(1), ...Array(15).fill(true))), ['/just']);
    assert.deepEqual(readOsc(bundle(...Array(PACKET_MOST).fill(bundle()))), { messages: [], looked: PACKET_MOST });
    assert.equal(readOsc(bundle(...Array(PACKET_MOST + 1).fill(bundle()), message('/a'))).looked, PACKET_MOST);
});

test('the reader: malformed gives nothing back and never throws: cut anywhere, lengths that lie, random bytes, too many', () => {
    const whole = bundle(bone('Head', turn('y', 20)), blend('Joy', 0.5), bundle(message('/x', 'sb', 'text', Buffer.from([1, 2, 3]))));
    assert.equal(readOsc(whole).messages.length, 3);
    for (let n = 0; n < whole.length; n += 1) {
        // (Cut between two parts of a bundle it's a whole, shorter bundle: that reads.)
        const got = readOsc(whole.subarray(0, n)).messages;
        assert.ok(got.length === 0 || [16, 16 + 4 + bone('Head').length, 16 + 8 + bone('Head').length + blend('Joy', 1).length].includes(n), `cut at ${n}: ${got.length}`);
    }
    // (A message on its own, cut short: nothing around it says how long it is.)
    for (const m of [message('/a', 'f', 1), message('/a', 'i', 1), message('/a', 'fff', 1, 2, 3), message('/b', 'b', Buffer.alloc(8)), message('/s', 'ss', 'one', 'two'), bone('Head')]) {
        assert.equal(readOsc(m).messages.length, 1);
        for (let n = 0; n < m.length; n += 1) assert.deepEqual(readOsc(m.subarray(0, n)).messages, [], `cut at ${n} of ${m.length}`);
    }
    const lie = (at4, n) => { const b = Buffer.from(whole); b.writeInt32BE(n, at4); return b; };
    for (const n of [-4, 0, 1, 3, 1 << 20, 0x7fffffff, -0x80000000]) assert.deepEqual(readOsc(lie(16, n)).messages, []);
    const blob = message('/b', 'b', Buffer.alloc(4));
    for (const n of [-1, 5, 9, 0x7ffffffc]) { const b = Buffer.from(blob); b.writeInt32BE(n, 8); assert.deepEqual(readOsc(b).messages, [], `a blob of ${n}`); }
    for (const b of [null, undefined, 'text', {}, Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(64), Buffer.from('no slash\0\0\0\0,\0\0\0'), Buffer.from('/noend!!')]) assert.deepEqual(readOsc(b).messages, []);
    // (Random bytes, then a good packet with random bytes in it, from a fixed seed.)
    let seed = 36;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 20000; i += 1) {
        const b = i % 2 ? Buffer.from(whole) : Buffer.alloc(Math.floor(rnd() * 80));
        for (let k = 0; k < (i % 2 ? 3 : b.length); k += 1) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
        for (const m of readOsc(b).messages) cleanMessage(m);
    }
    assert.equal(readOsc(bundle(...Array(PACKET_MOST).fill(ok()))).messages.length, PACKET_MOST);
    assert.deepEqual(readOsc(bundle(...Array(PACKET_MOST + 1).fill(ok()))), { messages: [], looked: PACKET_MOST });
});

/* ---- The known poses (handoffs/vtuber/results-vt36.md, written before this ran) ------------------------------------------------------- */

const T_POSE = () => new Map(['Neck', 'Head', ...['Left', 'Right'].flatMap((s) => ['Shoulder', 'UpperArm', 'LowerArm', 'Hand',
    ...['Thumb', 'Index', 'Middle', 'Ring', 'Little'].flatMap((f) => ['Proximal', 'Intermediate', 'Distal'].map((j) => f + j))].map((b) => s + b))].map((n) => [n, [0, 0, 0, 1]]));
/** A pose (Unity's bone names and turns over the T-pose) as the frame an overlay gets: through the packet's bytes, the checks and trackFrame's own reader. */
async function framed(turnsOf, { swap = false, zero = null } = {}) {
    const s = await shared(), bones = new Map();
    for (const [name, q] of new Map([...T_POSE(), ...Object.entries(turnsOf)])) {
        const m = cleanMessage(readOsc(bone(name, q)).messages[0]);
        bones.set(m.name, { q: m.q, at: 0 });
    }
    const p = partsOf({ bones, blends: new Map(), now: 0, swap, zero }, s);
    return s.track.readTrack(s.track.packTrack({ ...p.head, ...p.l, ...p.r }), {});
}
const L = [1, 0, 0], R = [-1, 0, 0], UP = [0, 1, 0], DOWN = [0, -1, 0], AHEAD = [0, 0, 1];
/** An arm: its upper arm, forearm, hand and palm, each the way it must point. */
const arm = (f, s, [u, fo, h, p], what) => {
    assert.equal(f[`a${s}`], 1, `${what}: the arm is seen`); assert.equal(f[`n${s}`], 1, `${what}: the hand is seen`);
    for (const [k, want] of [['u', u], ['f', fo], ['h', h], ['p', p]]) 'xyz'.split('').forEach((c, i) => near(f[`${k}${s}${c}`], want[i], 0.011, `${what}, ${k}${s}${c}`));
};
const head = (f, hy, hp, hr, what) => { near(f.hy, hy, 0.06, `${what} hy`); near(f.hp, hp, 0.06, `${what} hp`); near(f.hr, hr, 0.06, `${what} hr`); };
const S = Math.SQRT1_2;

test('the known poses land the right way round: x their own left, y up, z the way they face', async () => {
    const out = { l: [L, L, L, DOWN], r: [R, R, R, DOWN] };
    let f = await framed({});
    head(f, 0, 0, 0, '1 the T-pose'); arm(f, 'l', out.l, '1 the T-pose'); arm(f, 'r', out.r, '1 the T-pose');
    for (const s of ['l', 'r']) for (let i = 0; i < 5; i += 1) assert.equal(f[`c${s}${i}`], 0, '1: fingers straight');
    f = await framed({ RightUpperArm: [0, 0, S, S] });
    arm(f, 'r', [UP, UP, UP, R], '2 the right arm up'); arm(f, 'l', out.l, '2 the left as it was');
    f = await framed({ Head: [0, -0.2588, 0, 0.9659] });
    head(f, 30, 0, 0, '3 turned to their own left');
    f = await framed({ Head: [0.1736, 0, 0, 0.9848] });
    head(f, 0, -20, 0, '4 a nod, chin down');
    f = await framed({ Head: [0, 0, 0.1305, 0.9914] });
    head(f, 0, 0, 15, '5 tilted, the top to their own left');
    f = await framed({ LeftUpperArm: [0, 0, S, S], RightUpperArm: [0, 0, -S, S] });
    arm(f, 'l', [DOWN, DOWN, DOWN, R], '6 hanging, palms in'); arm(f, 'r', [DOWN, DOWN, DOWN, L], '6 hanging, palms in');
    f = await framed({ RightUpperArm: [0, -S, 0, S] });
    arm(f, 'r', [AHEAD, AHEAD, AHEAD, DOWN], '7 the right arm forward');
    f = await framed({ LeftLowerArm: [0, 0, -S, S] });
    arm(f, 'l', [L, UP, UP, L], '8 the left elbow bent, hand up');
    f = await framed({ Neck: turn('y', -10), Head: turn('y', -20) });
    head(f, 30, 0, 0, '9 the neck and the head together');
    f = await framed({ Head: turns(turn('y', -30), turn('x', 20)) });
    head(f, 30, -20, 0, '10 turned, then nodded');
    f = await framed(Object.fromEntries(['Index', 'Middle', 'Ring', 'Little'].flatMap((n) => ['Proximal', 'Intermediate', 'Distal'].map((j) => [`Left${n}${j}`, turn('z', 80)]))));
    for (let i = 1; i < 5; i += 1) { assert.equal(f[`cl${i}`], 1, '11 a left fist'); assert.equal(f[`cr${i}`], 0, '11 the right open'); }
    f = await framed({ RightUpperArm: [0, 0, S, S] }, { swap: true });
    arm(f, 'l', [UP, UP, UP, L], '12 swapped: the left arm up'); arm(f, 'r', out.r, '12 the right as it was');
    f = await framed({ Head: [0, -0.2588, 0, 0.9659] }, { swap: true });
    head(f, -30, 0, 0, '13 swapped: turned the other way');
});

test("the head's turn is faceFrame's own for the same turn, all ways at once; straight ahead is taken from its own rest", async () => {
    const { frame } = await shared();
    for (const [y, x, z] of [[25, 10, -8], [-40, -20, 12], [55, 30, 20]]) {
        const q = turns(turn('y', -y), turn('x', -x), turn('z', z)), want = frame.turnOf(frame.rotationOf(frame.matrixOf({ hy: y, hp: x, hr: z })));
        head(await framed({ Head: q }), want.hy, want.hp, want.hr, `${y} ${x} ${z}`);
        head(await framed({ Head: q }, { zero: q }), 0, 0, 0, 'its own rest');
        // (Turned 15 more to the left from there: 15, whatever the rest was.)
        head(await framed({ Head: turns(q, turn('y', -15)) }, { zero: q }), 15, 0, 0, 'from its rest');
    }
});

test("a part that didn't come isn't in the frame: no arm without its upper arm and forearm, no hand without a hand or fingers, nothing older than 300 ms", async () => {
    const s = await shared(), q = [0, 0, 0, 1];
    const parts = (names, age = 0) => partsOf({ bones: new Map(names.map((n) => [n, { q, at: -age }])), blends: new Map(), now: 0 }, s);
    assert.deepEqual(parts([]), { face: null, head: null, l: null, r: null });
    assert.equal(parts(['leftupperarm']).l, null);
    assert.equal(parts(['leftupperarm', 'leftlowerarm']).l.nl, undefined);
    assert.equal(parts(['leftupperarm', 'leftlowerarm']).l.al, 1);
    assert.equal(parts(['leftupperarm', 'leftlowerarm', 'leftindexdistal']).l.nl, 1);
    assert.equal(parts(['leftupperarm', 'leftlowerarm']).r, null);
    assert.ok(parts(['head'], FRESH_MS).head);
    assert.equal(parts(['head'], FRESH_MS + 1).head, null);
});

test("the face: both generations' names in any case, an iPhone's shapes, and the eyes' own turns", async () => {
    const s = await shared();
    const face = (list, bones = {}, swap = false) => partsOf({
        bones: new Map(Object.entries(bones).map(([n, q]) => [n, { q, at: 0 }])), now: 0, swap,
        blends: new Map(list.map(([n, v]) => { const m = cleanMessage(readOsc(blend(n, v)).messages[0]); return [m.name, m.n]; })),
    }, s).face;
    for (const [names, key] of [[['Joy', 'happy', 'HAPPY'], 'ha'], [['Angry', 'angry'], 'an'], [['Sorrow', 'sad'], 'sa'], [['Fun', 'relaxed'], 're'], [['Surprised'], 'su'],
        [['A', 'aa'], 'aa'], [['I', 'ih'], 'ih'], [['U', 'ou'], 'ou'], [['E', 'ee'], 'ee'], [['O', 'oh'], 'oh'], [['Blink_L', 'blinkLeft', 'eyeBlinkLeft', 'EyeBlinkLeft', 'eyeBlink_L'], 'bl'],
        [['Blink_R', 'blinkRight', 'eyeBlinkRight'], 'br']]) {
        for (const n of names) { const f = face([[n, 0.75]]); near(f[key], 0.75, 1e-6, n); }
    }
    const both = face([['Blink', 1]]);
    assert.deepEqual([both.bl, both.br], [1, 1]);
    assert.equal(face([['A', 1]]).mo, 1);
    near(face([['LookLeft', 1]]).ex, 1, 1e-9, 'looking to their own left');
    near(face([['LookUp', 1]]).ey, 1, 1e-9, 'looking up');
    const wide = face([['jawOpen', 0.7]]);
    assert.ok(wide.mo > 0.95 && wide.aa > 0.9, JSON.stringify(wide));
    assert.ok(face([['browInnerUp', 0.6], ['browOuterUpLeft', 0.6], ['browOuterUpRight', 0.6]]).bu > 0.9);
    // (Their own left eye out and their right one in: to their left. Unity's y the other way about.)
    assert.ok(face([['eyeLookOutLeft', 0.6], ['eyeLookInRight', 0.6]]).ex > 0.9);
    const eyes = { lefteye: turn('y', -15), righteye: turn('y', -15) };
    near(face([['Joy', 0]], eyes).ex, 1, 1e-6, "the eyes' turn");
    const s2 = face([['Blink_L', 1], ['LookLeft', 1]], {}, true);
    assert.deepEqual([s2.bl, s2.br, s2.ex], [0, 1, -1]);
});

/* ---- What's let in ------------------------------------------------------------------------------------------------------------------- */

test("a number that isn't one, and a turn that isn't of length 1, are dropped; a face's value is held to 0..1", () => {
    const got = (b) => cleanMessage(readOsc(b).messages[0]);
    assert.ok(got(bone('Head', turn('y', 30))));
    for (const bad of [NaN, Infinity, -Infinity]) {
        for (let i = 0; i < 4; i += 1) { const q = [0, 0, 0, 1]; q[i] = bad; assert.equal(got(bone('Head', q)), null); }
        assert.equal(got(bone('Head', [0, 0, 0, 1], [0, bad, 0])), null);
        assert.equal(got(blend('Joy', bad)), null);
        assert.equal(got(time(bad)), null);
    }
    for (const q of [[0, 0, 0, 0], [0, 0, 0, 1.02], [0, 0, 0, 0.98], [1, 1, 1, 1], [1e30, 0, 0, 0]]) assert.equal(got(bone('Head', q)), null, `${q}`);
    // (A float's rounding is let by, and made 1.)
    near(Math.hypot(...got(bone('Head', [0, 0, 0, 1.001])).q), 1, 1e-12, 'its length');
    assert.deepEqual([got(blend('Joy', 7)).n, got(blend('Joy', -7)).n], [1, 0]);
    assert.equal(got(message('/VMC/Ext/Bone/Pos', 'sfff', 'Head', 0, 0, 0)), null);
    assert.equal(got(message('/VMC/Ext/Bone/Pos', 'iiiiiiii', 1, 0, 0, 0, 0, 0, 0, 1)), null);
    assert.equal(got(message('/VMC/Ext/Blend/Val', 'ss', 'Joy', '1')), null);
});

test('names are looked up in a fixed list: any other, and any that means something to JavaScript, is nothing; only five addresses are taken', () => {
    const before = Object.getOwnPropertyNames(Object.prototype).sort().join();
    const { door, from } = standIn();
    for (const n of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf', 'Hips', 'LeftFoot', 'Tail', '', 'Head\u0000', 'x'.repeat(5000)]) {
        assert.equal(cleanMessage({ address: '/VMC/Ext/Bone/Pos', args: [n, 0, 0, 0, 0, 0, 0, 1] }), null, `bone ${n.slice(0, 20)}`);
        assert.equal(cleanMessage({ address: '/VMC/Ext/Blend/Val', args: [n, 1] }), null, `face ${n.slice(0, 20)}`);
        assert.equal(cleanMessage({ address: n, args: [1] }), null, `address ${n.slice(0, 20)}`);
        // (A 0 ends a text on the way: "Head" and a 0 comes as "Head", which is one.)
        if (!n.includes('\u0000')) door.packet(bundle(bone(n || 'none'), blend(n || 'none', 1)), from('a'));
    }
    assert.deepEqual([door.bones.size, door.blends.size, door.pending.size, door.who], [0, 0, 0, null]);
    assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(), before);
    for (const a of ['/VMC/Ext/Root/Pos', '/VMC/Ext/Cam', '/VMC/Ext/Set/Eye', '/VMC/Ext/Hmd/Pos', '/vmc/ext/ok']) assert.equal(cleanMessage({ address: a, args: ['Head', 0, 0, 0, 0, 0, 0, 1] }), null, a);
    // (What's kept is the list's own name, whatever case it came in.)
    assert.equal(cleanMessage({ address: '/VMC/Ext/Bone/Pos', args: ['LEFTHAND', 0, 0, 0, 0, 0, 0, 1] }).name, 'lefthand');
});

/** A door with a stand-in for dgram, on a hand-wound clock. `sockets`: what was opened; `taken`: ports somebody else has. */
function standIn({ taken = [], used = [] } = {}) {
    const sockets = [], timers = new Map(), frames = [], states = [];
    let clock = 1000, id = 0;
    class Socket {
        constructor(type) { Object.assign(this, { type, on1: {}, open: false, sent: 0 }); sockets.push(this); }

        on(name, fn) { this.on1[name] = fn; return this; }

        bind(o, done) {
            this.bound = o;
            queueMicrotask(() => { if (taken.includes(o.port)) this.on1.error(Object.assign(new Error('taken'), { code: 'EADDRINUSE' })); else { this.open = true; done(); } });
        }

        close(done) { this.open = false; if (done) queueMicrotask(done); }

        send() { this.sent += 1; }
    }
    const door = new VmcIn({
        now: () => clock, createSocket: (o) => new Socket(o), inUse: async () => new Set(used), onFrame: () => frames.push(clock), onState: (s) => states.push(s),
        setTimer: (fn, ms) => { id += 1; timers.set(id, { fn, at: clock + ms }); return id; }, clearTimer: (n) => timers.delete(n),
    });
    /** Time passes, its timers with it. */
    const pass = (ms) => {
        const end = clock + ms;
        for (;;) {
            const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            clock = Math.max(clock, next[1].at); timers.delete(next[0]); next[1].fn();
        }
        clock = end;
    };
    return { door, sockets, timers, frames, states, pass, from: (who) => ({ address: who === 'a' ? '192.168.1.10' : '192.168.1.99', port: 5000, family: 'IPv4' }) };
}

test("it listens on this computer alone unless the network was chosen, and nothing is open before it's asked or after it's closed", async () => {
    const { door, sockets, timers } = standIn();
    assert.deepEqual([sockets.length, timers.size, door.state], [0, 0, 'closed']);
    assert.equal(await door.open({ port: 4231, net: 'pc' }), 'open');
    assert.deepEqual(sockets[0].bound, { port: 4231, address: '127.0.0.1' });
    // (Anything that isn't the one word for the network is this computer.)
    for (const net of [undefined, null, '', 'Network', '0.0.0.0', true, {}]) {
        await door.open({ port: 4231, net });
        assert.equal(sockets.at(-1).bound.address, '127.0.0.1', String(net));
    }
    await door.open({ port: 4232, net: 'network' });
    assert.deepEqual(sockets.at(-1).bound, { port: 4232, address: '0.0.0.0' });
    assert.equal(sockets.filter((s) => s.open).length, 1);
    door.packet(bundle(bone('Head')), { address: '192.168.1.10', port: 1 });
    assert.equal(timers.size, 1);
    await door.close();
    assert.deepEqual([sockets.filter((s) => s.open).length, timers.size, door.state, door.bones.size, door.who], [0, 0, 'closed', 0, null]);
});

test('a port another app has: said, with a free one offered, tried on this computer alone; the network is never touched to look', async () => {
    const { door, sockets, states } = standIn({ taken: [4231, 4232], used: [4233] });
    assert.equal(await door.open({ port: 4231, net: 'network' }), 'taken');
    assert.equal(door.free, 4234);
    assert.deepEqual(sockets.slice(1).map((s) => s.bound), [{ port: 4232, address: '127.0.0.1' }, { port: 4234, address: '127.0.0.1' }]);
    assert.ok(sockets.every((s) => !s.open));
    // (On Windows a port can be opened beside an app that has it on every address: the list of ports in use says so, with nothing opened.)
    const two = standIn({ used: [4231] });
    assert.equal(await two.door.open({ port: 4231, net: 'pc' }), 'taken');
    assert.deepEqual([two.door.free, two.sockets.map((s) => s.bound.port)], [4232, [4232]]);
    assert.deepEqual(states, ['opening', 'taken']);
});

test("the ports in use, from Windows' own list; none asked for elsewhere, and no answer is none", async () => {
    const list = '\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State\r\n  UDP    0.0.0.0:39539          *:*\r\n  UDP    127.0.0.1:4240         *:*\r\n  UDP    [::1]:4241             *:*\r\n';
    const ran = [];
    assert.deepEqual([...await portsInUse('win32', (exe, args, o, done) => { ran.push(exe); done(null, list); })], [39539, 4240, 4241]);
    assert.match(ran[0], /^[A-Z]:\\.*\\System32\\netstat\.exe$/i);
    assert.equal((await portsInUse('win32', (exe, args, o, done) => done(new Error('no')))).size, 0);
    assert.equal((await portsInUse('darwin', () => assert.fail('not asked'))).size, 0);
});

test("Windows refuses to say which ports are in use: the door opens all the same, and one that's taken is still said", async () => {
    // (A program it won't start at all: Node throws there and then, or says so a moment later.)
    const no = () => Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
    for (const refuse of [() => { throw no(); }, (exe, args, o, done) => { queueMicrotask(() => done(no())); }]) {
        const free = standIn();
        free.door.inUse = () => portsInUse('win32', refuse);
        assert.equal(await free.door.open({ port: 4231, net: 'pc' }), 'open');
        assert.deepEqual(free.states, ['opening', 'open']);
        const held = standIn({ taken: [4231] });
        held.door.inUse = () => portsInUse('win32', refuse);
        assert.equal(await held.door.open({ port: 4231, net: 'pc' }), 'taken');
        assert.deepEqual([held.door.free, held.states], [4232, ['opening', 'taken']]);
    }
});

test("an error on a port that's open shuts it, said as that and not as another app's; asked again, it opens", async () => {
    const { door, sockets, states, from } = standIn();
    await door.open({ port: 4231, net: 'pc' });
    door.packet(bone('Head', turn('y', 5)), from('a'));
    sockets[0].on1.error(Object.assign(new Error('gone'), { code: 'ENETDOWN' }));
    assert.deepEqual([door.state, door.bones.size, sockets[0].open], ['stopped', 0, false]);
    assert.equal(await door.open({ port: 4231, net: 'pc' }), 'open');
    assert.deepEqual(states, ['opening', 'open', 'stopped', 'opening', 'open']);
});

test('the first sender is kept until it has been quiet for 5 s; anyone else is turned away meanwhile, and noise never takes the door', () => {
    const { door, from, pass } = standIn();
    const q = (deg) => bundle(bone('Head', turn('y', deg)), apply()), smiling = bundle(bone('Neck'), blend('Joy', 1), apply());
    door.packet(bundle(message('/hello', 'i', 1)), from('b')); // (noise: not a sender)
    door.packet(bundle(ok(), time(1), apply()), from('b')); // (nor is one that only says it's there)
    assert.equal(door.who, null);
    door.packet(Buffer.from('noise'), from('b'));
    door.packet(q(0), from('a'));
    door.packet(smiling, from('a'));
    assert.deepEqual([door.bones.size, door.blends.get('happy')], [2, 1]);
    for (let i = 1; i < 20; i += 1) { pass(300); door.packet(q(i), from('a')); door.packet(q(-60), from('b')); }
    const turnNow = () => Math.round((Math.asin(door.bones.get('head').q[1]) * 360) / Math.PI);
    assert.equal(turnNow(), 19);
    // (The same address by another port is another app.)
    door.packet(q(-60), { ...from('a'), port: 6000 });
    assert.equal(turnNow(), 19);
    assert.ok(door.othersAt > 0);
    // (Kept by what moves an avatar, not by saying it's there.)
    for (let i = 0; i < 5; i += 1) { pass(QUIET_MS / 5); door.packet(bundle(ok(), time(2)), from('a')); }
    door.packet(q(-60), from('b'));
    assert.equal(turnNow(), 19);
    assert.equal(QUIET_MS, 5000);
    pass(1);
    door.packet(q(-60), from('b'));
    assert.equal(turnNow(), -60);
    // (And nothing of the one before is left.)
    assert.deepEqual([door.bones.size, door.blends.size, door.pending.size], [1, 0, 0]);
    door.packet(q(5), from('a'));
    assert.equal(turnNow(), -60);
});

test("on the network, only the person's own: a sender from an address on the internet is dropped", () => {
    const heard = (address) => { const { door } = standIn(); door.packet(bone('Head'), { address, port: 5000 }); return door.bones.size === 1 && door.looked === 1; };
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.7', '172.16.0.1', '172.31.255.1', '169.254.9.9', '100.64.0.1', '100.127.1.1']) assert.equal(heard(a), true, a);
    for (const a of ['192.0.2.10', '203.0.113.5', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '192.169.0.1', '11.0.0.1', '1.10.0.1', '1.127.0.1']) assert.equal(heard(a), false, a);
});

test("what isn't a message costs the one we wait for nothing: a phone gets in through other apps' noise", () => {
    const { door, from, pass } = standIn();
    for (let i = 0; i < 4000; i += 1) { door.packet(Buffer.from([0x17, 1, 2, 3]), from('b')); if (i % 2) pass(1); }
    assert.equal(door.looked, 0);
    door.packet(bundle(bone('Head'), apply()), from('a'));
    assert.equal(door.bones.size, 1);
});

test('two asked for at once, or one shut as it is asked for: only the last lands, and nothing is left open', async () => {
    const one = standIn();
    await Promise.all([one.door.open({ port: 4231, net: 'network' }), one.door.open({ port: 4232, net: 'pc' })]);
    assert.deepEqual([one.door.state, one.sockets.filter((s) => s.open).map((s) => s.bound)], ['open', [{ port: 4232, address: '127.0.0.1' }]]);
    await one.door.close();
    assert.equal(one.sockets.filter((s) => s.open).length, 0);
    const two = standIn(), opening = two.door.open({ port: 4231, net: 'network' });
    await two.door.close();
    await opening;
    assert.deepEqual([two.door.state, two.sockets.filter((s) => s.open).length], ['closed', 0]);
    // (Windows' list of ports is asked for once, however often the door is, until it has answered.)
    let asked = 0, answer;
    const three = new VmcIn({ inUse: () => { asked += 1; return new Promise((r) => { answer = r; }); }, createSocket: () => assert.fail('nothing to open') });
    for (let i = 0; i < 20; i += 1) { three.open({ port: 4231, net: 'pc' }); await new Promise((r) => { setImmediate(r); }); }
    assert.equal(asked, 1);
    await three.close();
    answer(new Set());
    await new Promise((r) => { setImmediate(r); });
    assert.equal(three.state, 'closed');
});

test('a packet over 64 KB is dropped unread', () => {
    const { door, from } = standIn();
    const big = (bytes) => bundle(bone('Head', turn('y', 10)), message('/pad', 'b', Buffer.alloc(bytes - 16 - 4 - bone('Head').length - 4 - 16)));
    const over = big(PACKET_BYTES + 4), under = big(PACKET_BYTES);
    assert.deepEqual([over.length, under.length, readOsc(over).messages.length], [65540, 65536, 2]);
    door.packet(over, from('a'));
    assert.equal(door.bones.size, 0);
    door.packet(under, from('a'));
    assert.equal(door.bones.size, 1);
});

test('at most 10,000 messages are read in any one second, whoever floods it and however', () => {
    // (Each packet a sender's frame of 100, 1,000 of them a second; then noise; then one message a packet.)
    const kinds = {
        frames: () => bundle(...Array.from({ length: 99 }, (_, i) => blend('Joy', i / 99)), apply()),
        noise: () => bundle(...Array(100).fill(message('/noise', 'i', 1))),
        cut: () => bundle(...Array(100).fill(ok())).subarray(0, -4),
        single: () => bone('Head', turn('y', 5)),
    };
    for (const [name, make] of Object.entries(kinds)) {
        const { door, from, pass } = standIn();
        const b = make(), by = [0]; // (looked at by the end of each millisecond)
        for (let ms = 0; ms < 3000; ms += 1) {
            for (let i = 0; i < (name === 'single' ? 20 : 1); i += 1) door.packet(b, from('a'));
            by.push(door.looked);
            pass(1);
        }
        let worst = 0;
        for (let ms = 1000; ms < by.length; ms += 1) worst = Math.max(worst, by[ms] - by[ms - 1000]);
        assert.ok(worst <= MESSAGES_MOST && worst >= MESSAGES_MOST * 0.3, `${name}: ${worst} in a second`);
    }
    assert.equal(MESSAGES_MOST, 10000);
});

test("a whole body's sender, 60 times a second, is read in full; one that makes more than we read has whole frames dropped, so every part still gets in, evenly", () => {
    for (const [hz, most] of [[60, 17], [240, 110]]) for (const plain of [false, true]) for (const bonesOnly of [false, true]) {
        const { door, from, pass } = standIn();
        const last = new Map(), seen = new Map();
        for (let i = 0; i < hz * 8; i += 1) {
            const t = i / hz, list = send.messagesAt(t).slice(0, bonesOnly ? -14 : undefined);
            // (Each finger, arm, the head and the face: when each last got in, and the longest it went without.)
            for (const p of send.packets(list, { plain })) door.packet(p, from('a'));
            for (const n of ['head', 'leftupperarm', 'rightlittledistal', ...(bonesOnly ? [] : ['face'])]) {
                const at0 = n === 'face' ? door.at.face : door.bones.has(n) ? door.bones.get(n).at : -Infinity;
                if (at0 !== last.get(n)) { if (t > 1) seen.set(n, Math.max(seen.get(n) || 0, at0 - (last.get(n) || at0))); last.set(n, at0); }
            }
            pass(1000 / hz);
        }
        for (const [n, gap] of seen) assert.ok(gap > 0 && gap <= most, `${n} went ${Math.round(gap)} ms without (${hz} a second, ${plain ? 'plain' : 'bundled'}, ${bonesOnly ? 'bones only' : 'whole'})`);
        assert.equal(seen.size, bonesOnly ? 3 : 4);
    }
});

test('whatever a sender wraps its frame in, or sends beside it, each part goes on getting in', () => {
    // (Two milliseconds either way, from a fixed seed: no app's timer is even.)
    let seed = 99;
    const jitter = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648) * 4 - 2; };
    const pose = (t) => send.messagesAt(t), some = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => bundle(...list.slice(i * n, i * n + n)));
    const device = (n, t) => Array.from({ length: n }, (_, i) => ['Tra/Pos', 'Tra/Pos/Local'].map((k) => message(`/VMC/Ext/${k}`, 'sfffffff', `device${i}`, t, 0, 0, 0, 0, 0, 1))).flat();
    const kinds = {
        'in one, four bundles inside': (t) => [bundle(...some(pose(t), 18))],
        'each message in a bundle of its own, in one': (t) => [bundle(...some(pose(t), 1))],
        '14 devices after the face, plain': (t) => [...pose(t), ...device(14, t)],
        '14 devices after the face, bundled': (t) => [...send.packets(pose(t)), ...some(device(14, t), 7)],
        'devices every other frame': (t) => [bundle(...pose(t), ...(Math.round(t * 1000) % 2 ? device(30, t) : []))],
        'devices every other frame, plain': (t) => [...pose(t), ...(Math.round(t * 1000) % 2 ? device(30, t) : [])],
    };
    for (const [name, make] of Object.entries(kinds)) for (const hz of [60, 90]) for (const even of [true, false]) {
        const { door, from, pass } = standIn();
        let last = null, gap = 0, now = 0;
        for (let i = 0; i < hz * 6; i += 1) {
            for (const p of make(i / hz)) door.packet(p, from('a'));
            if (door.at.head !== last) { if (now > 2000) gap = Math.max(gap, door.at.head - last); last = door.at.head; }
            const ms = 1000 / hz + (even ? 0 : jitter());
            now += ms; pass(ms);
        }
        assert.ok(gap > 0 && gap <= 250, `${name}, ${hz} a second${even ? '' : ', uneven'}: ${Math.round(gap)} ms without`);
    }
});

test("a sender that ends its frame twice, the body and then the face, as one that passes another's on may: neither is ever locked out", () => {
    // (Each half ends with its own Apply. At the same moment or a little after, even or not, and at rates we read in full and rates we can't.)
    // (An iPhone's 52 shapes: the ones we read, and the rest of them.)
    const ours = [...BLENDS.keys()].filter((n) => /^(?:eye|jaw|mouth|brow)/.test(n) && !n.includes('_')), shapes = [...ours, ...Array.from({ length: 52 - ours.length }, (_, i) => `noseSneer${i}`)];
    const body = (t) => [ok(), time(t), ...send.BODY.map((n) => bone(n, turn('z', (t * 60) % 40))), apply()];
    const face = (t) => [...shapes.map((n, i) => blend(n, (Math.sin(t * 7 + i) + 1) / 2)), apply()];
    assert.ok(ours.length > 20 && shapes.length === 52);
    let seed = 31;
    const jitter = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (const hz of [30, 60, 90, 144]) for (const after of [0, 2, 8]) for (const uneven of [0, 3]) {
        const { door, from, pass } = standIn();
        const events = [];
        for (let i = 0; i < hz * 6; i += 1) for (const [k, make] of [[0, body], [after, face]]) events.push({ at: (i * 1000) / hz + k + uneven * jitter(), b: bundle(...make(i / hz)) });
        events.sort((a, b) => a.at - b.at);
        const last = { head: 0, face: 0 }, gap = { head: 0, face: 0 };
        let now = 0;
        const look = () => { for (const k of ['head', 'face']) { const came = door.at[k] - 1000; if (came >= 0 && came !== last[k]) { gap[k] = Math.max(gap[k], came - last[k]); last[k] = came; } } };
        for (const { at: when, b } of events) { pass(when - now); now = when; door.packet(b, from('a')); look(); }
        for (const k of ['head', 'face']) {
            const worst = Math.max(gap[k], now - last[k]);
            assert.ok(worst <= 150, `${k} went ${Math.round(worst)} ms without (${hz} a second, the face ${after} ms after${uneven ? ', uneven' : ''})`);
        }
    }
});

test('nothing is ever sent back: not on a frame, noise or a second sender; the file has no send in it', async () => {
    const { door, sockets, from, pass } = standIn();
    await door.open({ port: 4231, net: 'pc' });
    const hear = (b, who) => sockets[0].on1.message(b, from(who));
    for (const b of [bundle(ok(), time(1), bone('Head'), blend('Joy', 1), apply()), Buffer.from('noise'), message('/VMC/Ext/Set/Period', 'iiiiii', 1, 1, 1, 1, 1, 1)]) { hear(b, 'a'); hear(b, 'b'); pass(30); }
    assert.deepEqual([door.bones.size, sockets[0].sent], [1, 0]);
    for (const f of ['vmcIn.js', 'vtuberOther.js']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8'), /\.(?:send|connect)\s*\(/, f);
});

test('malformed packets through the door: nothing kept, nothing thrown', () => {
    const { door, from, pass } = standIn();
    const good = bundle(bone('Head', turn('y', 10)), blend('Joy', 1), apply());
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 3000; i += 1) {
        const b = Buffer.from(good.subarray(0, i % 3 ? good.length : Math.floor(rnd() * good.length)));
        for (let k = 0; k < 4; k += 1) if (b.length) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
        door.packet(b, from('a'));
        pass(3);
    }
    for (const { q } of door.bones.values()) near(Math.hypot(...q), 1, 1e-9, 'a turn kept');
    for (const n of [...door.blends.values(), ...door.pending.values()]) assert.ok(n >= 0 && n <= 1);
});

test('a frame on Blend/Apply, or once 20 ms have passed with bones only; 60 a second at most', () => {
    const { door, frames, from, pass } = standIn();
    door.packet(bundle(bone('Head'), blend('Joy', 1)), from('a'));
    assert.deepEqual([frames.length, door.blends.size], [0, 0]);
    pass(5);
    door.packet(apply(), from('a'));
    assert.deepEqual([frames.length, door.blends.get('happy')], [1, 1]);
    pass(100);
    assert.equal(frames.length, 1);
    door.packet(bone('Head', turn('y', 3)), from('a'));
    pass(19);
    assert.equal(frames.length, 1);
    pass(1);
    assert.equal(frames.length, 2);
    // (A tracker at 120 a second.)
    const n = frames.length;
    for (let i = 0; i < 240; i += 1) { door.packet(bundle(bone('Head', turn('y', i / 10)), apply()), from('a')); pass(1000 / 120); }
    assert.ok(frames.length - n <= 121 && frames.length - n >= 100, `${frames.length - n} in two seconds`);
});

test("a part counts once it has moved: arms sent still, as most senders send what they don't track, aren't arriving", () => {
    const moved = (parts) => {
        const { door, from, pass } = standIn();
        for (let i = 0; i < 60; i += 1) { for (const p of send.packets(send.messagesAt(3 + i / 30, { parts }))) door.packet(p, from('a')); pass(1000 / 30); }
        assert.equal(door.bones.has('rightupperarm'), true);
        return Object.keys(door.moved).filter((k) => door.moved[k] && door.came(k, 1000)).join();
    };
    assert.equal(moved(['face', 'head']), 'face,head');
    assert.equal(moved(['face', 'head', 'hands']), 'face,head,r'); // (it's the right arm that waves)
    assert.equal(moved(['hands']), 'r');
});

test('a glove that sends a hand with no arm: heard, but no arm is said to be arriving, for none can be placed', () => {
    const { door, from, pass } = standIn();
    for (let i = 0; i < 30; i += 1) { door.packet(bundle(bone('RightHand', turn('z', i * 3)), bone('RightIndexProximal', turn('z', -i)), apply()), from('a')); pass(33); }
    assert.deepEqual([door.came('r', 1000), door.limb('r', 1000)], [true, false]);
    for (let i = 0; i < 30; i += 1) { door.packet(bundle(bone('RightUpperArm'), bone('RightLowerArm'), bone('RightHand', turn('z', i)), apply()), from('a')); pass(33); }
    assert.deepEqual([door.limb('r', 1000), door.limb('l', 1000)], [true, false]);
});

/* ---- The mix ------------------------------------------------------------------------------------------------------------------------- */

test("the mix: each part from the one chosen; a source gone quiet eases to rest and never jumps to the other's; an arm is left out", () => {
    const webcam = makeParts(), other = makeParts(), shown = makeShown();
    const choice = { face: 'other', head: 'webcam', hands: 'webcam' };
    const all = (parts, n, now) => { see(parts.face, { bl: n, ha: n }, now); see(parts.head, { hy: n * 10 }, now); see(parts.l, { al: 1, ulx: n }, now); };
    for (let t = 0; t <= 1000; t += 20) { all(webcam, 0.2, t); all(other, 0.8, t); }
    const f = mix(webcam, other, choice, 1000, shown);
    assert.deepEqual([f.bl, f.hy, f.ulx, f.v, 'fl' in f], [0.8, 2, 0.2, 2, false]);
    assert.deepEqual([mix(webcam, other, { ...choice, face: 'webcam' }, 1000).bl, mix(webcam, other, { face: 'other', head: 'other', hands: 'other' }, 1000).ulx], [0.2, 0.8]);
    // The other tracker goes quiet: held 300 ms, then down to rest over 800, steadily; the webcam's 0.2 never shows.
    let last = 0.8;
    for (let t = 1020; t <= 3000; t += 20) {
        all(webcam, 0.2, t);
        const { bl, hy } = mix(webcam, other, choice, t, shown);
        assert.equal(hy, 2);
        assert.ok(bl <= last && last - bl < 0.03, `${t}: ${last} to ${bl}`);
        if (t <= 1000 + FRESH_MS) assert.equal(bl, 0.8);
        if (t >= 1000 + FRESH_MS + OUT_MS + 20) assert.equal(bl, 0);
        last = bl;
    }
    // Back again: in from rest, no jump.
    for (let t = 3000; t <= 3400; t += 20) { all(webcam, 0.2, t); all(other, 0.8, t); const { bl } = mix(webcam, other, choice, t, shown); assert.ok(bl >= last && bl - last < 0.09, `${t}: ${last} to ${bl}`); last = bl; }
    assert.equal(last, 0.8);
    // The webcam's arm out of sight: gone from the frame after 300 ms, the other tracker's not in its place.
    for (let t = 3420; t <= 3800; t += 20) { see(webcam.head, { hy: 1 }, t); see(other.l, { al: 1, ulx: 0.9 }, t); }
    assert.equal('al' in mix(webcam, other, choice, 3700), true);
    assert.equal('al' in mix(webcam, other, choice, 3720), false);
    // Only arms coming: no face, said. Nothing coming: no frame.
    see(webcam.l, { al: 1 }, 9000);
    assert.equal(mix(webcam, other, choice, 9000).fl, 1);
    assert.equal(mix(webcam, other, choice, 9301), null);
});

test('nothing coming for a while, then the same again: the face and head are sent as they were left, not from lower down', () => {
    // (With no frame, or one that says there's no face, the overlay holds the last by itself.)
    for (const gap of [320, 350, 500, 900, 1100, 5000]) for (const arm of [false, true]) {
        const webcam = makeParts(), other = makeParts(), shown = makeShown(), choice = { face: 'other', head: 'other', hands: 'webcam' };
        const come = (t) => { see(other.head, { hy: 30 }, t); see(other.face, { mo: 0.6 }, t); };
        const sent = [];
        const step = (t) => { const f = mix(webcam, other, choice, t, shown); if (f && !f.fl) sent.push([f.hy, f.mo]); };
        for (let t = 0; t <= 600; t += 30) { come(t); step(t); }
        for (let t = 630; t < 600 + gap; t += 30) { if (arm) see(webcam.l, { al: 1 }, t); step(t); }
        for (let t = 600 + gap; t < 1200 + gap; t += 30) { come(t); step(t); }
        assert.ok(sent.length > 40 && sent.every(([hy, mo]) => hy === 30 && mo === 0.6), `${gap} ms, ${arm ? 'an arm' : 'nothing'}: ${JSON.stringify(sent.find(([hy]) => hy !== 30))}`);
    }
    // Only the head comes back: the face eases on from where the overlay has it, a step at most; once that's at rest by itself, it never shows again.
    for (const [gap, mo] of [[1000, '0.70'], [1800, '0.70'], [1810, '0.00'], [600000, '0.00']]) {
        const webcam = makeParts(), other = makeParts(), shown = makeShown(), choice = { face: 'other', head: 'other', hands: 'webcam' };
        see(other.head, { hy: 30 }, 0); see(other.face, { mo: 0.8 }, 0);
        assert.equal(mix(webcam, other, choice, 0, shown).mo, 0.8);
        see(other.head, { hy: 30 }, gap);
        const f = mix(webcam, other, choice, gap, shown);
        assert.deepEqual([f.mo.toFixed(2), f.hy], [mo, 30], `${gap} ms`);
    }
});

test("a source picked that hasn't been heard for minutes: its old face is never sent; the one showing eases out", () => {
    const webcam = makeParts(), other = makeParts(), shown = makeShown(), choice = { face: 'other', head: 'other', hands: 'other' };
    see(webcam.face, { mo: 1 }, 0);
    for (let t = 300000; t <= 301000; t += 30) { see(other.head, { hy: 5 }, t); see(other.face, { mo: 0.2 }, t); mix(webcam, other, choice, t, shown); }
    let last = 0.2;
    for (let t = 301030; t < 302500; t += 30) {
        see(other.head, { hy: 5 }, t); see(other.face, { mo: 0.2 }, t);
        const f = mix(webcam, other, { ...choice, face: 'webcam' }, t, shown);
        assert.ok(f.mo <= last && f.hy === 5, `${t}: ${f.mo}`);
        last = f.mo;
    }
    assert.equal(last, 0);
});
