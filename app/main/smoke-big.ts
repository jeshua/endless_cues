/**
 * Run by smoke.ts at its end: a long show. Two thousand cues in a show with no folder, then how long the things an
 * operator waits on take: the state the windows are sent, one edit, a GO, and the window drawing it. The times are
 * written in the log; the checks are loose bounds, there to catch a change that makes one of them many times slower,
 * not to promise a number (a busy test machine is several times slower than a show computer).
 */
import type { Smoke, Snap } from './smoke';
import type { Op } from '../../core/show/ops';

async function run({ host, check, until, page, log }: Pick<Smoke, 'host' | 'check' | 'until' | 'page' | 'log'>) {
  const snap = () => host.snapshot() as Snap;
  const ms = (fn: () => unknown, n = 1) => { const a = process.hrtime.bigint(); for (let i = 0; i < n; i++) fn(); return Number(process.hrtime.bigint() - a) / 1e6 / n; };
  const N = 2000;
  host.cmd({ op: 'panic', hard: true });
  host.cmd({ op: 'mode', mode: 'edit' });
  host.openUntitled();
  await until(() => snap().show.untitled && snap().rows.length === 0, 4000);
  const ops: Op[] = [];
  for (let i = 1; i <= N; i++) {
    if (i % 10 === 0) ops.push({ op: 'cue.add', cue: { type: 'group', number: `G${i}`, name: `Scene ${i}`, children: [{ type: 'memo', name: 'in' }, { type: 'wait', duration: 0.2 }] } });
    else ops.push({ op: 'cue.add', cue: { type: 'memo', number: String(i), name: `Cue ${i}`, notes: 'A line of notes, as a stage manager writes one.' } });
  }
  const added = ms(() => host.cmd({ op: 'edit', ops, label: 'a long show' }));
  check(`a show of ${N} cues is made in one edit`, snap().rows.length >= N, snap().rows.length);
  const look = ms(() => host.snapshot(), 5);
  const edit = ms(() => host.cmd({ op: 'edit', ops: [{ op: 'cue.set', id: '#7', props: { name: `Cue 7, ${Math.random()}` } }], label: 'rename' }), 5);
  host.cmd({ op: 'jump', number: '1' });
  const before = snap().engine.playhead;
  const go = ms(() => host.cmd({ op: 'go' }));
  const moved = snap().engine.playhead !== before;
  const t0 = Date.now();
  const drawn = await until(() => page<boolean>(`document.body.textContent.includes('Cue 3')`), 8000);
  const draw = Date.now() - t0;
  const t1 = Date.now();
  await page<number>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
  const frame = Date.now() - t1;
  log(`[big] ${N} cues: added in ${added.toFixed(0)} ms; the state for the windows ${look.toFixed(1)} ms; one edit ${edit.toFixed(1)} ms; a GO ${go.toFixed(2)} ms; two frames of the window ${frame} ms`);
  check('…the state the windows are sent is made in well under a tenth of a second', look < 100, look);
  check('…one edit is taken in well under a quarter of a second', edit < 250, edit);
  check('…a GO is taken in under twenty milliseconds, and moves the playhead', go < 20 && moved, [go, moved]);
  check('…and the window draws it and still answers', drawn && frame < 3000, [draw, frame]);
  host.cmd({ op: 'panic', hard: true });
  host.openUntitled();
  await until(() => snap().show.untitled && snap().rows.length === 0, 6000);
}

export { run };
