// The mic rig's own voices: designed in the Mics drawer, kept by the voice operations (docs/specs/19-mics.md
// "Designing a voice"), and the designer's level match.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as show from '../core/show/show';
import * as mics from '../core/audio/mics';
import { applyOps } from '../core/show/ops';
import type { Op } from '../core/show/ops';
import type { ShowDoc } from '../core/show/types';

const refused = (doc: ShowDoc, ops: Op[], re: RegExp) => assert.throws(() => applyOps(doc, ops), (err: Error) => err.name === 'OpError' && re.test(err.message), String(re));
/** A show with the rig on, two mics, and a Mics cue. */
function rigged() {
  let doc = show.newShow('voices');
  const a = mics.newStrip(doc.settings.mics, doc.settings.audio.buses), b = mics.newStrip({ strips: [a] }, doc.settings.audio.buses);
  doc = applyOps(doc, [{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [a, b] }]).doc;
  return doc;
}
const LOW = { pitch: { semitones: -5, cents: 0 }, lowpass: { hz: 2500, slope: 12 } };

test('voice.add: an id from its name (never a built-in’s), what it keeps, and a voice with no name refused', () => {
  const doc = rigged();
  const r = applyOps(doc, [{ op: 'voice.add', voice: { name: 'Old Man', chain: LOW, eq: { low: 2 }, gain: 3.25 } }, { op: 'voice.add', voice: { name: 'old man' } }, { op: 'voice.add', voice: { name: 'Robot' } }]).doc;
  assert.deepEqual(Object.keys(r.settings.mics.voices), ['old-man', 'old-man-2', 'robot-2'], 'robot is a built-in id: the copy takes another');
  assert.deepEqual(r.settings.mics.voices['old-man'], { name: 'Old Man', chain: LOW, eq: { low: 2 }, gain: 3.25 });
  refused(doc, [{ op: 'voice.add', voice: { name: ' ' } }], /a voice needs a name/);
  refused(doc, [{ op: 'voice.add', id: 'radio', voice: { name: 'My radio' } }], /built-in voice's id/);
  refused(r, [{ op: 'voice.add', id: 'old-man', voice: { name: 'Again' } }], /already has a voice “old-man”/);
  refused(doc, [{ op: 'show.set', path: 'settings.mics.voices.x', value: { name: 'X' } }], /voice\.add, voice\.set/);
  // and back through a save
  const back = show.normalise(JSON.parse(show.stringify(r))).doc;
  assert.deepEqual(back.settings.mics.voices, r.settings.mics.voices);
});

test('voice.set and voice.rename change a show’s voice; a built-in one is read-only', () => {
  const doc = applyOps(rigged(), [{ op: 'voice.add', id: 'elder', voice: { name: 'Elder', chain: LOW, gain: 2 } }]).doc;
  const r = applyOps(doc, [{ op: 'voice.set', id: 'elder', props: { chain: { lowpass: { hz: 1800, slope: 24 } }, gain: null, eq: { mid: -3 } } }, { op: 'voice.rename', id: 'elder', name: 'The Elder' }]).doc;
  assert.deepEqual(r.settings.mics.voices.elder, { name: 'The Elder', chain: { lowpass: { hz: 1800, slope: 24 } }, eq: { mid: -3 } });
  refused(doc, [{ op: 'voice.set', id: 'radio', props: { gain: 2 } }], /built-in voice: it is read-only/);
  refused(doc, [{ op: 'voice.set', id: 'nobody', props: { gain: 2 } }], /no voice “nobody”/);
  refused(doc, [{ op: 'voice.set', id: 'elder', props: { colour: 'red' } }], /has no “colour”/);
  refused(doc, [{ op: 'voice.rename', id: 'elder', name: '' }], /"name" is required/);
});

test('voice.remove: refused while a mic or a Mics cue uses it, saying which; with force they let go of it', () => {
  let doc = applyOps(rigged(), [{ op: 'voice.add', id: 'elder', voice: { name: 'Elder', chain: LOW } }]).doc;
  doc = applyOps(doc, [
    { op: 'show.set', path: 'settings.mics.strips.mic1.voice', value: 'elder' },
    { op: 'cue.add', cue: { type: 'mics', number: '7', mics: [{ strip: 'mic2', voice: 'elder' }, { strip: 'mic1', voice: 'elder', mute: true }] } },
  ]).doc;
  assert.deepEqual(mics.voiceUses('elder', doc.settings.mics, doc.lists[0].cues), { strips: ['mic1'], cues: [doc.lists[0].cues[0].id] });
  refused(doc, [{ op: 'voice.remove', id: 'elder' }], /in use \(Mic 1, cue 7\)/);
  refused(doc, [{ op: 'voice.remove', id: 'giant' }], /built-in voice: it cannot be removed/);
  const r = applyOps(doc, [{ op: 'voice.remove', id: 'elder', force: true }]).doc;
  assert.equal(r.settings.mics.voices.elder, undefined);
  assert.equal(r.settings.mics.strips[0].voice, '');
  assert.deepEqual(r.lists[0].cues[0].mics, [{ strip: 'mic1', mute: true }], 'a change that was only the voice is gone; the mute kept');
  // a voice no one uses goes quietly
  const free = applyOps(rigged(), [{ op: 'voice.add', id: 'spare', voice: { name: 'Spare' } }, { op: 'voice.remove', id: 'spare' }]).doc;
  assert.deepEqual(free.settings.mics.voices, {});
});

test('who uses a voice, and a mic, said by name and looked for inside groups (the drawer asks with these words)', () => {
  let doc = applyOps(rigged(), [{ op: 'voice.add', id: 'elder', voice: { name: 'Elder' } }, { op: 'show.set', path: 'settings.mics.strips.mic2.voice', value: 'elder' }]).doc;
  doc = applyOps(doc, [{ op: 'cue.add', ref: 'g', cue: { type: 'group', number: '5', children: [{ type: 'mics', number: '5.1', mics: [{ strip: 'mic1', voice: 'elder' }] }] } }]).doc;
  assert.deepEqual(mics.voiceUsers('elder', doc.settings.mics, doc.lists as never), ['Mic 2', 'cue 5.1']);
  assert.deepEqual(mics.stripUsers('mic1', doc.lists as never), ['cue 5.1']);
  assert.deepEqual(mics.stripUsers('mic2', doc.lists as never), []);
  assert.equal(mics.voiceIdFor('leave', {}), 'leave-2', '"leave" is the Mics cue’s own word');
});

test('Check the show: a Mics cue that names a voice that is not there', () => {
  const doc = applyOps(rigged(), [{ op: 'cue.add', cue: { type: 'mics', number: '3', mics: [{ strip: 'mic1', voice: 'gone' }, { strip: 'mic2', voice: 'robot' }] } }]).doc;
  const p = show.problems(doc).filter((x) => x.id === doc.lists[0].cues[0].id);
  assert.equal(p.length, 1);
  assert.match(p[0].why, /the voice “gone”, which is not there/);
});

test('level match: the gain that makes a voice as loud as the dry mic, by mean power, the gaps between words left out', () => {
  // a voice 6 dB quieter than the mic, read over the same stretch (with silences between)
  const dry = [-20, -22, -90, -18, -21, -120], wet = dry.map((d) => d - 6);
  assert.deepEqual(mics.matchGain(dry, wet), { gain: 6, diff: -6 });
  // at its gain now (+2), it is 4 dB short
  assert.deepEqual(mics.matchGain(dry, wet, 2), { gain: 6, diff: -4 });
  // mean power, not mean dB: two readings 10 dB apart average to 2.6 dB under the louder
  assert.equal(Math.round(mics.energyDb([-10, -20])! * 10) / 10, -12.6);
  // clamped to what a voice's gain may be, and nothing to go on is said so
  assert.deepEqual(mics.matchGain([-10], [-60]), { gain: 24, diff: -50 });
  assert.equal(mics.matchGain([-90, -100], [-20]), null);
  // a voice keeps its gain through the show file, within its limits
  assert.deepEqual(mics.cleanVoice({ name: 'X', gain: 40 }), { name: 'X', chain: null, eq: null, gain: 24 });
  assert.deepEqual(mics.cleanVoice({ name: 'X', gain: 0 }), { name: 'X', chain: null, eq: null });
});

test('a new voice’s id: from its name, lower-case, never taken', () => {
  assert.equal(mics.voiceIdFor('Dr. Ozymandias!', {}), 'dr-ozymandias');
  assert.equal(mics.voiceIdFor('Giant', {}), 'giant-2');
  assert.equal(mics.voiceIdFor('99 red', {}), 'red');
  assert.equal(mics.voiceIdFor('', {}), 'voice');
  assert.equal(mics.voiceIdFor('Elder', { elder: { name: 'Elder' }, 'elder-2': { name: 'Elder 2' } }), 'elder-3');
});
