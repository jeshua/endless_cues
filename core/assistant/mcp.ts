/**
 * Endless Cues as a tool for other agents: an MCP server, and the bridge to a running app.
 *
 * Claude Code, Codex and anything else that speaks the Model Context Protocol can be given the
 * same tools the built-in assistant has (tools.ts): read and search the show, list its folder and
 * read a script in it, edit a private draft (cues, settings, devices), check it, dry-run it on the
 * real engine, see the Rig and the monitor, ask a device whether it is there, and hand the result
 * over as one change. Nothing else: no playing the show, no saving it, no command to a device.
 * (With a show folder alone there is no rig to ask: those tools say so.)
 *
 *   ec-mcp                       talk to the Endless Cues app that is running on this computer:
 *                                the agent works on whatever show is open, and its change appears
 *                                in the app for review like the built-in assistant's
 *   ec-mcp --show My.ecshow      work on a show folder directly (the app need not be running):
 *                                an accepted change is left as UNSAVED changes, waiting and marked
 *                                the next time the show is opened; --save writes and versions it
 *
 * This file is three small things, none of which needs Electron:
 *   serve(io, backend)     the MCP server: JSON-RPC 2.0, one JSON message per line, over stdio
 *   fileBackend(showDir)   tool calls answered from a show folder
 *   bridge                 createBridge(): the local door the app opens for agents (HTTP on
 *                          127.0.0.1, a random port, a token in a file only this user can read);
 *                          appBackend(): the client for it
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { TOOLS, SYSTEM, reference, execute } from './tools';
import type { Tool, ToolContext, ToolInput, ToolResult } from './tools';

/** Where tool calls are answered: a show folder, or the running app. `live`: the running app, to an agent from
 *  outside it, which also has LIVE_TOOLS (the app's own assistant never does: it is started with `own`). */
export interface Backend { describe: string; call(name: string, input: ToolInput): Promise<ToolResult>; live?: boolean }

/**
 * The show as it plays, for an agent outside the app (docs/agents.md): what is playing, a hand on the transport in Edit
 * mode, and the show log. The built-in assistant has none of these: it never plays a show.
 */
const LIVE_TOOLS: Tool[] = [
  { name: 'live_state', description: 'The show as it is playing right now: Edit or Show mode, the cue standing by, every cue playing (elapsed and total seconds, paused or not), unsaved changes, a change waiting for review, the Rig\'s summary.', input_schema: { type: 'object', properties: {} } },
  { name: 'control', description: 'Run the show, as a person at the window would. Refused in Show mode (only a person runs a performance). ops: go (the cue standing by); playhead {id|number} (stand by on it); jump {number} (a cue or a section by number or name); start {id|number} (that cue and what continues from it); stop / pause / resume {id|number} (one cue, or everything with neither; stop with fade: true fades it out first); load {secs, id?} (Load to Time); fadeall {secs}; panic; reset; level {id, db} (a playing cue, this playing only); bus {name, db} and master {db} (faders, not kept in the show). Read live_state after, to see what happened.',
    input_schema: { type: 'object', properties: { op: { type: 'string', enum: ['go', 'playhead', 'jump', 'start', 'stop', 'pause', 'resume', 'load', 'fadeall', 'panic', 'reset', 'level', 'bus', 'master'] }, id: { type: 'string' }, number: { type: 'string' }, secs: { type: 'number' }, db: { type: 'number' }, name: { type: 'string' }, fade: { type: 'boolean' } }, required: ['op'] } },
  { name: 'show_log', description: 'The show log: every GO and what it started, each cue starting, stopping and fading and what set it off, ignored GOs, problems, mode changes and saves. since: the last line number you have (0: the newest 500).', input_schema: { type: 'object', properties: { since: { type: 'number' } } } },
];
/** A JSON-RPC message, as it arrives. */
interface Request { id?: string | number | null; method?: string; params?: { protocolVersion?: unknown; name?: string; arguments?: ToolInput } }

