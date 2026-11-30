/** Long random runs against the core: edits, undo and redo mixed with the operator's controls on a fake clock, and
 *  show files damaged on disk. Every run is seeded: a failure names its seed and step, and `RANDOM_SEED=<n>` runs
 *  that seed alone (`RANDOM_TRACE=1`: with the steps before it and the engine's log). For a longer hunt:
 *  `RANDOM_COUNT=<seeds>`, `RANDOM_STEPS=<steps>`, and `RANDOM_ALL=1` to go on past a failure and list them all. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rig } from './helpers';
import * as show from '../core/show/show';
import { ShowDocument } from '../core/show/document';
import { OpError } from '../core/show/ops';
import * as versions from '../core/show/versions';
import type { Op, CueSpec, Place } from '../core/show/ops';
import type { Clock, Timer, CueEngine } from '../core/engine/cue-engine';
import type { ShowDoc, Cue } from '../core/show/types';

// ── a seeded random source (mulberry32) ─────────────────────────────────────

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}
type Rand = ReturnType<typeof random>;

const SEEDS = process.env.RANDOM_SEED ? [Number(process.env.RANDOM_SEED)] : null;
const STEPS = Number(process.env.RANDOM_STEPS) || 0;
const COUNT = Number(process.env.RANDOM_COUNT) || 0;

// ── a fake clock whose waiting timers can be counted ────────────────────────

function fakeClock() {
  let t = 0, timers: { id: number; at: number; fn: () => void }[] = [], nextId = 1;
  const clock: Clock = {
    now: () => t,
    setTimeout: (fn, ms) => { const id = nextId++; timers.push({ id, at: t + Math.max(0, Number(ms) || 0) / 1000, fn }); return id; },
    clearTimeout: (id: Timer) => { timers = timers.filter((x) => x.id !== id); },
  };
  const advance = (secs: number) => {
    const end = t + secs;
    for (let fired = 0; ; fired++) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = timers[0];
      if (!next || next.at > end + 1e-9) break;
      if (fired > 200000) throw new Error(`a timer that sets itself again for ever, at ${t} s: ${next.fn.toString().slice(0, 300)}`);
      timers.shift(); t = Math.max(t, next.at); next.fn();
    }
    t = end;
  };
  return { clock, advance, pending: () => timers.length, now: () => t };
}

// ── one run: a show being edited while it plays ─────────────────────────────

const FILES = ['a.wav', 'b.wav', 'c.wav', 'unmeasured.wav'];
const MODES = ['timeline', 'playlist', 'enter', 'first', 'random'];
const CONTINUES = ['none', 'auto-continue', 'auto-follow'];
const TARGETED = ['fade', 'stop', 'start', 'pause', 'load', 'reset', 'goto', 'arm', 'disarm', 'devamp', 'target'];

interface Run {
  r: Rand;
  doc: ShowDocument;
  engine: CueEngine;
  audio: ReturnType<typeof rig>['audio'];
  time: ReturnType<typeof fakeClock>;
  /** the show's hash after each edit, in the order undo goes back through them; `at` is where the show is now */
  hashes: string[];
  at: number;
  /** cues deleted while their sound was playing: they play on until a stop (load's own rule), and no longer */
  orphans: Set<string>;
  numbers: number;
}

function cuesOf(doc: ShowDoc) {
  const out: { cue: Cue; parent: Cue | null; list: string }[] = [];
  show.walk(doc, (cue, parent, list) => out.push({ cue, parent, list: list.id }));
  return out;
}

/** A random cue (not a section), or a made-up id now and then. */
function someCue(run: Run, types: string[] | null = null) {
  const all = cuesOf(run.doc.doc).filter((x) => x.cue.type !== 'section' && (!types || types.includes(x.cue.type)));
  return all.length && !run.r.chance(0.03) ? run.r.pick(all).cue.id : 'c_nothere';
}

function place(run: Run): Place {
  const { r } = run;
  const all = cuesOf(run.doc.doc);
  const groups = all.filter((x) => x.cue.type === 'group');
  const k = r.int(5);
  if (k === 0 && all.length) return { after: r.pick(all).cue.id };
  if (k === 1 && all.length) return { before: r.pick(all).cue.id };
  if (k === 2 && groups.length) return { parent: r.pick(groups).cue.id };
  if (k === 3 && run.doc.doc.lists.length > 1) return { list: r.pick(run.doc.doc.lists).id };
  return {};
}

