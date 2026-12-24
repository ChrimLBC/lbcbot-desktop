'use strict';

/**
 * Another tracker's body and face (VT-36), as VMC sends them, made into the parts of the frame an overlay's avatar follows
 * (src/shared/avatar/trackFrame.js). Pure: what has arrived in, `{ face, head, l, r }` out, each null when it didn't come.
 *
 * <p>The spaces. A sender is a Unity app: left-handed, x to the avatar's own right, y up, z the way it faces, each turn (x, y, z, w) local to
 * its parent, and the T-pose, palms down, is no turn at all. The frame's is x to the person's own left, y up, z the way they face. So each is
 * the other mirrored in x: a direction (x, y, z) is (-x, y, z) and a turn (x, y, z, w) is (x, -y, -z, w). The known poses in
 * test/vmc.test.js hold this to it. The protocol's page says none of it: a sender whose rest isn't the T-pose reads wrong by as much.
 *
 * <p>Directions only, never places: an avatar's proportions are its own. The head and the arms are taken from the chest (the neck and the
 * shoulders hang from it), as the overlay's avatar faces the viewer and doesn't turn its body: hips, spine and legs aren't read.
 *
 * <p>Left is the sender's own left, which is the person's unless the sender mirrors them: `swap` turns all of it over.
 */

const DEG = 180 / Math.PI;
/** A part's turn older than this (ms) didn't come. */
const FRESH_MS = 300;
/** An eye turned this far (degrees) looks all the way over. */
const EYE_FULL_DEG = 15;
/** How open an iPhone's `jawOpen` reads a mouth at its widest (the webcam's reader calls it open far sooner). */
const JAW_WIDEST = 0.7;

const FINGERS = ['thumb', 'index', 'middle', 'ring', 'little'], JOINTS = ['proximal', 'intermediate', 'distal'];
const sideBones = (side) => ['shoulder', 'upperarm', 'lowerarm', 'hand', ...FINGERS.flatMap((f) => JOINTS.map((j) => f + j))].map((b) => side + b);
/** The bones that are read, by Unity's HumanBodyBones names in small letters, and which part each belongs to ('' the hand's fingers and the eyes: they come with one). */
const BONES = new Map([['neck', 'head'], ['head', 'head'], ['lefteye', ''], ['righteye', ''],
    ...sideBones('left').map((b, i) => [b, i < 4 ? 'l' : '']), ...sideBones('right').map((b, i) => [b, i < 4 ? 'r' : ''])]);

/** VRM's own face names, both generations', in small letters: what each is here. */
const VRM = [['joy', 'happy'], ['happy', 'happy'], ['angry', 'angry'], ['sorrow', 'sad'], ['sad', 'sad'], ['fun', 'relaxed'], ['relaxed', 'relaxed'],
    ['surprised', 'surprised'], ['a', 'aa'], ['aa', 'aa'], ['i', 'ih'], ['ih', 'ih'], ['u', 'ou'], ['ou', 'ou'], ['e', 'ee'], ['ee', 'ee'], ['o', 'oh'], ['oh', 'oh'],
    ['blink', 'blink'], ['blink_l', 'blinkL'], ['blinkleft', 'blinkL'], ['blink_r', 'blinkR'], ['blinkright', 'blinkR'],
    ['lookup', 'lookUp'], ['lookdown', 'lookDown'], ['lookleft', 'lookLeft'], ['lookright', 'lookRight']];
/** The iPhone's shapes that are read (ARKit's names, as the webcam's reader has them). */
const ARKIT = ['browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight', 'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookDownLeft',
    'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight', 'jawOpen', 'mouthClose',
    'mouthFunnel', 'mouthPucker', 'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight'];
/** The face names that are read, in small letters, and what each is called here. (An iPhone's `...Left` is sent as `..._L` by some.) */
const BLENDS = new Map([...VRM, ...ARKIT.flatMap((n) => {
    const low = n.toLowerCase(), short = low.replace(/left$/, '_l').replace(/right$/, '_r');
    return short === low ? [[low, n]] : [[low, n], [short, n]];
})]);

/* ---- Turns (x, y, z, w) ------------------------------------------------------------------------------------------------------------- */

const NONE = Object.freeze([0, 0, 0, 1]);
/** `a` then, inside it, `b`: a parent's turn and its child's. */
const times = (a, b) => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const back = (q) => [-q[0], -q[1], -q[2], q[3]];
/** Where `q` turns the direction (x, y, 0). */
const turned = (q, x, y) => {
    const [a, b, c, w] = q, tx = -2 * c * y, ty = 2 * c * x, tz = 2 * (a * y - b * x);
    return [x + w * tx + b * tz - c * ty, y + w * ty + c * tx - a * tz, w * tz + a * ty - b * tx];
};
/** A head's turn in the frame's terms, degrees: faceFrame's turnOf on the turn mirrored in x. */
const headOf = ([x, my, mz, w]) => {
    const y = -my, z = -mz;
    return {
        hy: Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y)) * DEG,
        hp: Math.asin(Math.max(-1, Math.min(1, 2 * (y * z - w * x)))) * DEG,
        hr: -Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z)) * DEG,
    };
};

/* ---- The parts ---------------------------------------------------------------------------------------------------------------------- */

const clamp01 = (n) => (n < 0 ? 0 : n > 1 ? 1 : n);

