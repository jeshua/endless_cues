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

  // the drawer: a card for each mic, its meters moving
  win.webContents.send('ec-menu', 'mics');
  const drawn = await until(() => page<boolean>(`document.querySelectorAll('[data-mics] [data-mic]').length === 2 && !!document.querySelector('[data-mic="mic1"] .mic-meter.live')`), 4000);
  await shot('9-mics');
  check('View ▸ Mics: a card for each mic, its meters moving', drawn, await page(`(() => { const d = document.querySelector('[data-mics]'); return d ? d.textContent.slice(0, 300) : 'no drawer'; })()`));

  // Reset puts the rig back as the show has it; the rig off closes every strip
  host.cmd({ op: 'reset' });
  check('Reset puts the rig back as the show has it', await until(() => !Object.keys(snap().mics.live).length && !snap().mics.muted, 2000), snap().mics.live);
  edit([{ op: 'show.set', path: 'settings.mics.on', value: false }], 'rig off');
  check('the rig off: no strip is left in the audio window', await until(async () => (await av<number>('rig.strips.size')) === 0, 3000));
  win.webContents.send('ec-menu', 'mics');
  while (host.document.undoStack.length > depth) host.cmd({ op: 'undo' });
  await sleep(200);
}

export { micChecks };