function leaf(run: Run, ref: string, siblings: string[]): CueSpec {
  const { r } = run;
  const n = r.chance(0.7) ? { number: String(++run.numbers) } : {};
  switch (r.int(9)) {
    case 0: case 1: case 2: case 7: case 8: return { type: 'audio', ref, ...n, file: r.pick(FILES), ...(r.chance(0.4) ? { loop: true } : {}), ...(r.chance(0.2) ? { cutAt: 1 + r.int(20) } : {}),
      ...(r.chance(0.2) ? { fadeIn: r.int(3) } : {}), ...(r.chance(0.2) ? { plays: 1 + r.int(3) } : {}), ...(r.chance(0.2) ? { gainDb: -r.int(20) } : {}),
      ...(r.chance(0.15) ? { loops: [{ start: 1, end: 1.5 + r.int(4), ...(r.chance(0.5) ? { hold: true } : { count: 2 + r.int(2) }) }] } : {}),
      ...(r.chance(0.15) ? { fadeOut: 1 + r.int(3) } : {}), ...(r.chance(0.1) ? { rate: r.pick([0.5, 2]) } : {}), ...(r.chance(0.1) ? { duckOthers: -12 } : {}),
      ...(r.chance(0.15) ? { secondTrigger: r.pick(['restart', 'nothing', 'panic', 'stop', 'devamp']) } : {}) };
    case 3: return { type: 'wait', ref, ...n, duration: r.pick([0, 0.5, 2, 7]) };
    case 4: return { type: 'memo', ref, ...n };
    case 5: return siblings.length ? { type: 'fade', ref, ...n, target: `@${r.pick(siblings)}`, db: r.pick([-60, -10, 0]), duration: r.pick([0, 1, 4]) } : { type: 'memo', ref, ...n };
    default: return { type: 'network', ref, ...n, message: '/go 1' };
  }
}

/** One random edit. */
function anEdit(run: Run): Op[] {
  const { r } = run;
  const n = () => (r.chance(0.8) ? { number: String(++run.numbers) } : {});
  switch (r.int(14)) {
    case 0: case 1: case 2: {
      const refs: string[] = [];
      return [{ op: 'cue.add', ...place(run), cue: leaf(run, 'x', refs) }];
    }
    case 3: {
      // a group of each mode, with a few children that may name each other
      const kids: CueSpec[] = [], refs: string[] = [];
      for (let i = 0; i < r.int(4); i++) { const ref = `k${i}`; kids.push(leaf(run, ref, refs)); if (kids[i].type === 'audio') refs.push(ref); }
      return [{ op: 'cue.add', ...place(run), cue: { type: 'group', ...n(), mode: r.pick(MODES), ...(r.chance(0.3) ? { repeat: true } : {}), ...(r.chance(0.3) ? { crossfade: r.int(3) } : {}),
        ...(r.chance(0.2) ? { fadeOthers: r.int(3) } : {}), children: kids } }];
    }
    case 4: {
      const type = r.pick(TARGETED);
      const extra = type === 'fade' ? { db: r.pick([-60, -12, 0]), duration: r.pick([0, 1, 5]), ...(r.chance(0.2) ? { rate: 1.5 } : {}) } : type === 'load' ? { at: r.pick([0, 3, -2]) }
        : type === 'devamp' && r.chance(0.5) ? { startNext: true } : type === 'target' ? { to: someCue(run) } : {};
      // (a Start, Stop or Fade may be aimed at a whole list)
      const target = ['start', 'stop', 'fade'].includes(type) && r.chance(0.2) ? r.pick(run.doc.doc.lists).id : someCue(run, type === 'devamp' ? ['audio'] : type === 'fade' ? ['audio', 'group'] : type === 'target' ? TARGETED : null);
      return [{ op: 'cue.add', ...place(run), cue: { type, ...n(), target, ...extra } }];
    }
    case 5: if (r.chance(0.5)) return [{ op: 'cue.add', cue: { type: 'section', name: 'Scene' }, ...(r.chance(0.5) ? { list: r.pick(run.doc.doc.lists).id } : {}) }];
    // falls through
    case 6: case 7: {
      const id = someCue(run);
      const c = show.locate(run.doc.doc, id);
      const type = c ? c.siblings[c.at].type : 'memo';
      const props: Record<string, unknown> = {};
      const k = r.int(10);
      if (k === 0) props.preWait = r.pick([0, 0.5, 3]);
      else if (k === 1) props.postWait = r.pick([0, 1, 4]);
      else if (k === 2) props.continue = r.pick(CONTINUES);
      else if (k === 3) props.armed = r.chance(0.5);
      else if (k === 4 && type === 'audio') props.loop = r.chance(0.5);
      else if (k === 4 && type === 'group') props.mode = r.pick(MODES);
      else if (k === 5 && TARGETED.includes(type)) props.target = someCue(run);
      else if (k === 6 && type === 'audio') props.gainDb = -r.int(30);
      else if (k === 7) props.number = r.chance(0.5) ? String(r.int(run.numbers + 2)) : null;
      else props.name = `n${r.int(100)}`;
      return [{ op: 'cue.set', id, props }];
    }
    case 8: case 9: return [{ op: 'cue.remove', id: someCue(run) }];
    case 10: {
      const ids = [someCue(run)];
      if (r.chance(0.3)) ids.push(someCue(run));
      const where = place(run);
      return [{ op: 'cue.move', ids, ...(Object.keys(where).length ? where : { list: run.doc.doc.lists[0].id }) }];
    }
    case 11: return [{ op: 'cue.duplicate', id: someCue(run) }];
    case 12: return [{ op: 'cue.renumber', ids: [someCue(run), someCue(run)], start: r.int(10) }];
    default:
      if (run.doc.doc.lists.length > 1 && r.chance(0.3)) return [{ op: 'list.remove', id: r.pick(run.doc.doc.lists.slice(1)).id }];
      return [{ op: 'list.add', name: `L${r.int(1000)}` }];
  }
}

