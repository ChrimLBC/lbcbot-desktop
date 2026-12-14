#!/usr/bin/env node
'use strict';

/**
 * A made-up camera for the hidden-run checks (capture-check): a moving grey pattern as a .y4m file, which Chromium plays as its fake
 * camera. No real camera and no one's footage; made fresh on a runner or this Mac.
 *
 *   node tools/fake-camera.js <out.y4m> [frames=60]
 */
const fs = require('fs');

const out = process.argv[2];
const frames = Number(process.argv[3] || 60);
if (!out) { console.error('usage: node tools/fake-camera.js <out.y4m> [frames]'); process.exit(2); }
const W = 320;
const H = 240;
const fd = fs.openSync(out, 'w');
fs.writeSync(fd, `YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`);
const y = Buffer.alloc(W * H);
const uv = Buffer.alloc((W / 2) * (H / 2), 128);
for (let f = 0; f < frames; f += 1) {
    for (let r = 0; r < H; r += 1) for (let c = 0; c < W; c += 1) y[r * W + c] = (c + r + f * 4) & 0xff;
    fs.writeSync(fd, 'FRAME\n');
    fs.writeSync(fd, y);
    fs.writeSync(fd, uv);
    fs.writeSync(fd, uv);
}
fs.closeSync(fd);
