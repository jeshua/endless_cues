/**
 * The smoke run's checks of the audio engine's switch (docs/specs/18-native-audio.md), called last from smoke.ts:
 * Web Audio as the app comes, said in the status bar; then the native engine asked for. With `ec-audio` built
 * (`npm run native`) it is started `--silent` and makes the sound until Web Audio is asked for again; without it, the
 * app says so in a notice and the show log, and Web Audio plays on for the sitting.
 */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { binaryPath } from './native-audio';
import * as mics from '../../core/audio/mics';
import { designChecks } from './smoke-mics';
import type { Smoke, Snap } from './smoke';

async function run({ host, check, until, page, sleep, shot }: Pick<Smoke, 'host' | 'check' | 'until' | 'page' | 'sleep' | 'shot'>) {
  const snap = () => host.snapshot() as Snap;
  const used = () => page<string>(`(document.querySelector('[data-audio-engine-used]') || {}).textContent || ''`);
  host.cmd({ op: 'panic', hard: true });
  if (process.env.EC_SMOKE_NATIVE === '1') {
    // (the whole run was on the native engine: it is still the one making the sound, and the switch back works)
    check('EC_SMOKE_NATIVE: the native engine made the sound for the whole run, and the status bar says so', snap().mixer.engine.using === 'native' && /Native/.test(await used()), [snap().mixer.engine, await used()]);
    host.cmd({ op: 'audio-engine', engine: 'webaudio' });
    check('…and asked for Web Audio, the window makes the sound at once', await until(() => snap().mixer.engine.using === 'webaudio' && snap().mixer.audioReady, 3000), snap().mixer.engine);
    return;
  }
  check('the sound is made by Web Audio as the app comes, and the status bar says so', snap().mixer.engine.using === 'webaudio' && snap().mixer.engine.wanted === 'webaudio' && /Web Audio/.test(await used()), [snap().mixer.engine, await used()]);
  // (where the app itself looks: its resources in a packaged app, native/target in a checkout)
  const built = fs.existsSync(binaryPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, root: path.join(__dirname, '..', '..') }));
  // a mic rig open in the window as the engine changes: only one engine may have it open afterwards
  const audioPage = <T>(js: string): Promise<T> => host.audioWindow()!.webContents.executeJavaScript(js, true);
  const windowRig = () => audioPage<{ on: boolean; strips: number }>(`({ on: rig.on, strips: rig.strips.size })`).catch(() => ({ on: false, strips: -1 }));
  const depth = host.document.undoStack.length;
  if (built) {
    const doc = host.document.doc;
    host.cmd({ op: 'edit', ops: [{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [mics.newStrip(doc.settings.mics, doc.settings.audio.buses)] }], label: 'a mic rig (the switch)' });
    check('a mic rig on in the window before the native engine is asked for', await until(async () => (await windowRig()).strips === 1, 3000), await windowRig());
  }
  const r = host.cmd({ op: 'audio-engine', engine: 'native' });
  if (!built) {
    check('with no native engine built, asking for it falls back to Web Audio at once, with the reason', r.when === 'now' && snap().mixer.engine.using === 'webaudio' && /no native engine/.test(snap().mixer.engine.failed || ''), [r, snap().mixer.engine]);
    check('…said in a notice and the show log', /native audio engine failed/.test(snap().notice) && host.showLog.tail(20).some((l) => l.kind === 'warning' && /native audio engine failed/.test(l.text)), snap().notice);
    check('…and Web Audio is ready again', await until(() => snap().mixer.audioReady, 3000));
    return;
  }
  const ok = await until(() => (snap().mixer.engine.using === 'native' && snap().mixer.audioReady) || !!snap().mixer.engine.failed, 10000);
  if (snap().mixer.engine.failed) { check('the native engine starts --silent and says it is ready', false, snap().mixer.engine); return; }
  check('the native engine starts --silent and says it is ready; the status bar says Native', ok && await until(async () => /Native/.test(await used()), 3000), [snap().mixer.engine, await used()]);
  check('…and its events reach the host: its outputs and its meters', await until(() => snap().mixer.outputs >= 2 && Array.isArray(snap().mixer.level) && snap().mixer.level!.length >= 2, 3000), [snap().mixer.outputs, snap().mixer.level]);
  {
    type Now = { input: { ok: boolean } | null; meters: Record<string, { out: number }> };
    const now = () => (host.snapshot() as Snap & { mics: Now }).mics;
    const id = host.document.doc.settings.mics.strips[0].id;
    check('…the mic rig went with the switch: closed in the window, open in the native engine, never in both', await until(async () => { const w = await windowRig(); return !w.on && w.strips === 0 && !!now().input && now().input!.ok && (now().meters[id] || { out: -120 }).out > -45; }, 6000), [await windowRig(), now()]);
  }
  while (host.document.undoStack.length > depth) host.cmd({ op: 'undo' });
  await nativeMics({ host, check, until, page, sleep, shot });
  host.cmd({ op: 'audio-engine', engine: 'webaudio' });
  check('…and asked for Web Audio again, the window makes the sound at once', await until(() => snap().mixer.engine.using === 'webaudio' && snap().mixer.audioReady, 3000), snap().mixer.engine);
}

