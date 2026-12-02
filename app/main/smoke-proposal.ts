/**
 * A proposal in the cue list (core/show/take.ts, app/renderer/CueList.ts): run by smoke.ts with the rig's parts.
 * Checked here: a waiting proposal shows above the list and where each of its changes happens (a line under a cue it
 * changes, a row where a cue it adds would land, nothing that counts as a cue of the show), a step to its changes,
 * one change accepted from its row (one undo step; the rest still waits), one turned down from its line (the show
 * untouched; nothing is left of the proposal), and Show mode keeping Accept off.
 */
import type { Smoke, Snap } from './smoke';

async function run({ host, check, until, page, shot: take }: Pick<Smoke, 'host' | 'check' | 'until' | 'page' | 'shot'>) {
  const shot = async (name: string) => { try { if (take) await take(name); } catch { /* no picture */ } };
  const snap = () => host.snapshot() as Snap;
  const count = (sel: string) => page<number>(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
  const click = (sel: string) => page<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);

  host.cmd({ op: 'mode', mode: 'edit' });
  const d = host.document;
  if (d.proposal) d.reject();
  // two cues of the list on screen, side by side at the top
  const list = d.doc.lists[0];
  const [a, b] = list.cues.filter((c) => c.type !== 'group');
  if (!a || !b) { check('a proposal in the list: the show has two cues to propose changes to', false); return; }
  const nameA = a.name || '';
  d.propose([
    { op: 'cue.set', id: a.id, props: { name: 'Proposed name' } },
    { op: 'cue.add', after: b.id, cue: { type: 'memo', number: 'P1', name: 'Proposed memo' } },
  ], { summary: 'Rename one, add a memo' });
  const cues = snap().rows.length;

  check('a waiting proposal has its bar above the list, with Accept all and a step to each change',
    await until(async () => (await count('[data-proposal-bar]')) === 1 && (await count('[data-proposal-next]')) === 1 && (await count('[data-proposal-accept]')) === 1, 3000));
  check('…a line under the cue it renames, saying old → new, with its own Reject and Accept',
    await until(async () => page<boolean>(`(() => { const l = document.querySelector('.list tr.pdiff'); return !!l && /Proposed name/.test(l.innerText) && !!l.querySelector('[data-change-accept]') && !!l.querySelector('[data-change-reject]'); })()`), 3000));
  check('…the memo it adds is a row where it would land, right after the cue before it, and not one of the show’s rows',
    await page<boolean>(`(() => { const g = document.querySelector('.list tr.ghost'); if (!g || !/Proposed memo/.test(g.innerText) || g.hasAttribute('data-cue')) return false; let p = g.previousElementSibling; while (p && !p.hasAttribute('data-cue')) p = p.previousElementSibling; return !!p && p.getAttribute('data-cue') === ${JSON.stringify(b.id)}; })()`)
      && snap().rows.length === cues);
  await shot('proposal-in-list');
  await click('[data-proposal-next]');
  check('› goes to a change in the list', await until(() => page<boolean>(`!!document.querySelector('.list .pfocus')`), 2000));

  host.cmd({ op: 'mode', mode: 'show' });
  check('in Show mode a change cannot be accepted from the list', await until(() => page<boolean>(`[...document.querySelectorAll('.list [data-change-accept], [data-proposal-accept]')].every((b) => b.disabled)`), 3000));
  host.cmd({ op: 'mode', mode: 'edit' });
  await until(() => page<boolean>(`!document.querySelector('.list tr.ghost [data-change-accept]').disabled`), 3000);

  await click('.list tr.ghost [data-change-accept]');
  const memo = () => host.document.doc.lists[0].cues.find((c) => c.name === 'Proposed memo');
  check('Accept on the added row lands that cue alone; the rename still waits',
    await until(() => !!memo() && !!host.document.proposal && host.document.proposal.changes.length === 1, 3000)
      && (host.document.doc.lists[0].cues.find((c) => c.id === a.id)!.name || '') === nameA, snap().proposal);
  check('…where the proposal put it', (() => { const cs = host.document.doc.lists[0].cues; return cs.indexOf(memo()!) === cs.findIndex((c) => c.id === b.id) + 1; })());
  check('…and the row is now the show’s own', await until(async () => (await count('.list tr.ghost')) === 0 && (await count('.list tr.pdiff')) === 1, 3000));

  await click('.list tr.pdiff [data-change-reject]');
  check('Reject on the rename’s line turns it down: the cue keeps its name, and nothing is left of the proposal',
    await until(() => !host.document.proposal, 3000) && (host.document.doc.lists[0].cues.find((c) => c.id === a.id)!.name || '') === nameA);
  check('…the bar and the lines are gone', await until(async () => (await count('[data-proposal-bar]')) === 0 && (await count('.list [data-change]')) === 0, 3000));

  host.document.undo();
  check('the change accepted from the list was one undo step', !host.document.doc.lists[0].cues.some((c) => c.name === 'Proposed memo'));
}

export { run };