/** The show as it is now, to the engine, as the host does after every change. */
function reload(run: Run) {
  const before = [...run.engine.running.keys()];
  run.engine.load(show.toEngineDoc(run.doc.doc));
  for (const id of before) if (!run.engine.byId.has(id) && run.engine.running.has(id)) run.orphans.add(id);
}

function edit(run: Run) {
  const { r } = run;
  if (r.chance(0.12) && run.at > 0) {
    assert.ok(run.doc.undo(), 'undo with something to undo');
    run.at--;
    assert.equal(show.hash(run.doc.doc), run.hashes[run.at], 'undo gives back the show as it was before that edit');
    return 'undo';
  }
  if (r.chance(0.08) && run.at < run.hashes.length - 1) {
    assert.ok(run.doc.redo(), 'redo with something to redo');
    run.at++;
    assert.equal(show.hash(run.doc.doc), run.hashes[run.at], 'redo gives back the show as it was after that edit');
    return 'redo';
  }
  const ops = anEdit(run);
  try {
    const e = run.doc.edit(ops);
    if (e.changed) { run.hashes.length = run.at + 1; run.hashes.push(show.hash(run.doc.doc)); run.at++; }
    // (the undo stack keeps the last 200: the oldest falls off)
    while (run.doc.undoStack.length < run.at) { run.hashes.shift(); run.at--; }
  } catch (err) {
    if (!(err instanceof OpError)) throw err;           // refused, as a batch that does not fit is: nothing changed
    assert.equal(show.hash(run.doc.doc), run.hashes[run.at], 'a refused edit changes nothing');
  }
  return JSON.stringify(ops);
}

