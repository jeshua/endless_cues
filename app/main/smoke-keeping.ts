/**
 * Run by smoke.ts near its end: what a crash, a full disk or a damaged file must not take (core/show/document.ts,
 * core/show/collect.ts, and the host's side of each).
 *
 *   - a show with no folder is journalled in this computer's settings folder and comes back as it was;
 *   - Save As brings every file along, a MIDI file as well as a sound, and says what it could not find;
 *   - a save that cannot be written says so, and the changes are still pending;
 *   - a show file that cannot be read opens from its last version, with the changes made since;
 *   - what a show file held that could not be kept as written is said in the window, not only in the log.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import type { Smoke, Snap } from './smoke';

async function run({ host, check, until, page }: Pick<Smoke, 'host' | 'check' | 'until' | 'page'>) {
  const snap = () => host.snapshot() as Snap;
  const said = () => String((host.snapshot() as unknown as { notice: string | null }).notice || '');
  const { writeWav } = require('../../examples/make-demo');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-smoke-keeping-'));
  const journal = path.join(app.getPath('userData'), 'untitled.unsaved.json');
  host.cmd({ op: 'panic', hard: true });
  host.cmd({ op: 'mode', mode: 'edit' });

  // ── a show with no folder ──
  host.openUntitled();
  await until(() => snap().show.untitled && snap().rows.length === 0, 4000);
  check('a new, empty show with no folder leaves no file behind', !fs.existsSync(journal));
  const sound = path.join(tmp, 'elsewhere', 'tone.wav'), song = path.join(tmp, 'elsewhere', 'song.mid');
  fs.mkdirSync(path.dirname(sound), { recursive: true });
  { const n = 44100, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * 330 * i / 44100) * 0.2; writeWav(sound, x); }
  fs.writeFileSync(song, Buffer.from('4d546864000000060000000101e04d54726b0000000400ff2f00', 'hex'));
  host.cmd({ op: 'edit', ops: [
    { op: 'cue.add', cue: { type: 'audio', number: '1', name: 'Tone', file: sound } },
    { op: 'cue.add', cue: { type: 'midifile', number: '2', name: 'Song', file: song } },
    { op: 'cue.add', cue: { type: 'audio', number: '3', name: 'Lost', file: path.join(tmp, 'elsewhere', 'lost.wav') } },
  ], label: 'three cues' });
  const kept = () => { try { return JSON.parse(fs.readFileSync(journal, 'utf8')).lists[0].cues.length; } catch { return -1; } };
  check('…and with a cue in it, it is journalled whole in this computer’s settings folder', kept() === 3, kept());
  check('…and counts as not kept, though nothing is “unsaved” against a file', host.isUnkept(), [host.isUnkept(), host.isDirty()]);
  const id = snap().doc.id;
  check('the app starting again finds it and brings it back as it was', host.recoverUntitled() && snap().doc.id === id && snap().rows.length === 3 && snap().show.untitled && snap().show.recovered, [snap().doc.id, snap().rows.length]);
  check('…and says so in the window', /was not saved to a folder when the app last stopped/.test(said()), said());
  check('…and it is still journalled', kept() === 3, kept());

  // ── Save As ──
  const dir = path.join(tmp, 'Kept.ecshow');
  host.saveAs(dir);
  await until(() => !snap().show.untitled && snap().show.dir === dir, 4000);
  const files = snap().doc.lists[0].cues.map((c) => c.file);
  check('Save As brings the sound and the MIDI file into the show folder and re-aims their cues',
    files[0] === 'media/tone.wav' && files[1] === 'media/song.mid' && fs.existsSync(path.join(dir, 'media', 'tone.wav')) && fs.existsSync(path.join(dir, 'media', 'song.mid')), files);
  check('…says what it could not find, by name', /2 files, .* copied into the show folder.*1 file could not be found and did not come along: lost\.wav\./.test(said()), said());
  check('…the show file is whole, nothing half-written is left, and the show is no longer journalled as one with no folder',
    JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8')).lists[0].cues.length === 3 && !fs.readdirSync(dir).some((n) => n.endsWith('.tmp')) && !fs.existsSync(journal), fs.readdirSync(dir));
  check('…and it is kept: nothing would be lost by closing it', !host.isUnkept());

  // ── a save that cannot be written ──
  if (process.platform !== 'win32' && process.getuid && process.getuid() !== 0) {
    host.cmd({ op: 'edit', ops: [{ op: 'cue.set', id: '#1', props: { name: 'Tone, renamed' } }], label: 'rename' });
    const before = fs.readFileSync(path.join(dir, 'show.json'), 'utf8');
    fs.chmodSync(dir, 0o555);
    let r: { error?: string };
    try { r = host.cmd({ op: 'save' }); } finally { fs.chmodSync(dir, 0o755); }
    check('a save that cannot be written is an error, not a save', !!r.error && snap().show.dirty && fs.readFileSync(path.join(dir, 'show.json'), 'utf8') === before, r);
    check('…said in the window, in words, not as a system error', /^The show was not saved: its folder cannot be written to\. Its changes are still here/.test(said()), said());
    const again = host.cmd({ op: 'save' });
    check('…and once the folder can be written, the same save goes through', !again.error && !snap().show.dirty && JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8')).lists[0].cues[0].name === 'Tone, renamed', again);
  }

  // ── a show file that cannot be read ──
  host.cmd({ op: 'edit', ops: [{ op: 'cue.add', cue: { type: 'memo', number: '4', name: 'Since the save' } }], label: 'one more' });
  const file = path.join(dir, 'show.json');
  host.openUntitled();                                               // (the show is let go, as a crash would, with its change journalled)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 64));
  let err: (Error & { rescue?: { label: string } | null }) | null = null;
  try { host.open(dir); } catch (e) { err = e as Error; }
  check('a show file cut short is not opened, and the error says what the folder has in its place', !!err && err.name === 'ShowUnreadable' && /^the version saved /.test((err.rescue || { label: '' }).label) && snap().show.untitled, err && [err.name, err.message, err.rescue && err.rescue.label]);
  host.open(dir, false, { rescue: true });
  await until(() => snap().show.dir === dir, 4000);
  check('…asked to, it opens from its last saved version, with the change made since still unsaved',
    snap().rows.length === 4 && snap().show.dirty && snap().show.unsaved.length === 1 && JSON.parse(fs.readFileSync(file, 'utf8')).lists[0].cues.length === 3, [snap().rows.length, snap().show.unsaved.length]);
  check('…says what happened', /^The show file could not be read\. This is the version saved .*with the unsaved changes made since/.test(said()), said());
  check('…and the unreadable file is kept beside it', fs.readdirSync(dir).filter((n) => n.startsWith('show.json.unreadable-')).length === 1, fs.readdirSync(dir));
  check('…and the window shows the show', await until(() => page<boolean>(`document.querySelectorAll('[data-cue-row], .row[data-id]').length >= 0 && /Kept/.test(document.title + document.body.textContent)`), 3000));

  // ── what could not be kept as written ──
  const odd = path.join(tmp, 'Odd.ecshow');
  fs.mkdirSync(odd, { recursive: true });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.id = 'odd-show'; raw.title = 'Odd';
  raw.lists[0].cues.push({ ...raw.lists[0].cues[0], type: 'hologram', number: '9', name: 'From a newer version' });       // the first cue's id again, and a kind this version has not
  fs.writeFileSync(path.join(odd, 'show.json'), JSON.stringify(raw));
  host.openUntitled();
  host.open(odd);
  await until(() => snap().show.dir === odd, 4000);
  check('a show holding something this version cannot keep as written says so in the window', snap().show.warnings.length > 0 && /in this show could not be read as written: /.test(said()), [snap().show.warnings, said()]);

  host.openUntitled();
  await until(() => snap().show.untitled && snap().rows.length === 0, 4000);
}

export { run };
