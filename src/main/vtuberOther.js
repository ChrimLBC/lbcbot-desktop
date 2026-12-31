'use strict';

const os = require('os');
const { VmcIn } = require('./vmcIn');
const { partsOf } = require('./vmcFrame');
const { mix, makeParts, makeShown, see, CHOICES, HEAD_KEYS, FACE_KEYS } = require('./vmcMix');

/**
 * "Other tracker" on the VTuber page (VT-36): another app's face, head and arms, over VMC (vmcIn.js), in place of the webcam's where the person chose
 * so (vmcMix.js). It's vtuber.js's: this holds its settings, its door, what's arriving, and the frame the two make.
 *
 * <p>The door is open only while the switch is on and the page is there to show it. With the switch off there's no socket and no timer, and vtuber.js
 * sends the webcam's frame untouched. Our filters stay off what comes in: those apps smooth their own.
 */

/** Where VMC is usually sent. */
const PORT = 39539;
/** The mix most people want, and what the switch starts with: the phone's face and head with the webcam's arms. */
const DEFAULTS = Object.freeze({ on: false, port: PORT, net: 'pc', face: 'other', head: 'other', hands: 'webcam', swap: false, zero: null });
/** The webcam's frame leads while one came this lately (ms): the other tracker's newest go with it. Otherwise the other tracker's own lead. */
const LEAD_MS = 50;
/** How often the page's light is looked at while the door is open, and how lately a part came to be arriving (ms). */
const LOOK_MS = 250, ARRIVING_MS = 1000;
/** The sender's own time goes with a frame while it was said this lately (ms). */
const TIME_MS = 100;

/** This tracker's saved settings, read back (or written) checked: what isn't right is the default. */
function cleanOther(raw) {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const z = Array.isArray(r.zero) && r.zero.length === 4 && r.zero.every((n) => typeof n === 'number' && Number.isFinite(n)) ? r.zero : null;
    const len = z ? Math.hypot(...z) : 0;
    const out = {
        on: r.on === true,
        port: Number.isInteger(r.port) && r.port >= 1024 && r.port <= 65535 ? r.port : DEFAULTS.port,
        net: r.net === 'network' ? 'network' : 'pc',
        swap: r.swap === true,
        zero: Math.abs(len - 1) < 0.01 ? z.map((n) => n / len) : null,
    };
    for (const c of CHOICES) out[c] = r[c] === 'webcam' || r[c] === 'other' ? r[c] : DEFAULTS[c];
    return out;
}

/** Whether the webcam has anything to do, from the page's settings: not with another tracker on for all of it, or for all but arms that are off. */
const needsWebcam = ({ other, arms }) => !other || !other.on || other.face === 'webcam' || other.head === 'webcam' || (other.hands === 'webcam' && arms);

/** Whether another tracker moves any of the avatar: it goes on when the webcam can't. */
const usesOther = ({ other }) => !!other && other.on && CHOICES.some((c) => other[c] === 'other');

/** This PC's addresses on its own networks, the likeliest a phone can reach first: a home network's, then the rest; at most three. */
function addressesOf(interfaces) {
    const rank = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : /^172\.(?:1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3);
    // (Not real networks a phone is on: a virtual machine's or a VPN's.)
    const made = /virtual|vethernet|vmware|vbox|wsl|hyper-v|docker|tailscale|zerotier|loopback/i;
    const all = Object.entries(interfaces).flatMap(([name, list]) => (list || []).filter((i) => i && !i.internal && (i.family === 'IPv4' || i.family === 4) && !i.address.startsWith('169.254.'))
        .map((i) => ({ address: i.address, r: rank(i.address) + (made.test(name) ? 10 : 0) })));
    const real = all.filter((a) => a.r < 10);
    return [...new Set((real.length ? real : all).sort((a, b) => a.r - b.r).map((a) => a.address))].slice(0, 3);
}

class OtherTracker {
    /** `shared()`: src/shared once it's loaded; `onFrame()`: it has a frame of its own to send (alone()); `onStatus()`: what the page shows changed. */
    constructor({ shared, onFrame = () => {}, onStatus = () => {}, onLog = () => {}, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout,
        interfaces = () => os.networkInterfaces(), ...door }) {
        Object.assign(this, { shared, onFrame, onStatus, onLog, now, setTimer, clearTimer, interfaces });
        this.settings = cleanOther(null);
        this.page = false;
        this.left = 0; // how many times the page has gone
        this.wanted = ''; // the door as it was last asked for
        this.timer = null;
        this.shown = '';
        this.webcam = makeParts();
        this.other = makeParts();
        this.faded = makeShown();
        this.webcamAt = -Infinity;
        /** Which arrival of each part was last taken from the door. */
        this.tookAt = {};
        this.scratch = {};
        this.homes = { at: -Infinity, list: [] };
        this.door = new VmcIn({ now, setTimer, clearTimer, ...door, onFrame: () => this.came(), onState: () => this.look() });
    }

    get on() { return this.settings.on; }

    /** The settings as they are now (cleanOther's). Opens, shuts or moves the door to match. */
    set(settings) {
        this.settings = settings;
        this.fit();
        this.look();
    }

    /** The page is there (or gone): the door is never open without it. */
    here(on) { this.page = on; if (!on) this.left += 1; this.fit(); }

