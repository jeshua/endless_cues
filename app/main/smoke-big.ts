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
    if (i % 250 === 1) ops.push({ op: 'cue.add', cue: { type: 'section', name: `Part ${(i - 1) / 250 + 1}` } });      // (a heading every 250 cues: taller than a row)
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
  // ── a long list draws only the rows near its window (app/renderer/CueList.ts) ──
  const rowsDrawn = () => page<number>(`document.querySelectorAll('.list tbody tr[data-cue]').length`);
  const inView = (sel: string) => page<boolean>(`(() => { const l = document.querySelector('.list'), r = l && l.querySelector(${JSON.stringify(sel)}); if (!r) return false; const a = l.getBoundingClientRect(), b = r.getBoundingClientRect(); return b.top >= a.top && b.bottom <= a.bottom + 1; })()`);
  const tall = () => page<number>(`document.querySelector('.list table').getBoundingClientRect().height`);
  check('of two thousand cues, only those near the window are drawn', await until(async () => { const n = await rowsDrawn(); return n > 10 && n < 250; }, 4000), await rowsDrawn());
  const height = await tall();
  const heads = 8;       // (the headings made above, each 8 px taller than a row)
  const each = await page<number>(`document.querySelector('.list tbody tr[data-cue]').getBoundingClientRect().height`);
  check('…and the list is as tall as if all of them were (the scroll bar is true)', Math.abs(height - (snap().rows.length * each + heads * 8 + 24)) < 4, [height, each, snap().rows.length, heads]);
  // the playhead sent far down the list: its row is drawn, and in view
  host.cmd({ op: 'jump', number: '1503' });
  check('standing by on a cue far down the list brings its row into view', await until(async () => (await inView('tr.head')) && (await page<boolean>(`/Cue 1503/.test((document.querySelector('.list tr.head') || {}).textContent)`)), 4000), await rowsDrawn());
  check('…with still only the rows near it drawn', (await rowsDrawn()) < 250, await rowsDrawn());
  // scrolled by hand to the very end: the last cue is there
  await page(`(() => { const l = document.querySelector('.list'); l.scrollTop = l.scrollHeight; })()`);
  check('scrolled to the end, the last cue is drawn', await until(() => page<boolean>(`[...document.querySelectorAll('.list tbody tr[data-cue]')].some((r) => /Cue 1999/.test(r.textContent))`), 4000), await rowsDrawn());
  // …and back to the top, by a cue found there
  host.cmd({ op: 'jump', number: '3' });
  check('…and back at the top, the first', await until(async () => (await inView('tr.head')) && (await page<boolean>(`/Cue 3\\b/.test((document.querySelector('.list tr.head') || {}).textContent)`)), 4000));
  // a heading far down, gone to as the section strip goes to it: it is at the top of the list
  const sixth = snap().doc.lists[0].cues.filter((c) => c.type === 'section')[5];
  await page(`(() => { const b = [...document.querySelectorAll('[data-section-strip] button')].find((x) => /Part 6/.test(x.textContent)); if (b) b.click(); return !!b; })()`);
  check('a section far down the list, gone to from the strip, is drawn at the top of the list', await until(() => page<boolean>(`(() => { const l = document.querySelector('.list'), r = l.querySelector('tr[data-section="${sixth.id}"]'); if (!r) return false; const top = r.getBoundingClientRect().top - l.getBoundingClientRect().top; return top >= 0 && top < 80; })()`), 4000));
  // the spacer rows above and below make no columns of their own: with some columns hidden (a show that uses no
  // pre-wait), every part of a row's width is still the row (found by hand: a cue could not be picked up by its name)
  const hit = await page<{ hidden: number; rows: number; misses: number }>(`(() => { const l = document.querySelector('.list'), b = l.getBoundingClientRect();
    const rs = [...l.querySelectorAll('tbody tr[data-cue]')].filter((r) => { const q = r.getBoundingClientRect(); return q.top > b.top + 40 && q.bottom < b.bottom - 10; });
    let misses = 0; for (const r of rs) { const q = r.getBoundingClientRect(); for (const f of [0.1, 0.35, 0.6, 0.85, 0.97]) { const e = document.elementFromPoint(b.left + (l.clientWidth - 2) * f, (q.top + q.bottom) / 2); if (!e || e.closest('tr') !== r) misses++; } }
    return { hidden: ['no-target', 'no-pre', 'no-dur', 'no-post'].filter((k) => l.classList.contains(k)).length, rows: rs.length, misses }; })()`);
  check('in a long list with columns hidden, a row is the whole width of the list (it can be picked up anywhere along it)', hit.hidden > 0 && hit.rows > 0 && hit.misses === 0, hit);
  // an edit far from the window changes the show and not what is drawn
  const frames = async () => { const t = Date.now(); await page<number>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`); return Date.now() - t; };
  host.cmd({ op: 'edit', ops: [{ op: 'cue.set', id: '#1700', props: { name: 'Renamed, off screen' } }], label: 'rename' });
  const after = await frames();
  log(`[big] windowed: ${await rowsDrawn()} rows drawn of ${snap().rows.length}; two frames after an edit ${after} ms`);
  // zoomed out, the whole show is on screen: every row is drawn; and back
  await page(`document.querySelector('[data-list-zoom]').click()`);
  check('zoomed out, the whole show is drawn', await until(async () => (await rowsDrawn()) >= 1800, 6000), await rowsDrawn());
  await page(`document.querySelector('[data-list-zoom]').click()`);
  check('…and at normal size again, only the rows near the window', await until(async () => (await rowsDrawn()) < 250, 6000), await rowsDrawn());
  check('…the list as tall as before', Math.abs((await tall()) - height) < 2, [await tall(), height]);

  host.cmd({ op: 'panic', hard: true });
  host.openUntitled();
  await until(() => snap().show.untitled && snap().rows.length === 0, 6000);
}

export { run };