const PROTOCOL = '2025-06-18';

/** What an agent that was not written for Endless Cues needs to know: sent as the server's instructions (the brief
 *  reference; the read_reference tool has the rest). The app's own Claude Code and Codex turns are given these as
 *  their system prompt already, so their server is started with --no-instructions and sends none: twice would be
 *  the largest part of every request sent twice. */
const INSTRUCTIONS = `${SYSTEM.replace(/^You are the assistant inside Endless Cues/, 'These tools let you work on a show in Endless Cues')}\n\n${reference()}`;

// ── the MCP server ───────────────────────────────────────────────────────

/** Serve MCP on a pair of streams. `backend.call(name, input)` → { content, is_error }. Resolves when input ends. */
function serve({ input, output, backend, version = '0', log = () => {}, instructions = INSTRUCTIONS }: {
  input: NodeJS.ReadableStream; output: NodeJS.WritableStream; backend: Backend; version?: string; log?: (line: string) => void; instructions?: string | null;
}): Promise<void> {
  const send = (msg: Record<string, unknown>) => output.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const handle = async (req: Request) => {
    const { id, method, params = {} } = req;
    const isRequest = id !== undefined && id !== null;
    try {
      switch (method) {
        case 'initialize':
          return send({ id, result: { protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL, capabilities: { tools: {} },
                                      serverInfo: { name: 'endless-cues', title: 'Endless Cues', version }, ...(instructions ? { instructions } : {}) } });
        case 'ping': return send({ id, result: {} });
        case 'tools/list':
          return send({ id, result: { tools: [...TOOLS, ...(backend.live ? LIVE_TOOLS : [])].map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) } });
        case 'tools/call': {
          if (![...TOOLS, ...(backend.live ? LIVE_TOOLS : [])].some((t) => t.name === params.name)) return send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
          const r = await backend.call(params.name!, params.arguments || {});
          return send({ id, result: { content: [{ type: 'text', text: String(r.content) }], isError: !!r.is_error } });
        }
        default:
          if (isRequest) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });   // (notifications are simply taken)
      }
    } catch (e) {
      const err = e as Error;
      log(`${method}: ${err.stack || err}`);
      if (isRequest) send({ id, error: { code: -32603, message: err.message } });
    }
  };
  return new Promise((resolve) => {
    let held = '';
    let chain: Promise<unknown> = Promise.resolve();
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      held += chunk;
      let nl;
      while ((nl = held.indexOf('\n')) >= 0) {
        const line = held.slice(0, nl).trim(); held = held.slice(nl + 1);
        if (!line) continue;
        let msg: Request; try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
        chain = chain.then(() => handle(msg));      // in order: an edit and the check after it must not race
      }
    });
    input.on('end', () => chain.then(() => resolve()));
  });
}

// ── a show folder, with no app ───────────────────────────────────────────

function fileBackend(showDir: string, { save = false } = {}): Backend {
  const { ShowDocument } = require('../show/document') as typeof import('../show/document');
  const { wavInfo } = require('../engine/waveform') as typeof import('../engine/waveform');
  const show = require('../show/show') as typeof import('../show/show');
  if (!fs.existsSync(path.join(showDir, 'show.json'))) throw new Error(`${showDir} is not a show (it has no show.json)`);
  const document = ShowDocument.open(showDir);
  // enough of an engine for the outline and the dry run: how long each sound is
  const durations = new Map<string, number>();
  show.walk(document.doc, (c) => { if (c.type === 'audio' && c.file && !durations.has(c.file)) { const info = wavInfo(document.resolveFile(c.file)); if (info) durations.set(c.file, Math.round(info.seconds * 100) / 100); } });
  // (no `rig`: with no app there is nothing to ask and no monitor; the folder, the script and the kit need none)
  const ctx: ToolContext = { document, engine: { durations, running: new Map(), playhead: null }, draft: null, files: new Map() };
  return {
    describe: `the show folder ${showDir}`,
    async call(name, input) {
      const r = await execute(name, input, ctx);
      if (!r.proposal) return r;
      // with no app there is nobody to review a proposal in a window: it lands as unsaved changes (marked, and
      // one Revert away, the next time the show is opened), or is saved outright when asked to be
      const summary = document.proposal!.summary;
      const done = document.accept(r.proposal);
      ctx.draft = null; ctx.files = new Map();
      // (a proposal of files alone changes no cue: the files are in the folder now, and that is the whole of it)
      const wrote = done.files && done.files.length ? ` Written into the show folder: ${done.files.join(', ')}.` : '';
      if (!done.changed) return { content: `Done: “${summary}”.${wrote}` };
      if (save) { const v = document.save({ note: summary })!; return { content: `Saved to ${path.join(showDir, 'show.json')} as version ${v.id}: ${v.note}${wrote}` }; }
      return { content: `Done: “${summary}”.${wrote} The changes are waiting as UNSAVED changes on this show. When it is next opened in Endless Cues they are there, each one marked; Save keeps them and Revert discards them. (show.json itself has not been modified.)` };
    },
  };
}

