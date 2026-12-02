// The mic rig: its model (core/audio/mics.ts) and the kernels every mic runs through (core/audio/chain.ts MicFront, Ceiling),
// measured on synthesised signals the way the rest of the sound design is.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as chain from '../core/audio/chain';
import * as mics from '../core/audio/mics';
import * as show from '../core/show/show';
import { applyOps } from '../core/show/ops';
import { coerce, fieldOf, defaultName } from '../core/show/cue-types';
import { rig, build } from './helpers';
import type { EngineCue } from '../core/engine/cue-engine';

const SR = 48000;
const db = (x: number) => 20 * Math.log10(x + 1e-12);
const rms = (a: Float32Array, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const peak = (a: Float32Array, from = 0, to = a.length) => { let m = 0; for (let i = from; i < to; i++) m = Math.max(m, Math.abs(a[i])); return m; };
const tone = (hz: number, dbfs: number, secs: number) => Float32Array.from({ length: Math.round(SR * secs) }, (_, i) => Math.pow(10, dbfs / 20) * Math.sqrt(2) * Math.sin(2 * Math.PI * hz * i / SR));
/** Run a kernel over a signal in worklet-sized blocks. */
function run(k: { process(i: Float32Array[], o: Float32Array[]): void }, x: Float32Array) {
  const out = new Float32Array(x.length);
  for (let at = 0; at < x.length; at += 128) { const n = Math.min(128, x.length - at); const o = new Float32Array(n); k.process([x.subarray(at, at + n)], [o]); out.set(o, at); }
  return out;
}
const front = (p: Record<string, unknown> = {}) => new chain.MicFront({ sampleRate: SR, ...p });
const last = (a: Float32Array) => a.length - Math.round(SR * 0.25);       // measure the settled end

test('the mic front leaves ordinary speech alone, and its split is flat when nothing is cut', () => {
  for (const hz of [200, 1000, 3000, 5500, 8000]) {
    const x = tone(hz, -26, 1), y = run(front({ deesser: false, expander: false, comp: false }), x);      // (the split stays in the path with the de-esser off)
    assert.ok(Math.abs(db(rms(y, last(y))) - db(rms(x, last(x)))) < 0.3, `${hz} Hz at −26 dBFS comes out at the same level: ${db(rms(y, last(y))).toFixed(2)}`);
  }
  const x = tone(1000, -26, 1), y = run(front(), x);
  assert.ok(Math.abs(db(rms(y, last(y))) + 26) < 0.5, `speech-level tone through everything at its defaults: ${db(rms(y, last(y))).toFixed(2)} dBFS`);
});

test('the low cut takes mains hum down and leaves the voice', () => {
  const k = front({ lowCut: 100, deesser: false, expander: false, comp: false });
  const hum = run(k, tone(60, -26, 1));
  assert.ok(db(rms(hum, last(hum))) < -26 - 15, `60 Hz down by more than 15 dB: ${(db(rms(hum, last(hum))) + 26).toFixed(1)}`);
  const v = run(front({ lowCut: 100, deesser: false, expander: false, comp: false }), tone(250, -26, 1));
  assert.ok(Math.abs(db(rms(v, last(v))) + 26) < 1, '250 Hz within a dB');
  const off = run(front({ lowCut: 0, deesser: false, expander: false, comp: false }), tone(60, -26, 1));
  assert.ok(Math.abs(db(rms(off, last(off))) + 26) < 0.3, 'lowCut 0: nothing cut');
});

test('the de-esser turns a hard /s/ down, at most by its limit, and not the voice under it', () => {
  const s = tone(7500, -14, 0.5), plain = run(front({ deesser: false, expander: false, comp: false }), s), cut = run(front({ expander: false, comp: false }), s);
  const by = db(rms(plain, last(plain))) - db(rms(cut, last(cut)));
  assert.ok(by > 4 && by <= 10.5, `a sibilant 18 dB over the threshold comes down ${by.toFixed(1)} dB (limit 10)`);
  const low = run(front({ expander: false, comp: false }), tone(800, -14, 0.5));
  assert.ok(Math.abs(db(rms(low, last(low))) + 14) < 0.5, 'a loud vowel is not de-essed');
});

test('the expander turns the noise between lines down, and a word back up at once', () => {
  const k = front({ deesser: false, comp: false });
  const noise = run(k, tone(1000, -70, 1));
  assert.ok(db(rms(noise, last(noise))) < -70 - 10, `−70 dBFS (15 dB under −55, 2:1) comes down at least 10 dB: ${(db(rms(noise, last(noise))) + 70).toFixed(1)}`);
  const word = run(k, tone(1000, -30, 0.2));
  assert.ok(db(rms(word, word.length - 4800)) > -31, 'a word after it is through within 0.1 s');
});

test('the compressor brings a loud line down and leaves quiet ones', () => {
  const k = () => front({ deesser: false, expander: false });
  const loud = run(k(), tone(1000, -8, 1));
  const by = -8 - db(rms(loud, last(loud)));
  assert.ok(by > 5 && by < 9, `−8 dBFS (12 over −20, 2.5:1) comes down ~7 dB: ${by.toFixed(1)}`);
  const quiet = run(k(), tone(1000, -30, 1));
  assert.ok(Math.abs(db(rms(quiet, last(quiet))) + 30) < 0.3, 'under the threshold: as it was');
});

test('the ceiling: nothing over it, and nothing done under it', () => {
  const c = new chain.Ceiling({ sampleRate: SR, db: -3 });
  const shout = Float32Array.from(tone(500, 0, 0.5), (v, i) => (i % 9000 < 50 ? v * 1.8 : v));
  const y = run(c, shout);
  assert.ok(db(peak(y)) <= -3 + 1e-6, `held at −3 dBFS: ${db(peak(y)).toFixed(3)}`);
  const ok = run(new chain.Ceiling({ sampleRate: SR, db: -3 }), tone(500, -12, 0.5));
  assert.ok(Math.abs(db(rms(ok)) + 12) < 0.05, 'under the ceiling, untouched');
});

test('ordinary speech, peaks and all, comes through the defaults untouched: the compressor reads its loudness, not its peaks', () => {
  // six harmonics of 150 Hz in phase: a buzz with a crest of 10.8 dB, as a voiced vowel has, at −25 dBFS RMS
  const n = SR, x = new Float32Array(n);
  for (let i = 0; i < n; i++) { let v = 0; for (let k = 1; k <= 6; k++) v += Math.cos(2 * Math.PI * 150 * k * i / SR); x[i] = v; }
  const g = Math.pow(10, -25 / 20) / rms(x); for (let i = 0; i < n; i++) x[i] *= g;
  assert.ok(Math.abs(db(peak(x)) - db(rms(x)) - 10.8) < 0.3, `the crest is ~10.8 dB: ${(db(peak(x)) - db(rms(x))).toFixed(1)}`);
  const y = run(front(), x);
  assert.ok(Math.abs(db(rms(y, last(y))) + 25) < 0.5, `−25 dBFS speech out at ${db(rms(y, last(y))).toFixed(2)}`);
});

test('a filter retuned while it plays keeps its state: no dropout, no click', () => {
  const x = tone(300, -20, 0.5), k = front({ deesser: false, expander: false, comp: false });
  const out = new Float32Array(x.length), at = Math.round(SR * 0.25);
  for (let i = 0; i < x.length; i += 128) {
    if (i === Math.floor(at / 128) * 128) k.set({ lowCut: 150, dsHz: 7000 });
    const o = new Float32Array(Math.min(128, x.length - i)); k.process([x.subarray(i, i + o.length)], [o]); out.set(o, i);
  }
  const before = rms(out, at - 2400, at), after = rms(out, at, at + 2400);
  assert.ok(Math.abs(db(after) - db(before)) < 1, `the level across the change: ${db(before).toFixed(2)} → ${db(after).toFixed(2)}`);
  let jump = 0; for (let i = at - 480; i < at + 480; i++) jump = Math.max(jump, Math.abs(out[i] - out[i - 1]));
  let usual = 0; for (let i = at - 4800; i < at - 480; i++) usual = Math.max(usual, Math.abs(out[i] - out[i - 1]));
  assert.ok(jump < usual * 1.5, `no step bigger than the tone's own: ${jump.toFixed(4)} against ${usual.toFixed(4)}`);
  const off = front({ lowCut: 100, deesser: false, expander: false, comp: false });
  off.set({ lowCut: 0 }); off.set({ lowCut: 120 });
  assert.equal(off.hp.length, 2, 'the low cut back on from off has its two filters again');
});

test('the ceiling turns its gain down, not only clips: what comes after a shout is held down while it lets go', () => {
  const c = new chain.Ceiling({ sampleRate: SR, db: -3 });
  const burst = tone(500, 0, 0.02), after = tone(500, -10, 0.8);
  const x = new Float32Array(burst.length + after.length); x.set(burst); x.set(after, burst.length);
  const y = run(c, x);
  const ahead = burst.length, win = Math.round(SR * 0.005);
  assert.ok(db(rms(y, ahead, ahead + win)) < -10 - 1, `−10 dBFS just after the shout is still turned down: ${db(rms(y, ahead, ahead + win)).toFixed(2)}`);
  assert.ok(Math.abs(db(rms(y, y.length - win)) + 10) < 0.1, '…and is let go of, back to as it was');
  c.set({ db: '' }); assert.equal(c.p.db, -3, 'an empty value is no value: the ceiling stays where it was');
  c.set({ db: -6 }); assert.equal(c.p.db, -6);
  const f = front({ lowCut: 100 }); f.set({ lowCut: '' }); assert.equal(f.p.lowCut, 100, 'nor does an empty low cut turn it off');
});

test('at 44.1 kHz too: hum taken down, speech left alone', () => {
  const R = 44100, t = (hz: number, d: number, s: number) => Float32Array.from({ length: Math.round(R * s) }, (_, i) => Math.pow(10, d / 20) * Math.sqrt(2) * Math.sin(2 * Math.PI * hz * i / R));
  const mk = () => new chain.MicFront({ sampleRate: R });
  const hum = run(mk(), t(60, -26, 1)), v = run(mk(), t(1000, -26, 1)), end = (a: Float32Array) => a.length - Math.round(R * 0.25);
  assert.ok(db(rms(hum, end(hum))) < -26 - 15);
  assert.ok(Math.abs(db(rms(v, end(v))) + 26) < 0.5);
});

test('the front reports what came in and what it took off', () => {
  const k = front({ deesser: false, expander: false });
  run(k, tone(1000, -8, 0.3));
  const m = k.meter();
  assert.ok(m.peak > -6 && m.peak < -4, `the input's peak: ${m.peak.toFixed(1)}`);
  assert.ok(m.reduction < -3, `the reduction: ${m.reduction.toFixed(1)}`);
  assert.equal(k.meter().peak, -120, 'read once: the peak starts again');
});

test('the rig: a new show has none and it is off; strips are made on the next channel, on the voice bus', () => {
  const d = mics.defaults();
  assert.deepEqual([d.on, d.strips.length], [false, 0]);
  const buses = [{ id: 'music', kind: 'music' }, { id: 'vocals', kind: 'voice' }];
  const a = mics.newStrip(d, buses);
  assert.deepEqual([a.id, a.channel, a.bus, a.lowCut, a.ceiling, a.cleanup.on], ['mic1', 1, 'vocals', 100, -3, true]);
  const b = mics.newStrip({ strips: [a] }, [...buses, { id: 'live', kind: 'live' }]);
  assert.deepEqual([b.id, b.channel, b.bus], ['mic2', 2, 'live']);
});

test('the rig is cleaned as it is read: numbers clamped, what cannot be understood left out and said', () => {
  const { mics: m, warnings } = mics.cleanMics({ on: true, strips: [{ id: 'mic1', name: 'Lead', channel: 3, level: 99, trim: -50, cleanup: { comp: { ratio: 50 } } }, { id: 'mic1' }, { id: 'Bad Id' }, 'nonsense'], voices: { mine: { name: 'Mine', chain: { lowpass: { hz: 2000, slope: 12 } } }, 'BAD!': {} } }, [{ id: 'vocals', kind: 'voice' }]);
  assert.equal(m.strips.length, 1);
  const s = m.strips[0];
  assert.deepEqual([s.name, s.channel, s.level, s.trim, s.cleanup.comp.ratio, s.cleanup.deesser.hz, s.bus], ['Lead', 3, 12, -24, 10, 5500, 'vocals']);
  assert.equal(warnings.length, 4, warnings.join(' | '));
  assert.deepEqual(Object.keys(m.voices), ['mine']);
  assert.deepEqual(mics.trouble({ strips: [{ id: 'a' }, { id: 'a' }] }), ['settings.mics: two strips had the id a']);
  assert.deepEqual(mics.trouble(undefined), []);
});

test('every built-in voice is a chain the sound design keeps as it is', () => {
  for (const [id, v] of Object.entries(mics.VOICES)) {
    assert.deepEqual(chain.cleanChain(v.chain), chain.cleanChain(chain.cleanChain(v.chain)), id);
    assert.ok(chain.cleanChain(v.chain), `${id} has tools`);
    if (v.eq) assert.ok(chain.cleanEq(v.eq), `${id}'s eq`);
  }
  assert.equal(mics.voiceOf('robot', { voices: {} })!.name, 'Robot');
  assert.equal(mics.voiceOf('robot', { voices: { robot: { name: 'Ours' } } })!.name, 'Ours', 'the show’s own voice comes first');
  assert.equal(mics.voiceOf('', { voices: {} }), null);
});

test('a Mics cue changes the strips it names and leaves the rest; what is not there is skipped and said', () => {
  const m = { strips: [mics.newStrip({ strips: [] }, []), { ...mics.newStrip({ strips: [] }, []), id: 'mic2', name: 'Mic 2', channel: 2 }] };
  const changes = mics.cleanChanges([{ strip: 'mic1', voice: 'robot', mute: true }, { strip: 'Mic 2', level: -6 }, { strip: 'mic9', mute: false }]);
  const r = mics.applyChanges(m.strips, changes);
  assert.deepEqual([r.strips[0].voice, r.strips[0].mute, r.strips[1].level, r.skipped], ['robot', true, -6, ['mic9']]);
  assert.equal(m.strips[0].voice, '', 'the strips given are not changed');
  assert.throws(() => mics.cleanChanges([{ strip: 'mic1' }]), /changes nothing/);
  assert.throws(() => mics.cleanChanges('x'), /a list/);
  assert.equal(mics.changeText({ strip: 'mic1', voice: 'robot', mute: true }, { ...m, voices: {} }), 'Mic 1: Robot, muted');
});

test('Check the show: a mic on a bus or a voice that is not there, two mics on one channel', () => {
  const a = { ...mics.newStrip({ strips: [] }, []), bus: 'nowhere', voice: 'nobody' }, b = { ...mics.newStrip({ strips: [a] }, []), channel: 1 };
  const p = mics.problems({ on: true, input: '', strips: [a, b], voices: {} }, [{ id: 'vocals' }]);
  assert.deepEqual(p.map((x) => x.level), ['error', 'warning', 'warning']);
  assert.deepEqual(mics.problems({ on: false, input: '', strips: [a, b], voices: {} }, []), [], 'a rig that is off says nothing');
});

test('the rig is edited with show.set: a strip by its id, the list whole; a broken rig is refused', () => {
  let doc = show.newShow('rig');
  const a = mics.newStrip(doc.settings.mics, doc.settings.audio.buses);
  doc = applyOps(doc, [{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [a] }]).doc;
  doc = applyOps(doc, [{ op: 'show.set', path: 'settings.mics.strips.mic1.voice', value: 'robot' }, { op: 'show.set', path: 'settings.mics.strips.mic1.cleanup.comp.ratio', value: 4 }]).doc;
  assert.deepEqual([doc.settings.mics.on, doc.settings.mics.strips[0].voice, doc.settings.mics.strips[0].cleanup.comp.ratio], [true, 'robot', 4]);
  assert.throws(() => applyOps(doc, [{ op: 'show.set', path: 'settings.mics.strips.mic7.level', value: 0 }]), /no mic with the id “mic7”/);
  assert.throws(() => applyOps(doc, [{ op: 'show.set', path: 'settings.mics.strips', value: { a } }]), /is a list of strips/);
  assert.throws(() => applyOps(doc, [{ op: 'show.set', path: 'settings.mics.strips', value: [a, a] }]), /two strips had the id mic1/);
  // through a save and a load, as it was
  const back = show.normalise(JSON.parse(show.stringify(doc))).doc;
  assert.deepEqual(back.settings.mics, doc.settings.mics);
});

test('a Mics cue: its changes are checked as it is written, named in the list, and handed to the host when it fires', () => {
  const f = fieldOf('mics', 'mics')!;
  assert.deepEqual(coerce(f, [{ strip: 'mic1', voice: 'robot' }]), { ok: true, value: [{ strip: 'mic1', voice: 'robot' }] });
  assert.equal(coerce(f, [{ strip: 'mic1' }]).ok, false);
  // named by what it changes, in the mics' own names (and a voice by its name; one that is gone said so)
  const named = show.newShow('names');
  named.settings.mics = { on: true, input: '', voices: {}, strips: [{ ...mics.newStrip({ strips: [] }, []), name: 'Lead' }, { ...mics.newStrip({ strips: [{ id: 'mic1', channel: 1 }] as never }, []), name: 'Chorus' }] };
  const cue = { id: 'x', type: 'mics' as const, mics: [{ strip: 'mic1', mute: true }, { strip: 'mic2', voice: 'robot' }, { strip: 'mic1', voice: 'gone' }] };
  assert.equal(defaultName(cue, show.index(named).byId), 'Lead: muted · Chorus: Robot · …');
  assert.equal(defaultName({ ...cue, mics: [{ strip: 'mic1', voice: 'gone' }] }, show.index(named).byId), 'Lead: a voice that is gone');
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'mics', number: '1', mics: [{ strip: 'mic1', voice: 'giant', mute: false }], duration: 2 } },
    { op: 'cue.add', ref: 'b', cue: { type: 'group', number: '2', children: [{ type: 'mics', ref: 'c', mics: [{ strip: 'mic1', mute: true }] }, { type: 'audio', ref: 'd', file: 'x.wav' }] } },
  ]);
  const fired: EngineCue[] = [];
  const r = rig(s.doc, { mics: (c) => fired.push(c) });
  r.engine.go();
  assert.deepEqual([fired.length, fired[0].mics, fired[0].duration], [1, [{ strip: 'mic1', voice: 'giant', mute: false }], 2]);
  // an audition is only heard: it never changes a performer's mic
  r.engine.audition(s.id('b'));
  assert.equal(fired.length, 1);
  assert.ok(r.audio.calls.some((c) => c[0] === 'play'), 'the sound in it still plays');
});

