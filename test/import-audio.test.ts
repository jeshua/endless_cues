// What a QLab workspace's Audio and Fade cues bring across of rate and the integrated fade.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { importQlab, envelopeOf } from '../core/import/qlab';
import * as show from '../core/show/show';
import type { Cue } from '../core/show/types';

test('an Audio cue’s rate comes across, with a note to check its pitch', () => {
  const file = path.join(__dirname, 'fixtures/small.qlab5');
  const { doc, report } = importQlab(fs.readFileSync(file), { file });
  let walk = null as Cue | null;
  show.walk(doc, (c) => { if (c.name === 'Walk-in 1') walk = c; });
  assert.equal(walk!.rate, 1.1);
  assert.ok(report.issues.some((i) => i.cue.includes('Walk-in 1') && /plays at rate 1\.1/.test(i.why)));
  assert.equal(show.normalise(doc).warnings.length, 0, 'and the show it makes is a clean one');
});

test('an integrated fade is read as a level envelope over the stretch the cue plays, when it is written as points', () => {
  // (the shape guessed at: see envelopeOf; no real workspace has confirmed it)
  assert.deepEqual(envelopeOf({ integratedFade: { points: ['{0, 0}', '{0.25, 1}', '{1, 0.5}'] } }, 2, 10), [[2, -60], [4, 0], [10, -6]]);
  assert.deepEqual(envelopeOf({ integratedFadePoints: [{ x: 0, y: 1 }, { x: 1, y: 0 }] }, 0, 4), [[0, 0], [4, -60]]);
  assert.equal(envelopeOf({ integratedFade: { points: ['{0, 0}', 'nonsense'] } }, 0, 4), null);
  assert.equal(envelopeOf({ doFade: true }, 0, 4), null, 'nothing recognised: the report says to draw it again');
  assert.equal(envelopeOf({ integratedFade: [[0, 0], [1, 1]] }, 0, 0), null, 'a cue of unknown length cannot place it');
});

test('an integrated fade as QLab 5.6 saves it: the main level along a custom curve, flat (no change) as it comes', () => {
  // (the shape read back from a workspace QLab 5.6.3 made with the fade switched on: see envelopeOf)
  const fade = (down: [number, number][], more: object = {}) => ({ doFade: true, lockFadeToCue: true, ...more, fade: { duration: 4, fadeMode: 3,
    entries: { 0: { row: 0, column: 0, startValue: 1, endValue: 0, live: true } },
    shapes: { upShape: { type: 3, shapeEntries: [{ t: 0, v: 0 }, { t: 1, v: 1 }] }, downShape: { type: 3, shapeEntries: down.map(([t, v]) => ({ t, v })) }, domain: { mode: 1 }, mirrorShape: false } } });
  assert.deepEqual(envelopeOf(fade([[0, 1], [1, 1]]), 0, 10), [], 'as it comes: a flat line, nothing to draw');
  // a dip to half-way down the fader in the middle of the cue, and back
  const dip = envelopeOf(fade([[0, 1], [0.5, 0.5], [1, 1]]), 2, 12)!;
  assert.deepEqual([dip[0], dip[dip.length - 1]], [[2, 0], [12, 0]], 'at its level at both ends of the stretch it plays');
  const mid = dip.find((p) => p[0] === 7)!;
  assert.ok(Math.abs(mid[1] - -14.8) < 0.2, `half-way down a fader is about −15 dB (${mid[1]})`);
  assert.ok(dip.length > 3 && dip.every((p, i) => !i || p[0] > dip[i - 1][0]), 'in time order, with points between the drawn ones so the line follows a fader');
  // down to silence at the end: a fade out drawn into the cue
  const out = envelopeOf(fade([[0, 1], [0.75, 1], [1, 0]]), 0, 8)!;
  assert.deepEqual([out[0], out[out.length - 1]], [[0, 0], [8, -60]]);
  assert.ok(out.filter((p) => p[0] <= 6).every((p) => p[1] === 0), 'untouched until the fade begins');
  // not locked to the cue: over the fade's own time from the cue's start
  const free = envelopeOf(fade([[0, 1], [1, 0]], { lockFadeToCue: false }), 1, 20)!;
  assert.deepEqual([free[0][0], free[free.length - 1]], [1, [5, -60]]);
});