// ── the bridge to a running app ──────────────────────────────────────────

/** Where the app says how to reach it: in its settings folder, readable by this user only. */
function bridgeFile() {
  // (a test session's own door, so that it is never the one a person's running app has open)
  if (process.env.EC_BRIDGE_FILE) return process.env.EC_BRIDGE_FILE;
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
  return path.join(base, 'EndlessCues', 'agent-bridge.json');
}

/**
 * The app's side. `call(session, name, input)` runs a tool; each agent session has its own draft.
 * Listens on 127.0.0.1 only, on a port the OS picks, and refuses anything without the token.
 */
function createBridge({ call, api, events, file = bridgeFile(), log = () => {} }: {
  call: (session: string, name: string, input: ToolInput, client: string) => ToolResult | Promise<ToolResult>; file?: string; log?: (line: string) => void;
  /** The agent API (`/api/…`, docs/agents.md): `{ code, body }` for a request. */
  api?: (method: string, url: string, body: Record<string, unknown>, client: string) => Promise<{ code: number; body: unknown }>;
  /** `GET /api/events`: send(event, data) as things happen; returns the way to stop. */
  events?: (send: (event: string, data: unknown) => void) => (() => void);
}) {
  const token = crypto.randomBytes(18).toString('hex');
  let server: http.Server | null = null;
  return {
    start() {
      return new Promise<{ port: number; token: string }>((resolve, reject) => {
        const s = server = http.createServer((req, res) => {
          const done = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
          // (the token as the MCP client sends it, or as any HTTP client would: Authorization: Bearer …)
          const given = req.headers['x-ec-token'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
          if (given !== token) return done(403, { error: 'no: the token is in the bridge file (docs/agents.md)' });
          // (a page in a browser on this computer is not an agent: a request it could make carries an Origin)
          if (req.headers.origin) return done(403, { error: 'no requests from web pages' });
          if (req.method === 'GET' && req.url === '/hello') return done(200, { ok: true, api: !!api });
          const client = String(req.headers['x-ec-client'] || 'an agent').slice(0, 60);
          if (req.url && /^\/api(\/|$|\?)/.test(req.url) && api) {
            if (req.method === 'GET' && /^\/api\/events(\?|$)/.test(req.url) && events) {
              res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
              const stop = events((event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
              const beat = setInterval(() => res.write(': still here\n\n'), 15000);
              req.on('close', () => { stop(); clearInterval(beat); });
              return undefined;
            }
            let raw = '';
            req.on('data', (d) => { raw += d; if (raw.length > 4 << 20) req.destroy(); });
            req.on('end', async () => {
              let body: Record<string, unknown> = {};
              if (raw.trim()) { try { body = JSON.parse(raw); } catch { return done(400, { error: 'the body is not JSON' }); } }
              try { const r = await api(req.method || 'GET', req.url!, body, client); done(r.code, r.body); }
              catch (e) { const err = e as Error; log(`api ${req.url} failed: ${err.stack || err}`); done(500, { error: err.message }); }
            });
            return undefined;
          }
          if (req.method !== 'POST' || req.url !== '/tool') return done(404, { error: 'not found' });
          let body = '';
          req.on('data', (d) => { body += d; if (body.length > 4 << 20) req.destroy(); });
          req.on('end', async () => {
            try { const m = JSON.parse(body); done(200, await call(String(m.session || 'agent'), String(m.name), m.input || {}, String(m.client || 'an agent'))); }
            catch (e) { const err = e as Error; log(`tool call failed: ${err.stack || err}`); done(200, { content: `Failed: ${err.message}`, is_error: true }); }
          });
        });
        s.on('error', reject);
        s.listen(0, '127.0.0.1', () => {
          const port = (s.address() as import('net').AddressInfo).port;
          try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 }); } catch (err) { log(`could not write ${file}: ${(err as Error).message}`); }
          resolve({ port, token });
          log(`agent door on 127.0.0.1:${port} (the token is in ${file})`);
        });
      });
    },
    stop() { try { server && server.close(); } catch { /* closed */ } server = null; try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j.token === token) fs.unlinkSync(file); } catch { /* not ours, or gone */ } },
    get running() { return !!server; },
  };
}

