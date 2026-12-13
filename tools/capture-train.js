#!/usr/bin/env node
'use strict';
/**
 * CAP-9a1: builds a training set (tools/captureTrain.js) from a spec.
 *
 *   node tools/capture-train.js build <spec.json>
 *
 * spec.json: { name, out (the training folder; never inside a git checkout), noise (CAP-5's fitted model: a truth's noise.json or the bare model), seed, copies,
 * chunkS, heldYaw: [lo, hi] (|yaw| degrees held out), wzNoise: [bias, jitter] (world-z hint noise, shoulder widths, paper reads),
 * sources: [{ dir, role: train|held|score, kind?: 'session', run?, truth?, calib?, cams? }] }.
 * A training role on any source but a rendered one is refused here, and again by the trainer, unless the clear file
 * (~/code/lbcbot-workspace/handoffs/vtuber/train-clear.json, the coordinator's) allows it; so is a noise model not fitted on a
 * rendered scene (its folder's truth.json says which). Prints the set's folder, counts and leak check.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('./captureTrain');

const CLEAR_FILE = path.join(os.homedir(), 'code', 'lbcbot-workspace', 'handoffs', 'vtuber', 'train-clear.json');
const [cmd, file] = process.argv.slice(2);
if (cmd !== 'build' || !file) { console.error('node tools/capture-train.js build <spec.json>'); process.exit(2); }
const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
// (A truth's noise.json, CAP-5's { kind, model }, or the bare model the scene maker takes.)
const read = JSON.parse(fs.readFileSync(spec.noise, 'utf8')), model = read.kind === 'lbcbot-capture-noise' ? read.model : read;
if (!model || !model.groups || !model.swaps) throw new Error(`not a noise model: ${spec.noise}`);
const { dir, set } = C.buildSet({ ...spec, noise: model, noiseOrigin: C.noiseOrigin(spec.noise), clear: C.clearOf(CLEAR_FILE) });
console.log(JSON.stringify({ dir, id: set.id, counts: set.counts, sources: set.sources.map((s) => [s.id, s.kind, s.role]), streams: set.streams.length, leak: set.leak, cost: set.cost }, null, 1));