/** One thing the operator (or the sound itself) does. */
function act(run: Run): string {
  const { r, engine } = run;
  const running = [...engine.running.keys()];
  const top = engine.top();
  switch (r.int(30)) {
    case 0: case 1: case 2: case 3: if (engine.playhead == null && top.length) engine.setPlayhead(r.pick(top).id); engine.go(); return 'go';
    case 4: engine.go(); engine.go(); return 'go go';
    case 5: {
      const id = r.chance(0.6) && running.length ? r.pick(running) : someCue(run);
      engine.stopCue(id);
      if (run.orphans.has(id)) assert.ok(!engine.running.has(id), 'a sound whose cue is gone stops with its own Stop');
      return `stop ${id}`;
    }
    case 6: if (r.chance(0.3)) { engine.panic(); return 'panic'; } engine.go(); return 'go';
    case 7: if (r.chance(0.3)) { engine.panic(); engine.panic(); return 'panic panic'; } engine.go(); return 'go';
    case 8: engine.pause(); return 'pause all';
    case 9: engine.resume(); return 'resume all';
    case 10: { const id = top.length ? r.pick(top).id : 'c_nothere'; if (r.chance(0.5)) engine.pause(id); else engine.resume(id); return `pause/resume ${id}`; }
    case 11: { if (r.chance(0.5)) { engine.go(); return 'go'; } const s = r.pick([0, 1, 5]); engine.fadeAll(s); return `fade all ${s}`; }
    case 12: { const s = r.pick([0, 2.5, -1, 30]); engine.loadToTime(s); return `load to ${s}`; }
    case 13: { const c = top.length ? r.pick(top) : null; if (c && c.number) engine.jumpTo(c.number); else engine.setPlayhead(c ? c.id : null); return `jump ${c && (c.number || c.id)}`; }
    case 14: engine.movePlayhead(r.pick([-1, 1])); return 'move playhead';
    case 15: { const id = someCue(run); engine.start(id); return `start ${id}`; }
    case 16: if (running.length) { const id = r.pick(running); engine.release(id); return `devamp ${id}`; } return 'nothing';
    case 17: if (running.length) {
      // the backend says a sound reached the end of its file
      const id = r.pick(running);
      run.audio.playing.delete(id); engine.audioEnded(id); return `ended ${id}`;
    } return 'nothing';
    case 18: if (running.length) { const id = r.pick(running), t = r.int(30); engine.seek(id, t); return `seek ${id} ${t}`; } return 'nothing';
    case 19: { const id = someCue(run); engine.toggleArm(id); return `arm ${id}`; }
    case 20: if (r.chance(0.2)) { engine.reset(); return 'reset'; } return 'nothing';
    case 21: { const f = r.pick(FILES); engine.setDuration(f, 1 + r.int(40)); return `decoded ${f}`; }
    case 22: { const id = someCue(run, ['group']); engine.skipPlaylist(id); return `playlist next ${id}`; }
    case 23: { const l = r.pick(engine.lists); if (l) engine.selectList(l.name); return `list ${l && l.name}`; }
    case 24: if (r.chance(0.3)) { engine.audioLost(); run.audio.playing.clear(); return 'audio lost'; } return 'nothing';
    case 25: if (running.length) { const id = r.pick(running), t = r.int(30); engine.fadeTo(id, t, r.pick([0.5, 2])); return `fade to ${id} ${t}`; } return 'nothing';
    case 26: if (running.length) { const id = r.pick(running); engine.trim(id, r.pick([-3, 3])); return `trim ${id}`; } return 'nothing';
    case 27: { const id = someCue(run); engine.resetCue(id); engine.changed(); return `reset ${id}`; }
    case 28: { const id = someCue(run); engine.released(id); return `released ${id}`; }
    default: engine.moveSequence(r.pick([-1, 1])); return 'sequence';
  }
}

function tick(run: Run) {
  const s = run.r.pick([0, 0, 0.01, 0.1, 0.3, 0.5, 1, 1, 2.5, 7, 60]);
  run.time.advance(s);
  return `advance ${s}`;
}

/** What must hold after every step. */
function check(run: Run) {
  const { engine } = run;
  const doc = run.doc.doc;
  // the show still opens as it is: normalising it again changes nothing
  assert.equal(show.stringify(show.normalise(JSON.parse(show.stringify(doc))).doc), show.stringify(doc), 'the show normalises to itself');
  assert.equal(show.hash(doc), run.hashes[run.at], 'the show is the one the edits made');
  // each list's playhead is on one of its own top-level cues, or on none
  for (const l of engine.lists) {
    const head = engine.heads.get(l.name);
    assert.ok(head == null || l.cues.some((c) => c.id === head), `the playhead of ${l.name} is on a cue in it (${head})`);
  }
  // nothing waits, fades or plays a playlist for a cue that is gone; a sound plays on only for a cue that is there, or
  // for one deleted while it played
  for (const id of engine.waits.keys()) assert.ok(engine.byId.has(id), `a wait for ${id}, which is gone`);
  for (const id of engine.playlists.keys()) assert.ok(engine.byId.has(id), `a playlist ${id}, which is gone`);
  for (const id of engine.fades.keys()) assert.ok(String(id).includes(':') || engine.byId.has(id), `a fade ${id}, which is gone`);
  for (const id of engine.running.keys()) assert.ok(engine.byId.has(id) || run.orphans.has(id), `a sound for ${id}, which was never there`);
  for (const id of run.orphans) if (!engine.running.has(id)) run.orphans.delete(id);
  // the engine and the speakers agree on what is sounding
  assert.deepEqual([...run.audio.playing.keys()].sort(), [...engine.running.keys()].sort(), 'what the audio plays is what the engine thinks it plays');
  // what the window is sent can be drawn
  const snap = engine.snapshot();
  const top = new Set(engine.top().map((c) => c.id));
  for (const id of [...snap.live, ...snap.paused]) assert.ok(top.has(id));
  for (const a of snap.active) assert.ok(Number.isFinite(a.elapsed) && Number.isFinite(a.total), `a time to show for ${a.id}: ${a.elapsed} of ${a.total}`);
}

