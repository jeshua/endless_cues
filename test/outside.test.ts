import test from 'node:test';
import assert from 'node:assert/strict';
import * as show from '../core/show/show';
import { applyOps } from '../core/show/ops';
import { outsideChange } from '../core/show/outside';
import { build } from './helpers';
import type { Op } from '../core/show/ops';
import type { ShowDoc } from '../core/show/types';

const base = () => build([
  { op: 'cue.add', cue: { type: 'audio', number: '1', name: 'Rain', file: 'rain.wav' } },
  { op: 'cue.add', cue: { type: 'audio', number: '2', name: 'Wind', file: 'wind.wav' } },
  { op: 'cue.add', cue: { type: 'memo', number: '3', name: 'Interval' } },
]).doc;
const edit = (d: ShowDoc, ops: Op[]) => applyOps(d, ops).doc;
const cue = (d: ShowDoc, n: string) => show.findByNumber(d, n)!;

test('a rename made outside comes in; a level changed in the window, not yet saved, stays', () => {
  const seen = base();
  const current = edit(seen, [{ op: 'cue.set', id: '#2', props: { gainDb: -12 } }]);
  const disk = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }]);
  const r = outsideChange(seen, disk, current)!;
  assert.equal(r.whole, false);
  assert.equal(cue(r.doc, '1').name, 'Heavy rain');
  assert.equal(cue(r.doc, '2').gainDb, -12, 'the window’s own change is kept');
  assert.deepEqual(r.changes.map((c) => c.kind), ['changed']);
});

test('cues added outside keep their ids and place', () => {
  const seen = base();
  const disk = edit(seen, [{ op: 'cue.add', after: '#1', cue: { type: 'memo', number: '1.5', name: 'Breath' } }]);
  const r = outsideChange(seen, disk, seen)!;
  assert.deepEqual(r.doc.lists[0].cues.map((c) => c.number), ['1', '1.5', '2', '3']);
  assert.equal(cue(r.doc, '1.5').id, cue(disk, '1.5').id);
});

test('nothing changed outside (the app’s own save read back): nothing to offer', () => {
  const seen = base();
  assert.equal(outsideChange(seen, seen, edit(seen, [{ op: 'cue.set', id: '#3', props: { name: 'x' } }])), null);
});

test('the same change made in both places is not offered again', () => {
  const seen = base();
  const both = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }]);
  assert.equal(outsideChange(seen, both, both), null);
});

test('a list added outside is offered with the file whole, and says so', () => {
  const seen = base();
  const disk = edit(seen, [{ op: 'list.add', name: 'Cart' }]);
  const r = outsideChange(seen, disk, seen)!;
  assert.equal(r.whole, true);
  assert.ok(r.doc.lists.some((l) => l.name === 'Cart'));
});