/** The neck's and the head's turn together, from the chest, or null when neither came. */
function headTurn(turn) {
    const neck = turn('neck'), head = turn('head');
    return neck || head ? times(neck || NONE, head || NONE) : null;
}

/** One side's arm and hand in the frame's keys (`s`: the person's side they're for), or null: its upper arm and forearm didn't both come. */
function armOf(turn, side, s, flip, curlDeg) {
    const upper = turn(`${side}upperarm`), lower = turn(`${side}lowerarm`);
    if (!upper || !lower) return null;
    // (In the T-pose the left arm points to the avatar's left, Unity's -x; the palms face down.)
    const out = side === 'left' ? -1 : 1;
    const u = times(turn(`${side}shoulder`) || NONE, upper), f = times(u, lower), o = { [`a${s}`]: 1 };
    const put = (k, v) => { o[`${k}${s}x`] = flip * -v[0]; o[`${k}${s}y`] = v[1]; o[`${k}${s}z`] = v[2]; };
    put('u', turned(u, out, 0));
    put('f', turned(f, out, 0));
    const hand = turn(`${side}hand`), bends = FINGERS.map((name, i) => {
        // (A finger bends toward the palm; the thumb's own way of folding is every app's own, so all its last two joints' turning counts.)
        let deg = 0, any = false;
        for (const j of i ? JOINTS : JOINTS.slice(1)) {
            const q = turn(side + name + j);
            if (!q) continue;
            any = true;
            if (i) { const v = turned(q, out, 0); deg += Math.atan2(-v[1], v[0] * out) * DEG; } else deg += 2 * Math.acos(Math.min(1, Math.abs(q[3]))) * DEG;
        }
        return any ? clamp01((deg - curlDeg[i][0]) / (curlDeg[i][1] - curlDeg[i][0])) : null;
    });
    if (hand || bends.some((b) => b !== null)) {
        const h = times(f, hand || NONE);
        o[`n${s}`] = 1;
        put('h', turned(h, out, 0));
        put('p', turned(h, 0, -1));
        bends.forEach((b, i) => { o[`c${s}${i}`] = b || 0; });
    }
    return o;
}

const UPRIGHT = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/**
 * The face from its shapes' values (`value(name)`, 0 for one that didn't come). A sender may send VRM's names, an iPhone's or both: each of the
 * frame's numbers is the larger of what the two say. An iPhone's mouth goes through the webcam's own reading of one (faceFrame's faceOf); its
 * blinks are taken as they are.
 */
function faceFrom(value, turn, { faceOf, VOWEL_OPEN }) {
    const shapes = {};
    for (const n of ARKIT) shapes[n] = value(n);
    const f = faceOf(shapes, UPRIGHT, null, {}, { widest: JAW_WIDEST, lip: null });
    const both = value('blink'), o = {
        bl: Math.max(both, value('blinkL'), shapes.eyeBlinkLeft), br: Math.max(both, value('blinkR'), shapes.eyeBlinkRight), bu: f.bu, bd: f.bd,
        ha: value('happy'), an: value('angry'), sa: value('sad'), re: value('relaxed'), su: value('surprised'),
    };
    let open = 0;
    for (const k of ['aa', 'ih', 'ou', 'ee', 'oh']) { const v = value(k); open += v * VOWEL_OPEN[k]; o[k] = Math.max(v, f[k]); }
    o.mo = clamp01(Math.max(open, f.mo));
    // The eyes: an iPhone's shapes, else VRM's, else the eyes' own turns.
    o.ex = f.ex || value('lookLeft') - value('lookRight'); o.ey = f.ey || value('lookUp') - value('lookDown');
    if (!o.ex && !o.ey) {
        const eyes = [turn('lefteye'), turn('righteye')].filter(Boolean).map(headOf);
        for (const e of eyes) { o.ex += e.hy / EYE_FULL_DEG / eyes.length; o.ey += e.hp / EYE_FULL_DEG / eyes.length; }
    }
    return o;
}

/** A face's numbers with its left and right changed over. */
const swapFace = (f) => ({ ...f, bl: f.br, br: f.bl, ex: -f.ex });

/**
 * What has come, as the frame's parts. `bones`: a Map of BONES' names to `{ q, at }`; `blends`: a Map of BLENDS' values to numbers 0..1; `now`: a bone
 * older than FRESH_MS isn't there; `zero`: the head's turn that's straight ahead (or null); `swap`: left and right changed over; `shared`: src/shared's
 * `frame` and `arms`.
 */
function partsOf({ bones, blends, now, zero = null, swap = false }, { frame, arms }) {
    const turn = (name) => { const b = bones.get(name); return b && now - b.at <= FRESH_MS ? b.q : null; };
    const flip = swap ? -1 : 1, q = headTurn(turn);
    let head = q && headOf(zero ? times(back(zero), q) : q);
    if (head && swap) head = { hy: -head.hy, hp: head.hp, hr: -head.hr };
    let face = blends.size ? faceFrom((n) => blends.get(n) || 0, turn, frame) : null;
    if (face && swap) face = swapFace(face);
    return {
        face, head,
        l: armOf(turn, swap ? 'right' : 'left', 'l', flip, arms.CURL_DEG),
        r: armOf(turn, swap ? 'left' : 'right', 'r', flip, arms.CURL_DEG),
    };
}

module.exports = { partsOf, headTurn, BONES, BLENDS, FRESH_MS };