/** Stop everything as an operator would at the end of a scene, and see that nothing is left. */
function stopAll(run: Run, hard: boolean) {
  const { engine } = run;
  if (hard) { engine.panic(); engine.panic(); } else engine.fadeAll(run.r.pick([0, 1, 3]));
  run.time.advance(3700);
  // (Fade All leaves a paused Wait cue, or a paused value fade, paused: it fades sounds and drops what waits to fire)
  const fades = [...engine.fades].filter(([, f]) => hard || f.pausedAt == null).map(([k]) => k);
  const left = { running: [...engine.running.keys()], waits: [...engine.waits.keys()], fades, playing: [...run.audio.playing.keys()], following: [...engine.following.keys()], timers: run.time.pending() };
  assert.deepEqual(left, { running: [], waits: [], fades: [], playing: [], following: [], timers: 0 }, `nothing is left after ${hard ? 'a hard stop' : 'fade all'}`);
  run.orphans.clear();         // (a deleted cue's sound was among them)
}

function play(seed: number, steps: number) {
  const r = random(seed);
  const time = fakeClock();
  const doc = new ShowDocument();
  const t = rig(doc.doc, { clock: time.clock });
  const run: Run = { r, doc, engine: t.engine, audio: t.audio, time, hashes: [show.hash(doc.doc)], at: 0, orphans: new Set(), numbers: 0 };
  for (const f of FILES.slice(0, 3)) run.engine.setDuration(f, 2 + r.int(30));
  doc.on('change', () => reload(run));
  let what = '';
  const trail: string[] = [];
  try {
    for (let step = 0; step < steps; step++) {
      what = `step ${step}`;
      const k = r.next();
      what += `: ${k < 0.4 ? edit(run) : k < 0.8 ? act(run) : tick(run)}`;
      trail.push(what); if (trail.length > 40) trail.shift();
      check(run);
      if (r.chance(0.02)) { what += ' then stop all'; stopAll(run, r.chance(0.5)); check(run); }
    }
    what = 'the end: stop all';
    stopAll(run, true);
    // every edit undone gives the empty show; every one redone gives the last
    what = 'the end: undo all, redo all';
    const last = run.at;
    assert.equal(run.doc.undoStack.length, run.at, 'every edit kept is on the undo stack');
    while (run.doc.undo()) run.at--;
    assert.equal(run.at, 0, 'undo goes back through every edit');
    assert.equal(show.hash(run.doc.doc), run.hashes[0]);
    check(run);
    while (run.doc.redo()) run.at++;
    assert.equal(run.at, run.hashes.length - 1);
    assert.equal(show.hash(run.doc.doc), run.hashes[run.hashes.length - 1]);
    assert.ok(run.hashes.length - 1 >= last);
    check(run);
  } catch (err) {
    // (RANDOM_TRACE=1: the steps before it, and what the engine logged)
    const more = process.env.RANDOM_TRACE ? `\n${trail.join('\n')}\n--- engine:\n${t.logs.slice(-60).join('\n')}` : '';
    throw new Error(`seed ${seed}, ${what}: ${(err as Error).message}${more}`, { cause: err });
  }
}

test('edits, undo and redo while the show plays: the show, the playhead and what sounds stay sound', () => {
  const failed: string[] = [];
  for (const seed of SEEDS || Array.from({ length: COUNT || 25 }, (_, i) => 1000 + i)) {
    try { play(seed, STEPS || 300); } catch (err) { if (!process.env.RANDOM_ALL) throw err; failed.push((err as Error).message.split('\n').slice(0, 12).join('\n')); }
  }
  assert.deepEqual(failed, []);
});

// ── a show file damaged on disk ─────────────────────────────────────────────

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `ec-random-${name}-`));

/** A real show in a folder, saved twice, with an edit left pending. */
function savedShow(r: Rand) {
  const dir = path.join(tmp('damage'), 'S.ecshow');
  const d = ShowDocument.open(dir);
  for (let i = 0; i < 3 + r.int(6); i++) {
    const type = r.pick(['memo', 'wait', 'audio']);
    d.edit([{ op: 'cue.add', cue: { type, number: String(i + 1), name: `Cue ${i}`, ...(type === 'audio' ? { file: 'media/a.wav' } : {}) } }]);
  }
  d.save();
  d.edit([{ op: 'cue.add', cue: { type: 'group', number: 'G', mode: r.pick(MODES), children: [{ type: 'memo' }] } }]);
  d.save();
  d.edit([{ op: 'cue.add', cue: { type: 'memo', name: 'Pending' } }]);
  return { dir, d };
}

