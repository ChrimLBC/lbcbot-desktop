#!/usr/bin/env node
'use strict';

/**
 * A stand-in for another tracker (VT-36): a made-up person waving, nodding, smiling, looking round, making a fist and talking, sent over VMC as
 * a Unity app sends it. It proves the app's reading against our own reading of the protocol's page, and nothing about any real app.
 *
 *   node tools/vmc-send.js [--port 39539] [--host 127.0.0.1] [--seconds 30] [--hz 60] [--face vrm|vrm1|iphone] [--parts face,head,hands] [--plain]
 *     --parts  only these move; the rest of the body is sent all the same, still in its T-pose, as most senders do
 *     --plain  one message a packet, with no bundles
 */

/* ---- Writing the packets ------------------------------------------------------------------------------------------------------------ */

const text = (s) => { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]); };
const float = (n) => { const b = Buffer.alloc(4); b.writeFloatBE(n); return b; };
const int = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
/** A message: `types` one letter an argument (i f s T F b). */
const message = (address, types = '', ...args) => Buffer.concat([text(address), text(`,${types}`), ...[...types].flatMap((t, i) => (
    t === 's' ? [text(args[i])] : t === 'f' ? [float(args[i])] : t === 'i' ? [int(args[i])]
        : t === 'b' ? [int(args[i].length), args[i], Buffer.alloc((4 - (args[i].length % 4)) % 4)] : []))]);
const bundle = (...parts) => Buffer.concat([Buffer.from('#bundle\0', 'latin1'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), ...parts.flatMap((p) => [int(p.length), p])]);

/** The five messages. A turn is [x, y, z, w]. */
const bone = (name, q = [0, 0, 0, 1], p = [0, 0, 0]) => message('/VMC/Ext/Bone/Pos', 'sfffffff', name, ...p, ...q);
const blend = (name, n) => message('/VMC/Ext/Blend/Val', 'sf', name, n);
const apply = () => message('/VMC/Ext/Blend/Apply');
const ok = () => message('/VMC/Ext/OK', 'i', 1);
const time = (s) => message('/VMC/Ext/T', 'f', s);

/* ---- The person --------------------------------------------------------------------------------------------------------------------- */

/** A turn of `deg` about Unity's x, y or z. */
const turn = (axis, deg) => { const h = (deg * Math.PI) / 360, q = [0, 0, 0, Math.cos(h)]; q['xyz'.indexOf(axis)] = Math.sin(h); return q; };
/** The first turn, and inside it the next, and so on. */
const turns = (...qs) => qs.reduce((a, b) => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]);

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'], JOINTS = ['Proximal', 'Intermediate', 'Distal'];
/** Unity's HumanBodyBones, as every one of them is sent. */
const BODY = ['Hips', 'LeftUpperLeg', 'RightUpperLeg', 'LeftLowerLeg', 'RightLowerLeg', 'LeftFoot', 'RightFoot', 'Spine', 'Chest', 'Neck', 'Head',
    'LeftShoulder', 'RightShoulder', 'LeftUpperArm', 'RightUpperArm', 'LeftLowerArm', 'RightLowerArm', 'LeftHand', 'RightHand', 'LeftToes', 'RightToes',
    'LeftEye', 'RightEye', 'Jaw', ...['Left', 'Right'].flatMap((s) => FINGERS.flatMap((f) => JOINTS.map((j) => s + f + j))), 'UpperChest'];

/** 0 before `from`, 1 between, 0 after `to`, eased over `ease` s at each end. */
const during = (t, from, to, ease = 0.6) => {
    const x = Math.max(0, Math.min(1, Math.min(t - from, to - t) / ease));
    return x * x * (3 - 2 * x);
};
const mixTo = (a, b, k) => a + (b - a) * k;

/** What the person does, second by second, over and over: [from, to, what]. */
const PLAY = Object.freeze({ wave: [2, 8], nod: [9, 12.5], smile: [13, 17], look: [18, 22], fist: [22.5, 27], talk: [22.5, 28] });
const PLAY_S = 30;

