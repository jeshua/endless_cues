/**
 * The agent door (docs/agents.md), through the host as the bridge reaches it (no port is opened here: smoke.ts runs
 * with none): shut until the person lets agents in; the state; a proposal made and turned down; GO and Panic in Edit
 * mode, refused in Show mode; and show.json changed outside the app arriving as a proposal, with the window's own
 * unsaved change kept.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Smoke } from './smoke';

type Api = { code: number; body: any };

async function run({ host, check, until, page, sleep }: Pick<Smoke, 'host' | 'check' | 'until' | 'page' | 'sleep'>) {
  const api = (method: string, url: string, body?: Record<string, unknown>) => host.agentApi(method, url, body || {}, 'smoke agent') as Promise<Api>;
  const agents = async (on: boolean) => { await page(`window.ec.app({ op: 'assistant-config', config: { agents: ${on} } })`); };
  host.cmd({ op: 'mode', mode: 'edit' });
  if (host.document.proposal) host.document.reject();

  await agents(false);
  const shut = await api('GET', '/api/state');
  check('the agent door is shut until the person lets agents in, and says how to', shut.code === 403 && /Let coding agents/.test(shut.body.error), shut);
  await agents(true);

  const index = await api('GET', '/api');
  check('GET /api lists its routes and the controls, and where the guide is', index.code === 200 && index.body.routes.some((r: { path: string }) => r.path === '/api/state') && !!index.body.control.go && /docs\/agents\.md/.test(index.body.docs), index.body);
  const st = await api('GET', '/api/state');
  check('GET /api/state: the mode, the cue standing by, what is playing, the show', st.code === 200 && st.body.mode === 'edit' && Array.isArray(st.body.playing) && 'standingBy' in st.body && typeof st.body.show.title === 'string', st.body);

  // a proposal, as from outside: waiting for review (Apply at once is off), then turned down
  const first = host.document.doc.lists[0].cues.find((c) => c.type !== 'group')!;
  const was = first.name || '';
  const prop = await api('POST', '/api/propose', { ops: [{ op: 'cue.set', id: first.id, props: { name: 'Named by an agent' } }], summary: 'rename one' });
  check('POST /api/propose stages a proposal for the person; the show is not changed', prop.code === 200 && !!prop.body.proposal && !prop.body.applied && (host.document.doc.lists[0].cues.find((c) => c.id === first.id)!.name || '') === was, prop.body);
  check('…and the window shows it, with the agent’s name', await until(() => page<boolean>(`!!document.querySelector('[data-proposal-bar]')`), 3000));
  const bad = await api('POST', '/api/propose', { ops: [{ op: 'cue.set', id: 'no-such-cue', props: { name: 'x' } }] });
  check('…a proposal that does not fit is refused with the reason', bad.code === 422 && /no cue/.test(bad.body.error), bad);
  const checked = await api('POST', '/api/check', { ops: [{ op: 'cue.add', cue: { type: 'fade', number: 'AG1' } }] });
  check('POST /api/check with operations: what they would break, before anything is proposed', checked.code === 200 && /target/i.test(checked.body.text) && host.document.proposal!.id === prop.body.proposal, checked.body);
  await api('POST', '/api/reject', {});
  check('POST /api/reject turns it down', !host.document.proposal);

  // the transport, in Edit mode
  host.cmd({ op: 'playhead', id: host.document.doc.lists[0].cues[0].id });
  const go = await api('POST', '/api/control', { op: 'go' });
  check('POST /api/control go: the cue standing by goes, and the show log says who', go.code === 200 && await until(async () => (await api('GET', '/api/state')).body.playing.length > 0, 3000)
    && (await api('GET', '/api/log?since=0')).body.lines.some((l: { text: string }) => /smoke agent: go/.test(l.text)), (await api('GET', '/api/state')).body.playing);
  const stopAll = await api('POST', '/api/control', { op: 'stop' });
  check('…stop with no cue named stops everything', stopAll.code === 200 && await until(async () => (await api('GET', '/api/state')).body.playing.length === 0, 4000));
  const nope = await api('POST', '/api/control', { op: 'format-disk' });
  check('…a control it does not have is refused, naming the ones it has', nope.code === 409 && /go, stop/.test(nope.body.error), nope.body);

  host.cmd({ op: 'mode', mode: 'show' });
  const locked = await api('POST', '/api/control', { op: 'go' });
  const lockedEdit = await api('POST', '/api/propose', { ops: [{ op: 'cue.set', id: first.id, props: { name: 'x' } }] });
  check('in Show mode an agent can read but not run the show or change it', locked.code === 409 && /only a person/.test(locked.body.error) && lockedEdit.code === 409 && (await api('GET', '/api/state')).body.mode === 'show', [locked.body, lockedEdit.body]);
  host.cmd({ op: 'mode', mode: 'edit' });
  host.cmd({ op: 'panic', hard: true });

  // show.json changed outside the app, while the window has an unsaved change of its own
  const dir = host.document.showDir;
  if (dir) {
    host.cmd({ op: 'save', note: 'before an outside edit' });
    await sleep(400);
    const second = host.document.doc.lists[0].cues.filter((c) => c.type !== 'group')[1] || first;
    host.document.edit([{ op: 'cue.set', id: second.id, props: { notes: 'typed in the window' } }], { label: 'a note' });
    const file = path.join(dir, 'show.json');
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    const walk = (cues: { id: string; name?: string; children?: unknown[] }[]) => { for (const c of cues) { if (c.id === first.id) c.name = 'Renamed in an editor'; if (c.children) walk(c.children as typeof cues); } };
    for (const l of disk.lists) walk(l.cues);
    fs.writeFileSync(file, JSON.stringify(disk, null, 2));
    const came = await until(() => !!host.document.proposal && host.document.proposal.author === 'outside', 5000);
    check('show.json changed outside the app arrives as a proposal, of what changed outside only', came && host.document.proposal!.changes.length === 1 && /Renamed in an editor/.test(JSON.stringify(host.document.proposal!.changes)), host.document.proposal && host.document.proposal.summary);
    if (came) {
      host.cmd({ op: 'accept', id: host.document.proposal!.id });
      const now = host.document.doc.lists[0].cues;
      check('…accepted, the rename is in, and the window’s own unsaved note is kept', now.find((c) => c.id === first.id)!.name === 'Renamed in an editor' && now.find((c) => c.id === second.id)!.notes === 'typed in the window');
      host.document.undo();
    }
    host.document.undo();
    host.cmd({ op: 'save', note: 'put back after the outside edit' });
    await sleep(500);
    check('…and the app’s own save, read back, is not taken for a change from outside', !host.document.proposal || host.document.proposal.author !== 'outside');
  }
  if (host.document.proposal) host.document.reject();
  await agents(false);
}

export { run };
