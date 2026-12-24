'use strict';

const path = require('path');
const { readOsc, PACKET_MOST } = require('./osc');
const { BONES, BLENDS, headTurn } = require('./vmcFrame');

/**
 * The door another tracker comes in by (VT-36): a UDP port, open only between `open()` and `close()`, that reads five VMC messages
 * (https://protocol.vmc.info/marionette-spec: Bone/Pos, Blend/Val, Blend/Apply, OK, T) and drops everything else.
 *
 * <p>Anyone who can reach the port can write to it, so:
 * - it listens on this computer alone (127.0.0.1) unless the person chose their network;
 * - on the network, a sender from outside it (an address on the internet) is dropped;
 * - the first sender of a bone or a face value is kept (its address and port) until it has sent none for QUIET_MS; anybody else is dropped meanwhile;
 * - a packet over PACKET_BYTES is dropped unread, and a malformed one gives nothing (osc.js);
 * - a number that isn't finite and a turn that isn't of length 1 are dropped;
 * - names are looked up in a fixed list (Maps), and what's kept is the list's own name, never the text that came;
 * - at most MESSAGES_MOST messages are read in any one second, the rest dropped unread;
 * - nothing is ever sent back: there is no send in this file.
 *
 * <p>MESSAGES_MOST is a whole body and an iPhone's face (about 110 a frame) 60 times a second, and half as much again. Of a sender that makes more,
 * what's dropped is a whole frame at a time (`room`): dropped as they come, the ones at the end of each of its frames would never get in.
 */

const PACKET_BYTES = 64 * 1024, QUIET_MS = 5000;
/** At most this many messages read in any one second: BURST at once (room for a body and a face that each end with an Apply), and HZ a second on top. */
const MESSAGES_MOST = 10000, BURST = 2 * PACKET_MOST, HZ = MESSAGES_MOST - BURST;
/** A sender's frame let go by with nothing in it to say where it ends: this long (ms). */
const SKIP_MS = 34;
/** Bones with no Blend/Apply after them make a frame once this has passed; frames are this far apart at least (60 a second). */
const GATHER_MS = 20, FRAME_MS = 1000 / 60;
/** A sender whose last Blend/Apply is this old doesn't send them: its face counts without. */
const APPLY_MS = 1000;
/** A turn's length may be this far from 1 (its square): a float's rounding, no more. */
const UNIT_OFF = 0.02;
/** A part counts once it has moved this much from how it first came (the cosine of half of 1 degree; a share of a face's shape). Most senders send a
 *  whole body whatever they track, the rest of it still: arms nobody tracks would hold the avatar in a T-pose. */