/** The agent's side: tool calls forwarded to the app. Null when no app is offering a bridge. */
async function appBackend({ file = bridgeFile(), session = crypto.randomBytes(4).toString('hex'), client = 'an agent', own = false } = {}): Promise<Backend | null> {
  let info: { port: number; token: string }; try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const post = <T>(pathname: string, body?: object) => new Promise<T>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: pathname, method: body ? 'POST' : 'GET', headers: { 'x-ec-token': info.token, 'x-ec-client': client, 'content-type': 'application/json' }, timeout: 60000 }, (res) => {
      let text = ''; res.on('data', (d) => { text += d; }); res.on('end', () => { try { resolve(JSON.parse(text)); } catch (err) { reject(err); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('the app did not answer')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
  let hi: { ok?: boolean; api?: boolean } | null;
  try { hi = await post<{ ok?: boolean; api?: boolean } | null>('/hello'); if (!hi || !hi.ok) return null; } catch { return null; }
  const gone = (err: Error): ToolResult => ({ content: `Endless Cues is not answering (${err.message}). Is the app still open, with agents allowed in Settings ▸ Assistant?`, is_error: true });
  // the live tools are the API's (and answer what it answers: refused, in words, when agents are not let in)
  const viaApi = async (pathname: string, body?: object): Promise<ToolResult> => {
    const r = await post<{ error?: string } & Record<string, unknown>>(pathname, body);
    return r && r.error ? { content: r.error, is_error: true } : { content: JSON.stringify(r, null, 1) };
  };
  return {
    describe: 'the show open in Endless Cues',
    live: !own && !!hi.api,
    call: (name, input) => {
      if (!own && name === 'live_state') return viaApi('/api/state').catch(gone);
      if (!own && name === 'control') return viaApi('/api/control', input).catch(gone);
      if (!own && name === 'show_log') return viaApi(`/api/log?since=${Number((input as { since?: number }).since) || 0}`).catch(gone);
      return post<ToolResult>('/tool', { session, name, input, client }).catch(gone);
    },
  };
}

/** Whether this computer lets agents from outside work on the show (Settings ▸ Assistant ▸ "Let coding agents work on
 *  the show"): the agent API, running the show in Edit mode, and show.json watched for changes made outside. Off on a
 *  computer that has said nothing (docs/specs/00-defaults.md). */
const agentsLetIn = (config: { assistant?: { agents?: unknown } | null } | null | undefined) => !!(config && config.assistant && config.assistant.agents);

export { serve, fileBackend, createBridge, appBackend, bridgeFile, agentsLetIn, INSTRUCTIONS, PROTOCOL, LIVE_TOOLS };
