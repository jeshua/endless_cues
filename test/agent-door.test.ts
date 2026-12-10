import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { createBridge, appBackend, serve, LIVE_TOOLS } from '../core/assistant/mcp';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ec-door-')), 'agent-bridge.json');
/** One request to the door: status and parsed body (or the raw text of an event stream, read for `ms`). */
function request(port: number, pathname: string, { token = '', method = 'GET', body, headers = {}, ms = 0 }: { token?: string; method?: string; body?: unknown; headers?: Record<string, string>; ms?: number } = {}) {
  return new Promise<{ code: number; body: any; text: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      const end = () => { let b; try { b = JSON.parse(text); } catch { b = null; } resolve({ code: res.statusCode || 0, body: b, text }); };
      if (ms) setTimeout(() => { req.destroy(); end(); }, ms); else res.on('end', end);
    });
    req.on('error', (e) => (ms ? undefined : reject(e)));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('the agent door: the token, no web pages, the API routed, events streamed', async () => {
  const file = tmpFile();
  const seen: string[] = [];
  const door = createBridge({
    file,
    call: async () => ({ content: 'a tool' }),
    api: async (method, url, body, client) => { seen.push(`${method} ${url} ${client} ${JSON.stringify(body)}`); return url === '/api/state' ? { code: 200, body: { mode: 'edit' } } : { code: 409, body: { error: 'Show mode: only a person runs the show.' } }; },
    events: (send) => { send('state', { mode: 'edit' }); const t = setTimeout(() => send('log', { n: 1, text: 'GO 1' }), 30); return () => clearTimeout(t); },
  });
  const { port, token } = await door.start();
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(info.port, port, 'the door says where it is in its file');
    assert.equal((await request(port, '/api/state')).code, 403, 'no token, no answer');
    assert.equal((await request(port, '/api/state', { token, headers: { origin: 'https://example.com' } })).code, 403, 'a web page cannot reach it');
    const st = await request(port, '/api/state', { token, headers: { 'x-ec-client': 'my script' } });
    assert.deepEqual([st.code, st.body], [200, { mode: 'edit' }]);
    const go = await request(port, '/api/control', { token, method: 'POST', body: { op: 'go' } });
    assert.equal(go.code, 409, 'a refusal comes back with its code and its words');
    assert.match(go.body.error, /only a person/);
    assert.ok(seen.some((x) => x === 'GET /api/state my script {}') && seen.some((x) => x.startsWith('POST /api/control an agent {"op":"go"}')), seen.join(' | '));
    assert.equal((await request(port, '/api/control', { token, method: 'POST', body: undefined, headers: {} })).code, 409);
    const ev = await request(port, '/api/events', { token, ms: 150 });
    assert.match(ev.text, /event: state\ndata: \{"mode":"edit"\}/);
    assert.match(ev.text, /event: log\ndata: \{"n":1,"text":"GO 1"\}/);
  } finally { door.stop(); }
  assert.equal(fs.existsSync(file), false, 'closed, the door takes its file away');
});

test('an outside agent over MCP has the live tools; the app’s own assistant does not', async () => {
  const file = tmpFile();
  const door = createBridge({ file, call: async (_s, name) => ({ content: `tool ${name}` }), api: async (_m, url) => ({ code: 200, body: { url } }) });
  await door.start();
  try {
    const list = async (own: boolean) => {
      const backend = (await appBackend({ file, own }))!;
      const input = new PassThrough(), output = new PassThrough();
      let out = '';
      output.on('data', (d) => { out += d; });
      const done = serve({ input, output, backend, instructions: null });
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_state', arguments: {} } }) + '\n');
      input.end();
      await done;
      const msgs = out.trim().split('\n').map((l) => JSON.parse(l));
      return { names: msgs[0].result.tools.map((t: { name: string }) => t.name) as string[], call: msgs[1] };
    };
    const outside = await list(false);
    for (const t of LIVE_TOOLS) assert.ok(outside.names.includes(t.name), t.name);
    assert.match(outside.call.result.content[0].text, /\/api\/state/, 'live_state is the API’s state');
    const own = await list(true);
    assert.ok(!own.names.some((n) => LIVE_TOOLS.some((t) => t.name === n)), 'the built-in assistant never plays a show');
    assert.equal(own.call.error.code, -32602);
  } finally { door.stop(); }
});

test('the edit operations shown in docs/agents.md apply to a show that has those cues', () => {
  const { applyOps } = require('../core/show/ops') as typeof import('../core/show/ops');
  const { build } = require('./helpers') as typeof import('./helpers');
  const md = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agents.md'), 'utf8');
  const block = md.split('## Edit operations')[1].match(/```json\n([\s\S]*?)```/)![1];
  const ops = JSON.parse(block);
  const doc = build(['2', '3', '4.2', '4.5', '7', '9'].map((number) => ({ op: 'cue.add' as const, cue: { type: number === '4.5' ? 'audio' : 'memo', number, ...(number === '4.5' ? { file: 'sea.wav' } : {}) } }))).doc;
  const r = applyOps(doc, ops);
  assert.equal(r.made.length, 2);
  assert.equal(r.doc.settings.audio.masterDb, -3);
});