    /** The door asked for again: another app may have let the port go. */
    again() { this.wanted = ''; this.fit(); }

    fit() {
        const { on, port, net } = this.settings, want = on && this.page ? `${net} ${port}` : '';
        if (want === this.wanted) return;
        this.wanted = want;
        this.webcam = makeParts();
        this.other = makeParts();
        this.faded = makeShown();
        this.webcamAt = -Infinity;
        if (!want) { this.stopLooking(); this.door.close().then(() => this.look()); return; }
        this.door.open({ port, net }).then((state) => {
            if (state === 'open') this.onLog(`VTuber: listening for another tracker on port ${port} (${net === 'network' ? 'your network' : 'this computer only'}).`);
            else if (state === 'taken') this.onLog(`VTuber: port ${port} is taken; another tracker can't come in.`);
        }).catch(() => {});
        this.keepLooking();
    }

    /* ---- The frames ---- */

    /** Something new came in: its parts kept, and a frame made of it unless the webcam's lead. */
    came() {
        const shared = this.shared(), now = this.now();
        if (!shared) return;
        const { door } = this, parts = partsOf({ bones: door.bones, blends: door.blends, now, zero: this.settings.zero, swap: this.settings.swap }, shared);
        // (By the sender's own sides: its left arm is the person's right with the sides changed over.)
        const { swap } = this.settings, from = { face: 'face', head: 'head', l: swap ? 'r' : 'l', r: swap ? 'l' : 'r' };
        for (const k of ['face', 'head', 'l', 'r']) {
            if (!parts[k] || !door.moved[from[k]] || door.at[from[k]] === this.tookAt[k]) continue;
            this.tookAt[k] = door.at[from[k]];
            see(this.other[k], parts[k], now);
        }
        if (now - this.webcamAt > LEAD_MS) this.onFrame();
    }

    /** The frame now with no webcam's to go with, or null: nothing is coming. Its time (`ct`, VT-37) is the other tracker's own, if it says one. */
    alone() {
        const f = this.mixed(), now = this.now(), { time, timeAt } = this.door;
        // (Not while webcam frames go out between: theirs is another clock, and two in turn would say nothing.)
        if (f && time !== null && now - timeAt <= TIME_MS && now - this.webcamAt > ARRIVING_MS) f.ct = time * 1000;
        return f;
    }

    /** The two sources' parts as they are now, in one frame with no time in it; or null. */
    mixed() { return mix(this.webcam, this.other, this.settings, this.now(), this.faded); }

    /** A webcam frame with the other tracker's parts in it: what goes to OBS. One with nothing in it (null, or not a frame) is as it was. */
    withWebcam(raw) {
        const shared = this.shared();
        const f = raw == null || !shared ? null : shared.track.readTrack(raw, this.scratch);
        if (!f) return raw;
        const now = this.now(), pick = (keys) => Object.fromEntries(keys.map((k) => [k, f[k]]));
        if (!f.fl) { see(this.webcam.face, pick(FACE_KEYS), now); see(this.webcam.head, pick(HEAD_KEYS), now); }
        for (const s of ['l', 'r']) if (f[`a${s}`] > 0 || f[`n${s}`] > 0) see(this.webcam[s], pick(shared.track.armKeysOf(s)), now);
        this.webcamAt = now;
        const out = this.mixed();
        if (out) out.ct = f.ct;
        return out;
    }

    /** "Look straight ahead now": the head's turn as it is, to be taken as none; null when no head is coming. */
    ahead() { return this.door.head(); }

    /* ---- What the page shows ---- */

    get status() {
        const { on, port, net, face, head, hands, swap, zero } = this.settings, { door } = this, open = door.state === 'open';
        const lately = (part) => open && door.came(part, ARRIVING_MS), arm = (side) => lately(side) && door.limb(side, ARRIVING_MS);
        return {
            on, port, net, face, head, hands, swap, ahead: !!zero,
            /** 'closed' | 'opening' | 'open' | 'taken' | 'stopped' */
            door: door.state,
            free: door.free,
            /** Somebody is sending; and somebody else is too, turned away. */
            heard: open && this.now() - door.helloAt <= ARRIVING_MS,
            others: open && this.now() - door.othersAt <= ARRIVING_MS,
            arriving: { face: lately('face'), head: lately('head'), hands: arm('l') || arm('r') },
            addresses: on && net === 'network' ? this.addresses() : [],
        };
    }

    /** This PC's addresses, read again every ten seconds at most. */
    addresses() {
        const now = this.now();
        if (now - this.homes.at > 10_000) this.homes = { at: now, list: addressesOf(this.interfaces()) };
        return this.homes.list;
    }

    /** Tell the page when something it shows has changed. */
    look() {
        const now = JSON.stringify(this.status);
        if (now === this.shown) return;
        this.shown = now;
        this.onStatus();
    }

    keepLooking() {
        if (this.timer) return;
        const next = () => { this.timer = this.setTimer(() => { next(); this.look(); }, LOOK_MS); };
        next();
    }

    stopLooking() { if (this.timer) this.clearTimer(this.timer); this.timer = null; }
}

module.exports = { OtherTracker, cleanOther, needsWebcam, usesOther, addressesOf, DEFAULTS, PORT };