test('the rig as it is now: cues add to it, Reset keeps every mute, an edit lets go of what it changed, a removed mic takes its state', () => {
  const strips = [{ id: 'mic1', name: 'Lead' }, { id: 'mic2', name: 'Second' }];
  let live = mics.liveAfter({}, [{ strip: 'mic1', voice: 'robot', mute: true }, { strip: 'Second', level: -6 }, { strip: 'nobody', mute: true }], strips);
  live = mics.liveAfter(live, [{ strip: 'mic1', level: 3 }], strips);
  assert.deepEqual(live, { mic1: { strip: 'mic1', voice: 'robot', mute: true, level: 3 }, mic2: { strip: 'mic2', level: -6 } });
  // Reset: voices, levels and mixes go back to the show's; a mute stays (a mic muted for an offstage actor stays muted)
  assert.deepEqual(mics.liveAfterReset(live), { mic1: { strip: 'mic1', mute: true } });
  // an Edit-mode change to the show's mute lets go of the cue's, so the show's is what is heard; the rest is kept
  assert.deepEqual(mics.liveCleared(live, 'mic1', ['mute']), { ...live, mic1: { strip: 'mic1', voice: 'robot', level: 3 } });
  assert.deepEqual(mics.liveCleared({ mic2: { strip: 'mic2', level: -6 } }, 'mic2', ['level']), {}, 'nothing left: the strip is gone from it');
  // a strip removed (and one added again with its id) starts afresh
  assert.deepEqual(mics.livePruned(live, ['mic2']), { mic2: { strip: 'mic2', level: -6 } });
});