/** The person at `t` seconds: { bones: Map name -> turn, face: { happy, blink, aa .. } }. */
function personAt(t0) {
    const t = t0 % PLAY_S, bones = new Map(), at = (k) => during(t, ...PLAY[k]);
    const wave = at('wave'), fist = at('fist'), nod = at('nod'), look = at('look'), smile = at('smile'), talk = at('talk');
    // The right arm: hanging, or out with the forearm up and the palm to the camera, swinging.
    const swing = 28 * Math.sin((t - PLAY.wave[0]) * Math.PI * 3) * wave;
    bones.set('RightUpperArm', turn('z', mixTo(-74, 4, wave)));
    bones.set('RightLowerArm', turns(turn('z', mixTo(6, 78 + swing, wave)), turn('x', -90 * wave)));
    // The left: hanging, or its hand up in front, closing twice.
    bones.set('LeftUpperArm', turns(turn('z', mixTo(74, 58, fist)), turn('y', 20 * fist)));
    bones.set('LeftLowerArm', turns(turn('z', mixTo(-6, -118, fist)), turn('x', -90 * fist)));
    const closed = fist * (0.5 - 0.5 * Math.cos((t - PLAY.fist[0]) * Math.PI * 0.9));
    for (const [side, k, out] of [['Left', mixTo(0.12, closed, fist), 1], ['Right', 0.12 * (1 - wave), -1]]) {
        for (const f of FINGERS.slice(1)) for (const j of JOINTS) bones.set(side + f + j, turn('z', out * 82 * k));
        bones.set(`${side}ThumbIntermediate`, turn('y', out * 50 * k));
        bones.set(`${side}ThumbDistal`, turn('y', out * 55 * k));
    }
    // The head: three nods; a look to their own left, then their right with the head tilted.
    const dip = 16 * nod * (0.5 - 0.5 * Math.cos((t - PLAY.nod[0]) * Math.PI * 1.7)), sway = Math.sin(t * 0.9) * 1.5;
    const over = look * 32 * Math.sin((t - PLAY.look[0]) * Math.PI * 0.5);
    bones.set('Neck', turns(turn('y', -over * 0.4 + sway), turn('x', dip * 0.4)));
    bones.set('Head', turns(turn('y', -over * 0.6), turn('x', dip * 0.6), turn('z', over * 0.25)));
    // The face: a blink every three seconds or so, the smile, and vowels one after another.
    const b = (t % 3.1) / 0.16, say = (k) => Math.max(0, Math.sin(t * 9 + k * 2.2)) ** 2 * talk * 0.8;
    return { bones, face: { blink: b < 1 ? Math.sin(b * Math.PI) : 0, happy: smile, aa: say(0), ih: say(1) * 0.6, oh: say(2) } };
}

/** The face's messages: VRM 0's names, VRM 1's, or an iPhone's shapes. */
function faceMessages({ blink, happy, aa, ih, oh }, names) {
    if (names === 'iphone') {
        const s = { eyeBlinkLeft: blink, eyeBlinkRight: blink, mouthSmileLeft: happy * 0.8, mouthSmileRight: happy * 0.8, jawOpen: Math.max(aa, oh * 0.7) * 0.7, mouthFunnel: oh * 0.5,
            mouthStretchLeft: ih * 0.4, mouthStretchRight: ih * 0.4 };
        for (const n of ['browInnerUp', 'browDownLeft', 'browDownRight', 'mouthClose', 'mouthPucker', 'eyeLookInLeft', 'eyeLookOutLeft', 'cheekPuff', 'jawForward', 'tongueOut']) s[n] = 0;
        return Object.entries(s).map(([n, v]) => blend(n, v));
    }
    const say = names === 'vrm1' ? { blink, happy, aa, ih, ou: 0, ee: 0, oh, angry: 0, sad: 0, relaxed: 0, neutral: 0 }
        : { Blink: blink, Joy: happy, A: aa, I: ih, U: 0, E: 0, O: oh, Angry: 0, Sorrow: 0, Fun: 0, Neutral: 0, Blink_L: 0, Blink_R: 0 };
    return Object.entries(say).map(([n, v]) => blend(n, v));
}

const PARTS = { face: () => false, head: (n) => /^(?:Neck|Head)$/.test(n), hands: (n) => /^(?:Left|Right)(?:Shoulder|UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/.test(n) };

/** One frame's messages at `t` seconds. `parts`: which of the person moves. */
function messagesAt(t, { names = 'vrm', parts = ['face', 'head', 'hands'] } = {}) {
    const { bones, face } = personAt(t);
    const moves = (n) => parts.some((p) => PARTS[p](n));
    return [ok(), time(t), message('/VMC/Ext/Root/Pos', 'sfffffff', 'root', 0, 0, 0, 0, 0, 0, 1),
        ...BODY.map((n) => bone(n, (moves(n) && bones.get(n)) || undefined)),
        ...faceMessages(parts.includes('face') ? face : { blink: 0, happy: 0, aa: 0, ih: 0, oh: 0 }, names), apply()];
}

/** Messages as packets: twelve to a bundle, or each its own. */
function packets(messages, { plain = false, each = 12 } = {}) {
    if (plain) return messages;
    const out = [];
    for (let i = 0; i < messages.length; i += each) out.push(bundle(...messages.slice(i, i + each)));
    return out;
}

module.exports = { message, bundle, bone, blend, apply, ok, time, turn, turns, personAt, messagesAt, packets, BODY, PLAY, PLAY_S };

if (require.main === module) {
    const arg = (name, or) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? or : process.argv[i + 1]; };
    const port = Number(arg('port', 39539)), host = arg('host', '127.0.0.1'), seconds = Number(arg('seconds', 30)), hz = Number(arg('hz', 60));
    const options = { names: arg('face', 'vrm'), parts: arg('parts', 'face,head,hands').split(',') }, plain = process.argv.includes('--plain');
    const socket = require('dgram').createSocket('udp4'), t0 = performance.now();
    let n = 0, answers = 0;
    socket.on('message', () => { answers += 1; });
    socket.bind({ port: 0, address: host === '127.0.0.1' ? '127.0.0.1' : undefined }, () => {
        const next = () => {
            const t = (performance.now() - t0) / 1000;
            if (t >= seconds) { socket.close(); console.log(JSON.stringify({ frames: n, seconds, answers })); return; }
            // (By the clock, however coarse the timer: every frame that's due.)
            if (n <= t * hz) { for (const p of packets(messagesAt(n / hz, options), { plain })) socket.send(p, port, host); n += 1; }
            setTimeout(next, Math.max(0, (n / hz - (performance.now() - t0) / 1000) * 1000));
        };
        next();
    });
}