/** The mic rig on the native engine (docs/specs/19-mics.md "Where it runs"): ec-audio --silent feeds each strip a
 *  stand-in tone, builds its front, voice and ceiling in Rust, and says its meters in its level event. The show is
 *  left as it was found. */
async function nativeMics({ host, check, until, page, sleep, shot }: Pick<Smoke, 'host' | 'check' | 'until' | 'page' | 'sleep' | 'shot'>) {
  type MicsNow = { live: Record<string, mics.MicChange>; input: { ok: boolean; label?: string } | null; meters: Record<string, { in: number; out: number; gr: number }> };
  const now = () => (host.snapshot() as Snap & { mics: MicsNow }).mics;
  const meter = (id: string) => (now().meters || {})[id] || { in: -120, out: -120, gr: 0 };
  const depth = host.document.undoStack.length;
  const doc = host.document.doc;
  const a = mics.newStrip(doc.settings.mics, doc.settings.audio.buses);
  const b = { ...mics.newStrip({ strips: [a] }, doc.settings.audio.buses), voice: 'radio' };
  host.cmd({ op: 'edit', ops: [{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [a, b] }], label: 'a mic rig (native)' });
  check('the mic rig on the native engine: its input said (a stand-in), each strip heard on its bus by its meters', await until(() => !!now().input && now().input!.ok && meter(a.id).in > -40 && meter(a.id).out > -45 && meter(b.id).out > -55, 6000), [now()]);
  // the drawer says how its input keeps in step (a stand-in never slips)
  await page(`document.querySelector('[data-mics-button]').click()`);
  const counts = await until(() => page<boolean>(`/In step: nothing slipped/.test((document.querySelector('[data-mics-input-chip]') || {}).title || '') && !document.querySelector('[data-mics-counts]')`), 3000);
  check('…the Mics drawer says how its input keeps in step, in the input’s title while nothing has slipped (no line of zeros)', counts, await page(`(document.querySelector('[data-mics-input-chip]') || {}).title`));
  await designChecks({ host, check, until, sleep, page, shot }, b.id, 'Native');
  await page(`document.querySelector('[data-mics-button]').click()`);
  host.cmd({ op: 'mics-set', strip: a.id, mute: true });
  check('…a mic muted by hand goes quiet there, the other is still heard', await until(() => meter(a.id).out < -55 && meter(b.id).out > -55, 3000), [now().meters, now().live]);
  host.cmd({ op: 'mics-set', strip: a.id, mute: false });
  await until(() => meter(a.id).out > -45, 3000);
  const made = host.cmd({ op: 'edit', ops: [{ op: 'cue.add', cue: { type: 'mics', number: 'NMX1', mics: [{ strip: b.id, voice: 'giant' }] }, list: doc.lists[0].id }], label: 'mics cue (native)' });
  host.cmd({ op: 'fire', number: 'NMX1' });
  check('…a Mics cue changes a voice there, and the strip is heard through the change', await until(() => !!now().live[b.id] && now().live[b.id].voice === 'giant', 2000) && await until(() => meter(b.id).out > -55, 3000), [made, now().live, now().meters]);
  check('…and nothing came back from the engine as a command it does not know', !host.showLog.tail(60).some((l) => /not a command this engine knows/.test(l.text)), host.showLog.tail(10));
  host.cmd({ op: 'mics-set', strip: b.id, voice: '' });
  while (host.document.undoStack.length > depth) host.cmd({ op: 'undo' });
  check('…the rig off again with the show as it was', await until(() => !doc.settings.mics.on || !host.document.doc.settings.mics.on, 2000), host.document.doc.settings.mics.on);
}

export { run };