/** The damage: cut short, bytes flipped, or something else in the file's place. */
function damage(r: Rand, text: string) {
  const buf = Buffer.from(text, 'utf8');
  switch (r.int(6)) {
    case 0: return buf.subarray(0, r.int(buf.length));
    case 1: { for (let i = 0; i < 1 + r.int(4); i++) buf[r.int(buf.length)] ^= 1 << r.int(8); return buf; }
    case 2: { for (let i = 0; i < 1 + r.int(3); i++) buf[r.int(buf.length)] = r.pick([0x22, 0x5b, 0x5d, 0x7b, 0x7d, 0x2c, 0x3a, 0x30, 0x00]); return buf; }
    case 3: return Buffer.from(r.pick(['', ' ', 'null', '[]', '{}', '0', '"show"', '{"format":"other"}', '{"lists":5}', '\u0000\u0000\u0000']));
    case 4: {
      // a show-shaped file with something of the wrong kind where a list, a cue or a setting should be
      const o = JSON.parse(text);
      const bad = r.pick([null, 5, 'x', [], {}, [null], [5], ['x'], [[]], true]);
      const k = r.int(7);
      if (k === 0) o.lists = bad;
      else if (k === 1) o.lists[0] = bad;
      else if (k === 2) o.lists[0].cues = bad;
      else if (k === 3) o.lists[0].cues[0] = bad;
      else if (k === 4) o.settings = bad;
      else if (k === 5) o.settings[r.pick(Object.keys(o.settings))] = bad;
      else o.modules = bad;
      return Buffer.from(JSON.stringify(o));
    }
    default: return Buffer.concat([buf, Buffer.from(r.pick(['\n}', 'garbage', '\u0000']))]);
  }
}

test('a show file damaged on disk opens, or says it cannot be read, and the saved versions bring it back', () => {
  const failed: string[] = [];
  for (const seed of SEEDS || Array.from({ length: COUNT || 40 }, (_, i) => 5000 + i)) {
    try { openDamaged(seed); } catch (err) { if (!process.env.RANDOM_ALL) throw err; failed.push((err as Error).message.split('\n').slice(0, 3).join(' ')); }
  }
  assert.deepEqual(failed, []);
});

function openDamaged(seed: number) {
  const r = random(seed);
  const { dir } = savedShow(r);
  const file = ShowDocument.filePath(dir);
  const kept = versions.list(dir);
  const keptText = kept.map((v) => fs.readFileSync(path.join(dir, 'versions', `${v.hash}.json`), 'utf8'));
  const lastSaved = versions.read(dir, kept.at(-1)!.id).doc;
  const bytes = damage(r, fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, bytes);
  const where = `seed ${seed} (${JSON.stringify(bytes.toString('utf8').slice(0, 60))}…)`;
  let opened: ShowDocument | null = null;
  try { opened = ShowDocument.open(dir); } catch (err) {
    // (a version number made higher by the damage reads as a show from a newer app: refused with that reason, as it should be)
    if (/newer Endless Cues/.test((err as Error).message)) opened = null;
    else {
      assert.equal((err as Error).name, 'ShowUnreadable', `${where}: only ShowUnreadable, not ${(err as Error).stack}`);
      assert.deepEqual(fs.readFileSync(file), bytes, `${where}: nothing is touched until somebody says so`);
      opened = ShowDocument.open(dir, { rescue: true });
      assert.equal(show.hash(opened.saved), show.hash(lastSaved), `${where}: the rescue is the last saved version`);
    }
  }
  // whatever opened plays
  if (opened) {
    const t = rig(opened.doc);
    t.engine.go(); t.advance(1);
    assert.equal(show.stringify(show.normalise(JSON.parse(show.stringify(opened.doc))).doc), show.stringify(opened.doc), `${where}: what opened normalises to itself`);
  }
  // and no saved version was lost or changed
  assert.deepEqual(versions.list(dir).slice(0, kept.length), kept, `${where}: the versions are all there`);
  assert.deepEqual(kept.map((v) => fs.readFileSync(path.join(dir, 'versions', `${v.hash}.json`), 'utf8')), keptText, `${where}: and unchanged`);
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
}