test('a take: one raw mono file per mic and the rig’s stereo out, all as long as each other, take.json beside, listed newest first', () => {
  const os = require('os') as typeof import('os'), fs = require('fs') as typeof import('fs'), path = require('path') as typeof import('path');
  const takes = require('../core/audio/takes') as typeof import('../core/audio/takes');
  const showDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-takes-'));
  const dir = takes.takeDir(showDir, new Date(2026, 11, 1, 21, 4, 10));
  assert.equal(path.relative(showDir, dir), path.join('recordings', '2026-12-01', '21-04-10'));
  assert.equal(path.basename(takes.takeDir(showDir, new Date(2026, 11, 1, 21, 4, 10))), '21-04-10-2', 'a second take that second is not written over the first');
  const w = new takes.TakeWriter(dir, [{ key: 'mic1', name: 'mic1 Lead', channels: 1 }, { key: 'mic2', name: 'mic2 A/B: "x"', channels: 1 }, { key: 'out', name: 'rig out', channels: 2 }], 48000, { strips: 2 });
  const mono = (n: number, v: number) => { const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(v, i * 2); return b; };
  w.write('mic1', mono(4800, 1000)); w.write('mic1', mono(4800, 1000));
  w.write('mic2', mono(2400, -500));
  w.write('out', Buffer.alloc(9600 * 4));
  w.write('nobody', mono(10, 1));
  w.setRate(44100);
  const info = w.close();
  assert.deepEqual(info.tracks.map((t) => [t.file, t.frames]), [['mic1 Lead.wav', 9600], ['mic2 A B x.wav', 9600], ['rig out.wav', 9600]]);
  const wav = fs.readFileSync(path.join(dir, 'mic2 A B x.wav'));
  assert.deepEqual([wav.toString('latin1', 0, 4), wav.toString('latin1', 8, 12), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt32LE(40), wav.length], ['RIFF', 'WAVE', 1, 44100, 9600 * 2, 44 + 9600 * 2]);
  assert.equal(wav.readInt16LE(44), -500, 'its samples as written');
  assert.equal(wav.readInt16LE(44 + 2400 * 2), 0, '…then silence to the end of the take');
  assert.equal(fs.readFileSync(path.join(dir, 'rig out.wav')).readUInt16LE(22), 2);
  const back = takes.readTake(dir);
  assert.deepEqual([back.rate, back.tracks.length, back.tracks[0].frames, back.rig], [44100, 3, 9600, { strips: 2 }]);
  assert.deepEqual(takes.listTakes(showDir).map((t) => t.name), ['2026-12-01 21-04-10'], 'the empty second take is not a take');
  fs.rmSync(path.join(dir, 'mic1 Lead.wav'));
  assert.throws(() => takes.readTake(dir), /mic1 Lead\.wav is not there/);
  assert.throws(() => takes.readTake(showDir), /not a take/);
  assert.deepEqual(takes.listTakes(null), []);
});

