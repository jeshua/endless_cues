/**
 * The smoke run's checks of the mic rig (core/audio/mics.ts, docs/specs/19-mics.md; called from smoke.ts).
 *
 * A test run opens no input: the audio window feeds each strip a quiet tone of its own (−26 dBFS) in place of its
 * mic, so the strips' meters move and their bus is heard by the ducker. NOTHING HERE IS LISTENED TO: what is checked
 * is the graph the window built, its meters and the host's state. The show is left as it was found.
 */
import type { Smoke, Snap } from './smoke';
import type { Op } from '../../core/show/ops';
import * as mics from '../../core/audio/mics';

type Now = { live: Record<string, mics.MicChange>; input: { ok: boolean } | null; muted: boolean; meters: Record<string, { in: number; out: number; gr: number }> };

async function micChecks({ host, check, until, sleep, page, shot, win }: Pick<Smoke, 'host' | 'check' | 'until' | 'sleep' | 'page' | 'shot' | 'win'>) {
  const snap = () => host.snapshot() as Snap & { mics: Now };
  const av = <T>(js: string): Promise<T> => host.audioWindow()!.webContents.executeJavaScript(js, true);
  const depth = host.document.undoStack.length;
  const edit = (ops: Op[], label = 'mics') => host.cmd({ op: 'edit', ops, label });
  const meter = (id: string) => (snap().mics.meters || {})[id] || { in: -120, out: -120, gr: 0 };
  const doc = host.document.doc;
  const a = mics.newStrip(doc.settings.mics, doc.settings.audio.buses);
  const b = { ...mics.newStrip({ strips: [a] }, doc.settings.audio.buses), voice: 'robot' };
  edit([{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [a, b] }], 'a mic rig');

  check('the mic rig: on, its input opens and each strip is heard on its bus', await until(() => !!snap().mics.input && snap().mics.input!.ok && meter('mic1').in > -40 && meter('mic1').out > -45 && meter('mic2').out > -50, 6000), [snap().mics]);
  const built = await av<{ ids: string[]; voice: string | null; frontIsWorklet: boolean }>(`(() => ({ ids: [...rig.strips.keys()], voice: rig.strips.get('mic2').voice && rig.strips.get('mic2').voice.fx ? rig.strips.get('mic2').voice.fx.sig : null, frontIsWorklet: 'port' in rig.strips.get('mic1').front }))()`);
  check('…each strip built: its clean-up a worklet, the second with its voice', built.ids.join() === 'mic1,mic2' && built.frontIsWorklet && !!built.voice && /crush/.test(built.voice), built);

  // a hand on a strip (Show mode does the same): muted, its meter after the level drops away; the other goes on
  host.cmd({ op: 'mics-set', strip: 'mic1', mute: true });
  check('a mic muted by hand goes quiet, the other is still heard', await until(() => meter('mic1').out < -55 && meter('mic2').out > -50, 3000), [snap().mics.meters, snap().mics.live]);
  host.cmd({ op: 'mics-set', strip: 'mic1', mute: false });
  await until(() => meter('mic1').out > -45, 3000);

  // a Mics cue: a new voice for one mic, crossfaded (the old one goes, the new one is built)
  const made = edit([{ op: 'cue.add', cue: { type: 'mics', number: 'MX1', mics: [{ strip: 'mic2', voice: 'giant' }, { strip: 'mic1', level: -6 }], duration: 0.2 }, list: doc.lists[0].id }], 'mics cue');
  host.cmd({ op: 'fire', number: 'MX1' });
  check('a Mics cue changes the rig as it is now: a voice and a level', await until(() => !!snap().mics.live.mic2 && snap().mics.live.mic2.voice === 'giant' && snap().mics.live.mic1.level === -6, 2000), [made, snap().mics.live]);
  const sig = await av<string | null>(`(() => { const v = rig.strips.get('mic2').voice; return v && v.fx ? v.fx.sig : null; })()`);
  check('…the new voice is the one built (pitch and room), never a gap: the strip is heard through the change', !!sig && /pitch/.test(sig) && meter('mic2').out > -50, [sig, meter('mic2')]);
  check('…and the show itself is unchanged (the cue changes the rig as it is now)', host.document.doc.settings.mics.strips[1].voice === 'robot');

  // Panic never mutes a performer's mic; Mute all does, at once, and again brings them back
  host.cmd({ op: 'panic', hard: true });
  await sleep(400);
  check('Panic leaves the mics open', meter('mic1').out > -50 && meter('mic2').out > -50, snap().mics.meters);
  host.cmd({ op: 'mics-mute-all', on: true });
  check('Mute all: every mic quiet', await until(() => meter('mic1').out < -55 && meter('mic2').out < -55, 3000), snap().mics.meters);
  host.cmd({ op: 'mics-mute-all', on: false });
  check('…and back as they were', await until(() => meter('mic1').out > -50 && meter('mic2').out > -50, 3000), snap().mics.meters);

  // the drawer: from the title bar's Mics button, there while the rig is on; a card for each mic, its meters moving
  const button = await until(() => page<boolean>(`!!document.querySelector('[data-mics-button]')`), 3000);
  check('the title bar has a Mics button while the rig is on', button, await page(`(document.querySelector('.titlebar, header') || document.body).textContent.slice(0, 200)`));
  if (button) await page(`document.querySelector('[data-mics-button]').click()`); else win.webContents.send('ec-menu', 'mics');
  const drawn = await until(() => page<boolean>(`document.querySelectorAll('[data-mics] [data-mic]').length === 2 && !!document.querySelector('[data-mic="mic1"] .mic-meter.live')`), 4000);
  await shot('9-mics');
  check('View ▸ Mics: a card for each mic, its meters moving', drawn, await page(`(() => { const d = document.querySelector('[data-mics]'); return d ? d.textContent.slice(0, 300) : 'no drawer'; })()`));

  // a mic a cue has muted, unmuted in the drawer in Edit mode: the show says it is on, and what the cue did is let go of
  host.cmd({ op: 'mics-set', strip: 'mic1', mute: true });
  await until(() => meter('mic1').out < -55, 3000);
  await page(`document.querySelector('[data-mic="mic1"] [data-mic-mute]').click()`);
  check('Edit mode: the drawer’s Mute on a mic a cue muted opens it (the cue’s mute let go of)', await until(() => !(snap().mics.live.mic1 && snap().mics.live.mic1.mute !== undefined) && meter('mic1').out > -50, 3000), [snap().mics.live, meter('mic1')]);

  // the ceiling is last: a performer pushed +24 dB and the level at +12 still reaches the bus under −3 dBFS
  // (the level as the rig has it now: a Mics cue above left mic1 at −6 dB, over the show's)
  edit([{ op: 'show.set', path: 'settings.mics.strips.mic1.trim', value: 24 }, { op: 'show.set', path: 'settings.mics.strips.mic1.cleanup.on', value: false }], 'loud');
  host.cmd({ op: 'mics-set', strip: 'mic1', level: 12 });
  check('the ceiling holds what reaches the bus, after the level: −3 dBFS with +36 dB of gain before it, and says how much it took off', await until(() => meter('mic1').in > -1 && meter('mic1').gr < -6, 3000) && meter('mic1').out <= -2, meter('mic1'));
  host.cmd({ op: 'undo' });

  // Reset: voices and levels back as the show has them; every mute kept (a cue's, and Mute all)
  host.cmd({ op: 'mics-set', strip: 'mic2', mute: true, voice: 'cave', level: -3 });
  host.cmd({ op: 'mics-mute-all', on: true });
  host.cmd({ op: 'reset' });
  const r = snap().mics;
  check('Reset puts voices and levels back, and keeps every mute: a cue’s and Mute all', await until(() => JSON.stringify(snap().mics.live) === JSON.stringify({ mic2: { strip: 'mic2', mute: true } }) && snap().mics.muted, 2000), [r.live, r.muted]);
  host.cmd({ op: 'mics-mute-all', on: false });
  host.cmd({ op: 'mics-set', strip: 'mic2', mute: false });

  // a mic removed takes what was changed on it: one added again with its id starts afresh
  host.cmd({ op: 'mics-set', strip: 'mic2', voice: 'ghost' });
  const both = host.document.doc.settings.mics.strips;
  edit([{ op: 'show.set', path: 'settings.mics.strips', value: [both[0]] }], 'remove mic2');
  edit([{ op: 'show.set', path: 'settings.mics.strips', value: both }], 'mic2 again');
  check('a mic removed and added again starts afresh: nothing a cue changed on the old one', await until(() => !snap().mics.live.mic2, 2000), snap().mics.live);

  // the rig off closes every strip
  edit([{ op: 'show.set', path: 'settings.mics.on', value: false }], 'rig off');
  check('the rig off: no strip is left in the audio window', await until(async () => (await av<number>('rig.strips.size')) === 0, 3000));
  win.webContents.send('ec-menu', 'mics');
  while (host.document.undoStack.length > depth) host.cmd({ op: 'undo' });
  await sleep(200);
}