const MOVED_COS = Math.cos(Math.PI / 360), MOVED_SHAPE = 0.02;
/** The addresses. A name no longer than the longest in either list. */
const APPLY = Buffer.from('/VMC/Ext/Blend/Apply', 'latin1'), NAME_MOST = 40;
const TAKEN = new Map([['/VMC/Ext/Bone/Pos', 'bone'], ['/VMC/Ext/Blend/Val', 'blend'], ['/VMC/Ext/Blend/Apply', 'apply'], ['/VMC/Ext/OK', 'ok'], ['/VMC/Ext/T', 'time']]);
const HOSTS = { pc: '127.0.0.1', network: '0.0.0.0' };
/** This PC, and the addresses kept for people's own networks: a home's or an office's, a cable's between two PCs, a private one between their devices. */
const OWN_NETWORK = /^(?:127|10|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;
const FREE_TRIES = 20;

const finite = (n) => typeof n === 'number' && Number.isFinite(n);

/** A message as one of the five, checked: { kind, name, q | n }, or null: another, or not right. */
function cleanMessage({ address, args }) {
    const kind = TAKEN.get(address);
    if (!kind) return null;
    if (kind === 'apply' || kind === 'ok') return { kind };
    if (kind === 'time') return finite(args[0]) && args[0] >= 0 ? { kind, n: args[0] } : null;
    if (typeof args[0] !== 'string' || args[0].length > NAME_MOST) return null;
    const low = args[0].toLowerCase();
    if (kind === 'blend') {
        const name = BLENDS.get(low), n = args[1];
        return name !== undefined && finite(n) ? { kind, name, n: n < 0 ? 0 : n > 1 ? 1 : n } : null;
    }
    if (!BONES.has(low)) return null;
    for (let i = 1; i <= 7; i += 1) if (!finite(args[i])) return null;
    const [x, y, z, w] = args.slice(4, 8), len2 = x * x + y * y + z * z + w * w;
    if (Math.abs(len2 - 1) > UNIT_OFF) return null;
    const k = 1 / Math.sqrt(len2);
    return { kind, name: low, q: [x * k, y * k, z * k, w * k] };
}

/**
 * The ports something on this PC already listens on, Windows only. Windows lets a port open on 127.0.0.1 while another app has it on every
 * address, and hands us what was meant for that app: opening it can't tell, so its own list is read. An empty Set where there's no need, or no answer.
 */
function portsInUse(platform = process.platform, run = require('child_process').execFile) {
    if (platform !== 'win32') return Promise.resolve(new Set());
    const netstat = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
    return new Promise((resolve) => {
        run(netstat, ['-an', '-p', 'UDP'], { windowsHide: true, timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, out) => {
            const ports = new Set();
            if (!error) for (const m of String(out).matchAll(/^\s*UDP\s+\S+:(\d+)\s/gm)) ports.add(Number(m[1]));
            resolve(ports);
        });
    });
}

class VmcIn {
    /**
     * `onFrame()`: something new has come, at most 60 times a second; `onState()`: the door opened, closed or couldn't. `createSocket`: dgram's; `inUse`:
     * portsInUse. `now`: a clock that only goes forward (ms).
     */
    constructor({ onFrame = () => {}, onState = () => {}, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout,
        createSocket = (o) => require('dgram').createSocket(o), inUse = portsInUse } = {}) {
        Object.assign(this, { onFrame, onState, now, setTimer, clearTimer, createSocket, inUse });
        this.socket = null;
        /** 'closed' | 'opening' | 'open' | 'taken' (another app has the port, or the system keeps it) | 'stopped' (an error once it was open) */
        this.state = 'closed';
        this.free = null; // a port that's free, when this one is taken
        this.looked = 0; // messages looked at, ever
        this.gen = 0; // moved on by every open and close: one still waiting lands nowhere
        this.timer = null;
        this.asking = null; // the ports in use, being asked for: one asking at a time
        this.forget();
    }

    /** Nobody has come yet. */
    forget() {
        this.who = null;
        this.heardAt = -Infinity; // a bone or a face value, last
        this.helloAt = -Infinity; // anything of the five, last
        this.othersAt = -Infinity; // when somebody else was last turned away
        this.bones = new Map(); // name -> { q, at, first, set }
        this.blends = new Map();
        this.pending = new Map(); // the face's values since the last Apply
        this.firsts = new Map(); // each face value as it first came
        this.appliedAt = -Infinity;
        this.time = null; // the sender's clock, seconds, and when it last said it
        this.timeAt = -Infinity;
        /** When each part last came, and whether it has ever moved. */
        this.at = { face: -Infinity, head: -Infinity, l: -Infinity, r: -Infinity };
        this.moved = { face: false, head: false, l: false, r: false };
        this.tokens = BURST;
        this.filledAt = this.now();
        // The sender's frame being read: its number, how many messages it's had, how many a whole one has, and whether one is being let go by.
        this.set = 1; this.setN = 0; this.usual = 0; this.setStart = true; this.skipFrom = null;
        this.lastFrameAt = -Infinity;
        this.news = false; // a bone or a face value since the last frame
        if (this.timer) this.clearTimer(this.timer);
        this.timer = null;
    }

    /* ---- The door ---- */

    /** Open `port`, to this computer (`net` 'pc') or to the network ('network'); one that's open is closed first. Answers the state. */
    async open({ port, net }) {
        // (Its number taken before anything is waited for: of two asked for at once, or one closed at once, only the last lands.)
        const closed = this.close(true), { gen } = this;
        await closed;
        if (gen !== this.gen) return this.state;
        this.setState('opening');
        // (No answer, or Windows won't even start its own list: none in use, and opening the port says the rest.)
        if (!this.asking) this.asking = this.inUse().catch(() => new Set()).finally(() => { this.asking = null; });
        const used = await this.asking;
        if (gen !== this.gen) return this.state;
        const why = used.has(port) ? 'EADDRINUSE' : await this.bind(port, HOSTS[net === 'network' ? 'network' : 'pc'], gen);
        if (gen !== this.gen) return this.state;
        if (!why) return this.setState('open');
        const free = await this.freeAfter(port, used);
        if (gen !== this.gen) return this.state;
        this.free = free;
        return this.setState('taken');
    }

    /** Bind and keep: null, or why it couldn't. */
    bind(port, address, gen) {
        return new Promise((resolve) => {
            const socket = this.createSocket({ type: 'udp4' });
            this.socket = socket;
            // (An error once it's open, the network gone from under it: the door is shut and the page says so.)
            socket.on('error', (e) => {
                if (this.socket === socket) this.socket = null;
                try { socket.close(); } catch { /* closed */ }
                resolve((e && e.code) || 'error');
                if (gen === this.gen && this.state === 'open') { this.forget(); this.setState('stopped'); }
            });
            socket.on('message', (buf, from) => { if (gen === this.gen && this.socket === socket) this.packet(buf, from); });
            socket.bind({ port, address }, () => resolve(null));
        });
    }

    /** The next port nobody has, tried on this computer alone (never the network: that's what Windows asks about). Null: none of the next 20. */
    async freeAfter(port, used) {
        for (let p = port + 1; p <= Math.min(65535, port + FREE_TRIES); p += 1) {
            if (used.has(p)) continue;
            const ok = await new Promise((resolve) => {
                const s = this.createSocket({ type: 'udp4' });
                s.on('error', () => { try { s.close(); } catch { /* closed */ } resolve(false); });
                s.bind({ port: p, address: HOSTS.pc }, () => s.close(() => resolve(true)));
            });
            if (ok) return p;
        }
        return null;
    }

    /** Shut: the socket and the timer gone, everything that came forgotten. */
    async close(quietly = false) {
        this.gen += 1;
        const s = this.socket;
        this.socket = null;
        this.free = null;
        this.forget();
        if (s) await new Promise((resolve) => { try { s.close(resolve); } catch { resolve(); } });
        if (!quietly) this.setState('closed');
    }

    setState(state) {
        const was = this.state;
        this.state = state;
        if (was !== state) this.onState(state);
        return state;
    }

    /* ---- What comes in ---- */

    /** One packet, from whoever sent it. */
    packet(buf, from) {
        // (Neither a message nor a bundle, or from outside the network: dropped at no cost to the sender we're after.)
        if (buf.length > PACKET_BYTES || (buf[0] !== 0x2f && buf[0] !== 0x23) || !OWN_NETWORK.test(from.address)) return;
        const now = this.now(), who = `${from.address} ${from.port}`;
        const quiet = now - this.heardAt > QUIET_MS;
        if (this.who !== null && this.who !== who && !quiet) { this.othersAt = now; return; }
        if (!this.room(buf, now)) return;
        const most = Math.min(PACKET_MOST, Math.floor(this.tokens)), { messages, looked } = readOsc(buf, most);
        this.tokens -= Math.max(1, looked);
        this.looked += Math.max(1, looked);
        if (!messages.length && looked >= most && most < PACKET_MOST) { this.ranOut(buf, now); return; }
        const ours = messages.map(cleanMessage).filter(Boolean);
        if (ours.length) this.helloAt = now;
        // (Only a bone or a face value takes the door and keeps it: noise, or an app that only says it's there, never holds it.)
        const says = ours.some((m) => m.kind === 'bone' || m.kind === 'blend');
        if (!ours.length || (!says && (this.who !== who || quiet))) {
            // (The sender's own, all the same: its headset and controllers, sent beside the body, are part of its frame and of what that costs.)
            this.setN += looked;
            if (this.who === who && !quiet) this.setStart = false;
            return;
        }
        if (this.who !== who || quiet) { const { tokens, filledAt, usual } = this; this.forget(); Object.assign(this, { who, tokens, filledAt, usual, helloAt: now }); }
        if (says) this.heardAt = now;
        this.setN += looked - ours.length;
        this.setStart = false;
        let apply = false;
        for (const m of ours) apply = this.take(m, now) || apply;
        if (apply) this.gathered(true); else if (this.news && !this.timer) this.wait(GATHER_MS);
    }

    /**
     * Whether there's room to read this packet. Messages are read out of a bucket of BURST filled at HZ a second. At the start of a sender's frame
     * with less left in it than a whole frame takes, that frame is let go by to its Blend/Apply (found without reading it) or for SKIP_MS, and so
     * are the ones after it until the bucket is full: a sender that ends its frame twice would else have the same half let go by every time.
     */
    room(buf, now) {
        this.tokens = Math.min(BURST, this.tokens + (Math.max(0, now - this.filledAt) * HZ) / 1000);
        this.filledAt = now;
        if (this.skipFrom !== null) {
            const ends = buf.includes(APPLY);
            if (ends || now - this.skipFrom >= SKIP_MS) { this.skipFrom = null; this.setStart = true; }
            if (ends || this.skipFrom !== null) return false;
        }
        if (this.setStart && this.tokens < Math.min(BURST, this.usual)) {
            this.usual = BURST;
            if (!buf.includes(APPLY)) this.skipFrom = now;
            return false;
        }
        if (this.tokens >= 1) return true;
        if (!this.setStart) this.ranOut(buf, now);
        return false;
    }

    /** Nothing left inside a sender's frame, bigger than its last: the rest of it is let go by, and its next waits for a full bucket. */
    ranOut(buf, now) {
        this.usual = BURST;
        this.setN = 0;
        if (buf.includes(APPLY)) this.setStart = true; else this.skipFrom = now;
    }

    /** The sender's frame is whole: the next message begins another. */
    endSet() {
        this.usual = Math.min(BURST, this.setN);
        this.setN = 0;
        this.set += 1;
        this.setStart = true;
    }

    /** One message, checked. Answers whether it's the end of the sender's frame. */
    take(m, now) {
        if (m.kind === 'bone') {
            let b = this.bones.get(m.name);
            // (The same bone again with no Apply between: a sender of bones only, at its next frame.)
            if (b && b.set === this.set) {
                this.endSet();
                this.setStart = false;
                if (this.tokens < this.usual) this.skipFrom = now;
            }
            if (!b) { b = { q: m.q, at: now, first: m.q, set: 0 }; this.bones.set(m.name, b); }
            b.q = m.q; b.at = now; b.set = this.set;
            this.news = true;
            const part = BONES.get(m.name);
            if (part) {
                this.at[part] = now;
                const f = b.first, q = m.q;
                if (!this.moved[part] && Math.abs(f[0] * q[0] + f[1] * q[1] + f[2] * q[2] + f[3] * q[3]) < MOVED_COS) this.moved[part] = true;
            }
        } else if (m.kind === 'blend') {
            if (!this.firsts.has(m.name)) this.firsts.set(m.name, m.n);
            else if (Math.abs(m.n - this.firsts.get(m.name)) > MOVED_SHAPE) this.moved.face = true;
            this.pending.set(m.name, m.n);
            this.news = true;
        } else if (m.kind === 'time') {
            this.time = m.n; this.timeAt = now;
        } else if (m.kind === 'apply') {
            this.setN += 1;
            this.appliedAt = now;
            this.endSet();
            return true;
        }
        this.setN += 1;
        return false;
    }

    wait(ms) { this.timer = this.setTimer(() => { this.timer = null; this.gathered(false); }, ms); }

    /** Something has come, whole (`applied`) or waited for: a frame, unless the last was under a sixtieth of a second ago (then once it's past). */
    gathered(applied) {
        const now = this.now();
        if (this.pending.size && (applied || now - this.appliedAt > APPLY_MS)) {
            for (const [name, n] of this.pending) this.blends.set(name, n);
            this.pending.clear();
            this.at.face = now;
        }
        const left = FRAME_MS - (now - this.lastFrameAt);
        if (left > 0.5) { if (!this.timer) this.wait(Math.ceil(left)); return; }
        if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
        this.lastFrameAt = now;
        this.news = false;
        this.onFrame();
    }

    /** Whether a part came in the last `ms`, and has ever moved. */
    came(part, ms) { return this.moved[part] && this.now() - this.at[part] <= ms; }

    /** Whether an arm can be placed: both its bones came in the last `ms` (a glove alone sends a hand, with no arm to put it on). */
    limb(side, ms) {
        const now = this.now();
        return ['upperarm', 'lowerarm'].every((n) => { const b = this.bones.get((side === 'l' ? 'left' : 'right') + n); return !!b && now - b.at <= ms; });
    }

    /** The head's turn from the chest now, or null when none has come in the last second. */
    head() {
        const now = this.now();
        return this.came('head', 1000) ? headTurn((n) => { const b = this.bones.get(n); return b && now - b.at <= 1000 ? b.q : null; }) : null;
    }
}

module.exports = { VmcIn, cleanMessage, portsInUse, PACKET_BYTES, QUIET_MS, MESSAGES_MOST, GATHER_MS, HOSTS };