test('Run from here leaves the mic rig as the Mics cues before the cue would: each mic’s last word on each thing', () => {
  const runFrom = require('../core/engine/run-from') as typeof import('../core/engine/run-from');
  const base = show.newShow('rf');
  const a = mics.newStrip(base.settings.mics, base.settings.audio.buses), b = { ...mics.newStrip({ strips: [a] }, base.settings.audio.buses), name: 'Second' };
  const s = build([
    { op: 'show.set', path: 'settings.mics', value: { on: true, input: '', strips: [a, b], voices: {} } },
    { op: 'cue.add', ref: 'm1', cue: { type: 'mics', number: '1', mics: [{ strip: 'mic1', voice: 'robot', mute: true }, { strip: 'Second', level: -6 }] } },
    { op: 'cue.add', ref: 'm2', cue: { type: 'mics', number: '2', mics: [{ strip: 'mic1', mute: false }] } },
    { op: 'cue.add', ref: 'm3', cue: { type: 'memo', number: '3' } },
    { op: 'cue.add', ref: 'm4', cue: { type: 'mics', number: '4', mics: [{ strip: 'mic1', voice: 'giant' }] } },
  ]);
  const p = runFrom.plan(s.doc, s.id('m3'));
  assert.ok(!p.error);
  assert.deepEqual((p as import('../core/engine/run-from').RunPlan).mics, { mic1: { strip: 'mic1', voice: 'robot', mute: false }, mic2: { strip: 'mic2', level: -6 } }, 'cue 4, after it, is not counted');
  assert.match((p as import('../core/engine/run-from').RunPlan).text, /sets the mics/i);
});