/** Record and Replay (a show saved to a folder: called where the run has one). The rig is set up and undone here. */
async function micTakeChecks({ host, check, until, sleep, page, win }: Pick<Smoke, 'host' | 'check' | 'until' | 'sleep' | 'page' | 'win'>) {
  const snap = () => host.snapshot() as Snap & { mics: Now };
  const av = <T>(js: string): Promise<T> => host.audioWindow()!.webContents.executeJavaScript(js, true);
  const meter = (id: string) => (snap().mics.meters || {})[id] || { in: -120, out: -120, gr: 0 };
  const depth = host.document.undoStack.length;
  const doc = host.document.doc;
  if (!host.document.showDir) { check('Record and Replay: the show is in a folder for them', false, 'no show folder here'); return; }
  const a = mics.newStrip(doc.settings.mics, doc.settings.audio.buses), b = mics.newStrip({ strips: [a] }, doc.settings.audio.buses);
  host.cmd({ op: 'edit', ops: [{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [a, b] }], label: 'a mic rig' });
  await until(() => meter('mic1').in > -40, 6000);
  win.webContents.send('ec-menu', 'mics');
  // Record: each mic raw and the rig's out into the show folder; Replay: the take into the mics in place of their inputs
  {
    const started = host.cmd({ op: 'mics-record', on: true }) as { ok?: boolean; dir?: string; error?: string };
    await sleep(1300);
    host.cmd({ op: 'mics-record', on: false });
    const fs = require('fs') as typeof import('fs'), path = require('path') as typeof import('path');
    const takeOk = await until(() => !!started.dir && fs.existsSync(path.join(started.dir, 'take.json')), 4000);
    const info = takeOk ? (require('../../core/audio/takes') as typeof import('../../core/audio/takes')).readTake(started.dir!) : null;
    const mic1 = info && info.tracks.find((t) => t.key === 'mic1');
    const samples = mic1 ? fs.readFileSync(path.join(started.dir!, mic1.file)).subarray(44) : Buffer.alloc(0);
    let pk = 0; for (let i = 0; i + 1 < samples.length; i += 2) pk = Math.max(pk, Math.abs(samples.readInt16LE(i)));
    check('Record: a raw file for each mic and the rig’s out, all one length, a second and more of what came in', !!info && info.tracks.length === 3 && info.tracks.every((t) => t.frames === info.tracks[0].frames) && info.tracks[0].frames > info.rate * 1.0 && pk > 1000 && pk < 4000,
      [started, info && info.tracks.map((t) => [t.file, t.frames]), pk]);
    if (info) {
      host.cmd({ op: 'mics-replay', on: true, take: started.dir });
      // (the window decodes the take, then starts it and silences the stand-ins: wait for that, then for the take on the meters)
      const silent = await until(async () => (await av<number[]>(`[...rig.strips.values()].map((st) => st.stand ? st.stand.gain.gain.value : -1)`)).every((g) => g >= 0 && g < 0.01), 3000);
      const stands = await av<number[]>(`[...rig.strips.values()].map((st) => st.stand ? st.stand.gain.gain.value : -1)`);
      const playing = silent && await until(() => !!snap().mics.replay && meter('mic1').in > -40, 3000);
      const banner = await until(() => page<boolean>(`!!document.querySelector('[data-mics-replay]')`), 2000);
      check('Replay: the take plays into the mics in place of their inputs (the stand-ins silent), with a banner saying so', playing && stands.every((g) => g < 0.01) && banner, [snap().mics.replay, stands, meter('mic1')]);
      check('…and when it ends the mics have their inputs back', await until(() => !snap().mics.replay, 4000) && await until(async () => (await av<number[]>(`[...rig.strips.values()].map((st) => st.stand ? st.stand.gain.gain.value : -1)`)).every((g) => g > 0.05), 2000));
      fs.rmSync(path.dirname(started.dir!), { recursive: true, force: true });
    }
  }

  host.cmd({ op: 'edit', ops: [{ op: 'show.set', path: 'settings.mics.on', value: false }], label: 'rig off' });
  await until(async () => (await av<number>('rig.strips.size')) === 0, 3000);
  win.webContents.send('ec-menu', 'mics');
  while (host.document.undoStack.length > depth) host.cmd({ op: 'undo' });
  await sleep(200);
}

export { micChecks, micTakeChecks };
