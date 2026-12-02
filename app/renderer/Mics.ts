// The mic rig's drawer (core/audio/mics.ts, docs/specs/19-mics.md): one card per microphone, its meters, its voice.
//
// In Edit mode a change here is a change to the show (settings.mics), kept when it is saved. In Show mode the show is
// locked, and a hand on a strip changes the rig as it is now (mics-set), as a Mics cue does, until Reset.
//
// Colour means what it means everywhere: green is signal coming in, red a mute (and a meter near the ceiling),
// yellow a strip a cue or a hand has changed that the show does not hold.
import { html, useState, cmd, edit, cx } from './lib.js';
import type { Command } from './lib.js';
import { TextBox, Info as Tip } from './Inspector.js';
import { RackView } from './SoundDesign.js';
import type { State, CueIndex, Info } from './lib.js';
import type { MicStrip, MicChange, MicVoice } from '../../core/audio/mics';
import type { ChainValue, EqValue } from '../../core/audio/chain';
import { newStrip, voiceIdFor } from '../../core/audio/mics.js';

type Typed = Event & { target: HTMLInputElement };
type Picked = Event & { target: HTMLSelectElement };
/** The rig as the host has it now (host.ts `snapshot`: mics). */
interface MicsNow { live: Record<string, MicChange>; input: { ok: boolean; label: string; channels?: number; detail?: string; missing?: string[] } | null; muted: boolean; meters: Record<string, { in: number; out: number; gr: number }>; voices: { id: string; name: string; help: string }[];
  recording: { started: number; dir: string } | null; replay: { name: string; loop: boolean; strips: string[] } | null; takes: { dir: string; name: string; tracks: number }[];
  /** the native engine's input ring since it was opened (host.ts `MicsCounts`; none on Web Audio) */
  counts?: { dropped: number; repeated: number; dry: number; jumps: number; overflow: number; buffer: number } | null;
  /** the voice being designed (host.ts `designView`), if one is */
  design?: Design | null }
/** The voice designer as the host has it: a draft heard on one mic, not the show's until it is saved. */
interface Design {
  strip: string; base: string; name: string; builtIn: boolean; chain: ChainValue | null; eq: EqValue | null; gain: number; mix: number; ab: 'voice' | 'dry';
  source: 'live' | 'take'; take: { dir: string; name: string; track: string; start: number; end: number; secs: number } | null;
  match: { diff: number; gain: number } | null; diff: number | null; dirty: boolean;
}

const setRig = (path: string, value: unknown, label: string) => edit([{ op: 'show.set', path: `settings.mics.${path}`, value }], label);
/** A meter: −60 … 0 dBFS as a bar, red over −6. */
function Meter({ db, label }: { db: number; label: string }) {
  const w = Math.max(0, Math.min(100, (db + 60) / 60 * 100));
  return html`<div class=${cx('mic-meter', db > -6 && 'hot', db > -50 && 'live')} title=${`${label}: ${db <= -60 ? 'nothing' : `${db} dBFS`}`}><i style=${`width:${w}%`}></i></div>`;
}

function Strip({ st, live, now, s, voices, selected, onSelect, editing, onDesign }: {
  st: MicStrip; live: MicChange | undefined; now: MicsNow; s: State; voices: { id: string; name: string }[]; selected: boolean; onSelect: () => void; editing: boolean; onDesign?: () => void;
}) {
  // what it is now: the show's strip with what cues and hands have changed over it
  const eff = { ...st, ...(live || {}) } as MicStrip;
  const changed = !!live && (['voice', 'mute', 'level', 'mix'] as const).some((k) => live[k] !== undefined && live[k] !== st[k]);
  const m = now.meters[st.id] || { in: -60, out: -60, gr: 0 };
  // (Edit mode: the show; Show mode: the rig as it is now)
  // (Edit mode: the show, and what a cue had changed of that setting let go of, so the show's is what is heard)
  const put = (k: 'voice' | 'mute' | 'level' | 'mix' | 'pan' | 'name' | 'channel' | 'bus' | 'lowCut', v: unknown, label: string) => {
    const now = ['voice', 'mute', 'level', 'mix'].includes(k);
    if (editing || !now) { setRig(`strips.${st.id}.${k}`, v, label); if (now && live && live[k as 'voice' | 'mute' | 'level' | 'mix'] !== undefined) cmd({ op: 'mics-clear', strip: st.id, keys: [k] }); }
    else cmd({ op: 'mics-set', strip: st.id, [k]: v });
  };
  const noInput = !!(now.input && now.input.missing && now.input.missing.includes(st.id));
  const replayed = !!(now.replay && now.replay.strips.includes(st.id));
  const channels = Math.max(16, (now.input && now.input.channels) || 0);
  const muted = eff.mute || now.muted;
  return html`<div class=${cx('mic-strip', selected && 'sel', changed && 'changed', muted && 'muted')} data-mic=${st.id} onClick=${onSelect}>
    <div class="mic-top">
      ${editing ? html`<${TextBox} value=${st.name} onCommit=${(v: string) => { if (v.trim()) put('name', v.trim().slice(0, 40), 'rename a mic'); }} />` : html`<span class="nm">${st.name}</span>`}
      ${noInput ? html`<span class="chip bad" data-mic-no-input title=${`The input gives ${now.input && now.input.channels} channel${now.input && now.input.channels === 1 ? '' : 's'}: this mic has nothing on its channel`}>no input</span>` : null}
      ${replayed ? html`<span class="chip" title="A take is playing into this mic in place of its input">take</span>` : null}
      <select class="mic-ch" title="The input channel this mic is on" disabled=${!editing} value=${String(st.channel)} onChange=${(e: Picked) => put('channel', Number(e.target.value), 'mic channel')}>
        ${Array.from({ length: channels }, (_, i) => html`<option value=${String(i + 1)}>in ${i + 1}</option>`)}</select>
      <button class=${cx('btn small mic-mute', muted && 'danger on')} data-mic-mute title=${now.muted ? 'Every mic is muted (Mute all)' : 'Mute this mic'} onClick=${(e: Event) => { e.stopPropagation(); put('mute', !eff.mute, eff.mute ? 'unmute a mic' : 'mute a mic'); }}>${muted ? 'Muted' : 'Mute'}</button>
    </div>
    <div class="mic-meters"><span class="dim">in</span><${Meter} db=${m.in} label="In" /><span class="dim">out</span><${Meter} db=${m.out} label="To its bus" />
      <span class=${cx('mic-gr mono', m.gr < -1 && 'on')} title="The most the clean-up and the ceiling took off just now">${m.gr < -0.5 ? `${m.gr} dB` : ''}</span></div>
    <div class="mic-row"><label>Voice</label>
      <select data-mic-voice value=${eff.voice} onChange=${(e: Picked) => put('voice', e.target.value, 'mic voice')} title="What this mic sounds like (keys 1–9 with the strip chosen)">
        <option value="">— the mic as it is —</option>
        ${voices.map((v, i) => html`<option value=${v.id}>${i < 9 ? `${i + 1} · ` : ''}${v.name}</option>`)}
        ${eff.voice && !voices.some((v) => v.id === eff.voice) ? html`<option value=${eff.voice}>${eff.voice} (not there)</option>` : null}</select>
      ${editing && onDesign ? html`<button class="btn small" data-mic-design-open title="Design a voice on this mic" onClick=${(e: Event) => { e.stopPropagation(); onDesign(); }}>Design…</button>` : null}</div>
    ${eff.voice ? html`<div class="mic-row"><label>Mix</label><input type="range" min="0" max="100" step="1" value=${Math.round(eff.mix * 100)} onChange=${(e: Typed) => put('mix', Number(e.target.value) / 100, 'mic voice mix')} title="How much of the voice over the mic as it is" /><span class="mono dim">${Math.round(eff.mix * 100)}%</span></div>` : null}
    <div class="mic-row"><label>Level</label><input type="range" min="-60" max="12" step="0.5" value=${eff.level} onChange=${(e: Typed) => put('level', Number(e.target.value), 'mic level')} onDblClick=${() => put('level', 0, 'mic level')} /><span class="mono dim">${eff.level > 0 ? '+' : ''}${eff.level} dB</span></div>
    ${selected && editing ? html`<div class="mic-more">
      <div class="mic-row"><label>Bus</label><select value=${st.bus} onChange=${(e: Picked) => put('bus', e.target.value, 'mic bus')}>${s.doc.settings.audio.buses.map((b) => html`<option value=${b.id}>${b.name}</option>`)}</select></div>
      <div class="mic-row"><label>Pan</label><input type="range" min="-100" max="100" step="1" value=${st.pan} onChange=${(e: Typed) => put('pan', Number(e.target.value), 'mic pan')} onDblClick=${() => put('pan', 0, 'mic pan')} /><span class="mono dim">${st.pan}</span></div>
      <div class="mic-row"><label>Trim</label><input type="range" min="-24" max="24" step="0.5" value=${st.trim} onChange=${(e: Typed) => setRig(`strips.${st.id}.trim`, Number(e.target.value), 'mic trim')} onDblClick=${() => setRig(`strips.${st.id}.trim`, 0, 'mic trim')} title="The performer's own gain into the strip" /><span class="mono dim">${st.trim > 0 ? '+' : ''}${st.trim} dB</span></div>
      <div class="mic-row"><label>Low cut</label><input type="range" min="0" max="400" step="10" value=${st.lowCut} onChange=${(e: Typed) => put('lowCut', Number(e.target.value), 'mic low cut')} onDblClick=${() => put('lowCut', 100, 'mic low cut')} title="Rumble, handling and mains hum (0: off; double-click: 100 Hz)" /><span class="mono dim">${st.lowCut ? `${st.lowCut} Hz` : 'off'}</span></div>
      <div class="mic-row"><label>Clean-up</label>
        ${(['expander', 'deesser', 'comp'] as const).map((k) => html`<button class=${cx('btn small', st.cleanup.on && st.cleanup[k].on && 'on')} disabled=${!st.cleanup.on} title=${{ expander: `Breath and noise between lines, turned down (under ${st.cleanup.expander.threshold} dBFS)`, deesser: `A hard s turned down (over ${st.cleanup.deesser.hz} Hz)`, comp: `Loud lines brought down (over ${st.cleanup.comp.threshold} dBFS, ${st.cleanup.comp.ratio}:1)` }[k]}
          onClick=${() => setRig(`strips.${st.id}.cleanup.${k}.on`, !st.cleanup[k].on, `mic ${k}`)}>${{ expander: 'Exp', deesser: 'De-ess', comp: 'Comp' }[k]}</button>`)}
        <button class=${cx('btn small', !st.cleanup.on && 'standby')} onClick=${() => setRig(`strips.${st.id}.cleanup.on`, !st.cleanup.on, 'mic clean-up')} title="All of the clean-up in or out">${st.cleanup.on ? 'On' : 'Off'}</button></div>
      <div class="mic-row"><span class="grow"></span><button class="btn small danger" onClick=${() => edit([{ op: 'show.set', path: 'settings.mics.strips', value: s.doc.settings.mics.strips.filter((x) => x.id !== st.id) }], `remove ${st.name}`)}>Remove this mic</button></div>
    </div>` : null}
  </div>`;
}

/**
 * The voice designer (docs/specs/19-mics.md "Designing a voice"): one mic heard through a voice as it is made. The rack
 * is the inspector's; each turn goes to the mic at once (the same tools with other numbers glide; another tool
 * crossfades), and none is the show's until Save, which is one edit (voice.add or voice.set). A built-in voice is
 * read-only: saving it makes a copy. The source is the mic's live input or a stretch of a take, round and round.
 */
function Designer({ d, s, info, now, voices, say, ask }: { d: Design; s: State; info: Info; now: MicsNow; voices: { id: string; name: string }[]; say: (text: string, bad?: boolean) => void; ask: (then: () => void, text?: string) => void }) {
  const rig = s.doc.settings.mics;
  const st = rig.strips.find((x) => x.id === d.strip);
  const own = d.base && rig.voices[d.base] ? rig.voices[d.base] : null;
  const [name, setName] = useState('');
  const [take, setTake] = useState('');
  const [renaming, setRenaming] = useState(false);
  const run = async (c: Command) => { const r = await cmd(c); if (r && r.error) say(String(r.error), true); return r; };
  const set = (c: Record<string, unknown>) => run({ op: 'mics-design-set', ...c } as Command);
  const voice = () => ({ name: '', ...(d.chain ? { chain: d.chain } : {}), ...(d.eq ? { eq: d.eq } : {}), ...(d.gain ? { gain: d.gain } : {}) });
  const saveNew = async () => {
    const n = (name.trim() || (d.name ? `${d.name} copy` : '')).slice(0, 40);
    if (!n) { say('Give the new voice a name first.', true); return; }
    const id = voiceIdFor(n, rig.voices);
    const r = await edit([{ op: 'voice.add', id, voice: { ...voice(), name: n } }], `new voice ${n}`);
    if (r && r.error) return;
    await set({ base: id });
    setName('');
    say(`Saved: ${n}.`);
  };
  const update = async () => {
    if (!own) return;
    const r = await edit([{ op: 'voice.set', id: d.base, props: { chain: d.chain || null, eq: d.eq || null, gain: d.gain || null } }], `update voice ${own.name}`);
    if (!(r && r.error)) say(`${own.name} updated.`);
  };
  const remove = () => {
    if (!own) return;
    const users = rig.strips.filter((x) => x.voice === d.base).map((x) => x.name);
    const cues: string[] = [];
    const walk = (list: { id: string; type: string; number?: string; name?: string; mics?: MicChange[]; children?: unknown[] }[]) => { for (const c of list) { if (c.type === 'mics' && (c.mics || []).some((m) => m.voice === d.base)) cues.push(`cue ${c.number || c.name || c.id}`); if (Array.isArray(c.children)) walk(c.children as typeof list); } };
    for (const l of s.doc.lists) walk(l.cues as Parameters<typeof walk>[0]);
    const all = [...users, ...cues];
    const go = async () => { const r = await edit([{ op: 'voice.remove', id: d.base, force: all.length > 0 }], `remove voice ${own.name}`); if (!(r && r.error)) { await set({ base: '' }); say(all.length ? `${own.name} removed: ${all.join(', ')} are heard as they are.` : `${own.name} removed.`); } };
    if (all.length) ask(go, `${own.name} is used by ${all.join(', ')}: they lose it. Delete?`); else go();
  };
  const src = d.take;
  const play = (patch: { take?: string; start?: number; end?: number }) => run({ op: 'mics-design-source', source: 'take', take: patch.take || (src ? src.dir : take || undefined), start: patch.start ?? (src ? src.start : 0), end: patch.end ?? (src ? src.end : 0) });
  const diff = d.diff === null ? null : `${d.diff > 0 ? '+' : ''}${d.diff} dB`;
  return html`<div class="mic-design" data-mic-design>
    <div class="mic-row mic-design-head"><span class="lx-section">Design · ${st ? st.name : d.strip}</span>
      ${d.dirty ? html`<span class="chip standby" data-design-unsaved title="Not kept until you save">Unsaved</span>` : null}
      <span class="grow"></span>
      <button class="btn small" data-design-done onClick=${() => (d.dirty ? ask(() => run({ op: 'mics-design', close: true })) : run({ op: 'mics-design', close: true }))} title="The mic goes back to its own voice">Done</button></div>
    <div class="mic-row"><label>Voice</label>
      <select data-design-voice value=${d.base} title="The voice to start from (1–9)" onChange=${(e: Picked) => { const v = e.target.value; if (d.dirty) ask(() => run({ op: 'mics-design', strip: d.strip, voice: v })); else run({ op: 'mics-design', strip: d.strip, voice: v }); }}>
        <option value="">a new voice</option>${voices.map((v) => html`<option value=${v.id}>${v.name}</option>`)}</select>
      ${d.builtIn ? html`<span class="chip" title="Read-only: save it as a new voice">built in</span>` : null}</div>
    <div class="mic-row"><label>Source</label>
      <span class="seg"><button class=${cx(d.source === 'live' && 'on')} data-design-live onClick=${() => run({ op: 'mics-design-source', source: 'live' })} title="The mic, live">Live</button>
        <button class=${cx(d.source === 'take' && 'on')} data-design-take disabled=${!now.takes.length} onClick=${() => play({})} title="A stretch of a take, looped">Take</button></span></div>
    <div class="mic-row"><label></label>
      <select value=${src ? src.dir : take} disabled=${!now.takes.length} onChange=${(e: Picked) => { setTake(e.target.value); if (d.source === 'take') play({ take: e.target.value, start: 0, end: 0 }); }}>
        ${now.takes.length ? now.takes.map((t) => html`<option value=${t.dir}>${t.name}</option>`) : html`<option value="">no takes yet (Takes ▸ Record)</option>`}</select>
      ${src ? html`<span class="mic-span"><${TextBox} mono value=${String(src.start)} onCommit=${(v: string) => Number.isFinite(Number(v)) && play({ start: Number(v) })} /><span class="dim">to</span><${TextBox} mono value=${String(src.end)} onCommit=${(v: string) => Number.isFinite(Number(v)) && play({ end: Number(v) })} /><span class="dim">of ${src.secs} s</span></span>` : null}
      <${Tip} text="Design against the mic live, or a recorded take (Takes ▸ Record) with nobody on stage: a stretch of it plays into this mic, round and round. The other mics are off meanwhile." /></div>
    ${src ? html`<div class="mic-banner" data-design-banner><b>A take is playing</b> into ${st ? st.name : d.strip}: the mics are off.
      <button class="btn small" onClick=${() => run({ op: 'mics-design-source', source: 'live' })}>Mics on</button></div>` : null}
    <div class="mic-row"><label>Hear</label>
      <span class="seg"><button class=${cx(d.ab === 'voice' && 'on')} data-design-ab="voice" onClick=${() => set({ ab: 'voice' })}>Voice</button><button class=${cx(d.ab === 'dry' && 'on')} data-design-ab="dry" onClick=${() => set({ ab: 'dry' })} title="The mic as it is">Dry</button></span></div>
    <div class="mic-row"><label>Mix</label><input type="range" min="0" max="100" step="1" value=${Math.round(d.mix * 100)} onInput=${(e: Typed) => set({ mix: Number(e.target.value) / 100 })} title="Voice over the dry mic" /><span class="mono dim">${Math.round(d.mix * 100)}%</span></div>
    <div class="mic-row"><label>Gain</label><input type="range" min="-24" max="24" step="0.5" value=${d.gain} data-design-gain onInput=${(e: Typed) => set({ gain: Number(e.target.value) })} onDblClick=${() => set({ gain: 0 })} title="The voice's output (double-click: 0)" /><span class="mono dim">${d.gain > 0 ? '+' : ''}${d.gain} dB</span></div>
    <div class="mic-row"><label></label>
      <button class="btn small" data-design-match disabled=${!d.chain && !d.eq} onClick=${async () => { const r = await run({ op: 'mics-design-match' }); if (r && !r.error) say(`Matched: ${(r as { gain: number }).gain > 0 ? '+' : ''}${(r as { gain: number }).gain} dB.`); }} title="Set the gain so the voice is as loud as the dry mic">Match level</button>
      <span class="mono dim" data-design-diff title="The voice against the dry mic, the last few seconds">${diff !== null ? `${diff} vs dry` : '—'}</span>
      <${Tip} text="Match level measures the voice against the dry mic over the last few seconds of the source and sets its gain, so changing voices never jumps in level. The gain is kept in the voice." /></div>
    <${RackView} id=${`design:${d.strip}:${d.base}`} chain=${d.chain} eq=${d.eq} s=${s} info=${info} saved=${own ? { chain: own.chain || {}, eq: own.eq || {} } : null}
      setChain=${(v: unknown) => set({ chain: v })} setEq=${(v: unknown) => set({ eq: v })} setBoth=${(c: unknown, e: unknown) => set({ chain: c, eq: e })} />
    <div class="mic-row lx-actions">
      ${own ? html`<button class="btn small" data-design-update disabled=${!d.dirty} onClick=${update} title="Every mic and Mics cue with this voice hears it">Update ${own.name}</button>` : null}
      <input type="text" data-design-name placeholder=${d.name ? `${d.name} copy` : 'Name'} value=${name} onInput=${(e: Typed) => setName(e.target.value)} onKeyDown=${(e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') saveNew(); }} />
      <button class="btn small" data-design-save-new onClick=${saveNew} title="A voice of the show's own">Save as new</button>
      <span class="grow"></span>
      ${own && !renaming ? html`<button class="btn ghost small" onClick=${() => setRenaming(true)}>Rename</button>` : null}
      ${own && renaming ? html`<${TextBox} value=${own.name} onCommit=${async (v: string) => { setRenaming(false); if (v.trim() && v.trim() !== own.name) await edit([{ op: 'voice.rename', id: d.base, name: v.trim().slice(0, 40) }], 'rename voice'); }} />` : null}
      ${own ? html`<button class="btn ghost small danger" data-design-delete onClick=${remove}>Delete</button>` : null}
    </div>
  </div>`;
}

export function MicsDrawer({ s, sel, byId, close, say, info }: { s: State; sel: string[]; byId: CueIndex; close: () => void; say: (text: string, bad?: boolean) => void; info: Info | null }) {
  const rig = s.doc.settings.mics;
  const now = (s as State & { mics?: MicsNow }).mics || { live: {}, input: null, muted: false, meters: {}, voices: [] };
  const [chosen, setChosen] = useState<string | null>(null);
  const editing = s.mode !== 'show';
  const own = Object.entries(rig.voices || {}) as [string, MicVoice][];
  const voices = [...now.voices.map((v) => ({ id: v.id, name: v.name })), ...own.map(([id, v]) => ({ id, name: `${v.name} (the show's)` }))];
  const add = () => { const st = newStrip(rig, s.doc.settings.audio.buses); edit([{ op: 'show.set', path: 'settings.mics.strips', value: [...rig.strips, st] }], 'add a mic'); setChosen(st.id); };
  const on = (v: boolean) => edit([{ op: 'show.set', path: 'settings.mics.on', value: v }, ...(v && !rig.strips.length ? [{ op: 'show.set' as const, path: 'settings.mics.strips', value: [newStrip(rig, s.doc.settings.audio.buses)] }] : [])], v ? 'use a mic rig' : 'mic rig off');
  // a voice of the show's own, from a cue's sound design (the Sound design tab is where a voice is made)
  const picked = sel.length === 1 && byId.get(sel[0]) ? byId.get(sel[0])!.cue : null;
  const fromCue = () => {
    if (!picked || (!picked.chain && !picked.eq)) { say('Select a cue with a sound design first: its chain becomes a voice.', true); return; }
    const id = voiceIdFor(String(picked.name || picked.number || 'voice'), rig.voices);
    edit([{ op: 'voice.add', id, voice: { name: String(picked.name || id).slice(0, 40), ...(picked.chain ? { chain: picked.chain } : {}), ...(picked.eq ? { eq: picked.eq } : {}) } }], 'new mic voice');
    say(`A voice “${picked.name || id}” for the mics, from that cue's sound design.`);
  };
  // the designer, and its one question: leaving a draft that is not saved
  const design = now.design || null;
  const [asking, setAsking] = useState<{ then: () => void; text: string } | null>(null);
  const ask = (then: () => void, text = 'The voice is not saved. Leave it?') => setAsking({ then, text });
  const designOn = (strip: string) => { const go = () => cmd({ op: 'mics-design', strip }).then((r) => { if (r && r.error) say(String(r.error), true); }); if (design && design.dirty) ask(go); else go(); };
  const shut = () => { if (design && design.dirty) ask(() => { cmd({ op: 'mics-design', close: true }); close(); }); else { if (design) cmd({ op: 'mics-design', close: true }); close(); } };
  // keys 1–9 choose a voice for the chosen strip, 0 none: only while this drawer has the keyboard (never Space, never GO)
  const keyed = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    const chosenNow = design ? design.strip : chosen;
    if (!chosenNow || t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey || !/^[0-9]$/.test(e.key)) return;
    e.preventDefault(); e.stopPropagation();
    const i = Number(e.key), v = i === 0 ? '' : (voices[i - 1] || { id: null }).id;
    if (v === null) return;
    // (while a voice is designed: that voice into the designer, asked first when the draft is unsaved)
    if (design) { const go = () => cmd({ op: 'mics-design', strip: design.strip, voice: v }); if (design.dirty) ask(go); else go(); return; }
    if (editing) setRig(`strips.${chosenNow}.voice`, v, 'mic voice'); else cmd({ op: 'mics-set', strip: chosenNow, voice: v });
  };
  const inp = now.input;
  const [take, setTake] = useState('');
  const rec = now.recording, rep = now.replay;
  const run = async (c: Command) => { const r = await cmd(c); if (r && r.error) say(String(r.error), true); };
  const inputs = ((s.mixer as { inputs?: unknown[] }).inputs || []).map(String);
  const status = !rig.on ? 'off' : !rig.strips.length ? 'no mics' : !inp ? 'opening…' : inp.ok ? `${inp.label}${inp.channels ? ` · ${inp.channels} in` : ''}` : `not open: ${inp.detail || ''}`;
  return html`<div class="drawer-pane mics" tabIndex=${0} onKeyDown=${keyed} data-mics>
    <div class="drawer-head"><span>Mics</span>
      ${rig.on ? html`<span class=${cx('chip', inp && !inp.ok && 'bad')} title=${inp && inp.detail ? inp.detail : 'The rig’s input'}><span class=${cx('dot', inp && inp.ok ? 'go' : inp ? 'danger' : '')}></span>${status}</span>` : null}
      <span class="grow"></span>
      ${rig.on && rig.strips.length ? html`<button class=${cx('btn small', now.muted ? 'danger on' : '')} data-mics-mute-all onClick=${() => cmd({ op: 'mics-mute-all' })} title="Every mic muted at once (again: back as they were). Panic never mutes a mic">${now.muted ? 'All muted' : 'Mute all'}</button>` : null}
      <button class="btn ghost small icon" onClick=${shut}>×</button></div>
    <div class="drawer-body">
      ${asking ? html`<div class="mic-banner" data-design-ask>${asking.text}
        <button class="btn small danger" data-design-ask-yes onClick=${() => { const a = asking; setAsking(null); a.then(); }}>Leave</button>
        <button class="btn small" onClick=${() => setAsking(null)}>Stay</button></div>` : null}
      ${design && info && rig.on ? html`<${Designer} d=${design} s=${s} info=${info} now=${now} voices=${voices} say=${say} ask=${ask} />` : null}
      ${!rig.on ? html`<div class="nothing">
        <p>A mic rig keeps microphones open all show: each on its own input channel, cleaned up for speech (rumble, breath, a hard s, a shout), with a voice of its own that cues can change.</p>
        <p class="dim">Nothing is opened until it is on.</p>
        <button class="btn primary" data-mics-on disabled=${!editing} onClick=${() => on(true)}>Use a mic rig</button></div>` : html`
        <div class="mic-row"><label>Input</label>
          <select data-mics-input disabled=${!editing} value=${rig.input} onChange=${(e: Picked) => setRig('input', e.target.value, 'mic rig input')}>
            <option value="">This computer’s default input</option>
            ${rig.input && !inputs.includes(rig.input) ? html`<option value=${rig.input}>${rig.input} (not connected)</option>` : null}
            ${inputs.map((n) => html`<option value=${n}>${n}</option>`)}</select></div>
        ${inp && inp.ok && now.counts ? html`<div class="mic-row dim" data-mics-counts
          title="How the input keeps in step with the output (the native engine): frames dropped or repeated, one at a time, when the two clocks drift; times it ran dry; times it was moved at once to let a backlog go; frames lost to a full buffer. All 0, or slowly growing, is well">
          <label>In step</label><span class="mono">${now.counts.buffer ? `${now.counts.buffer}-frame buffers · ` : ''}${now.counts.dropped + now.counts.repeated} slipped · ${now.counts.dry} dry · ${now.counts.jumps} moved · ${now.counts.overflow} lost</span></div>` : null}
        ${rep ? html`<div class="mic-banner" data-mics-replay><b>Replaying a take</b> (${rep.name})${rep.loop ? ', round and round' : ''}: the mics are off until it ends.
          <button class="btn small" onClick=${() => run({ op: 'mics-replay', on: false })}>Stop</button></div>` : null}
        ${rig.strips.map((st) => html`<${Strip} key=${st.id} st=${st} live=${now.live[st.id]} now=${now} s=${s} voices=${voices} selected=${chosen === st.id} onSelect=${() => setChosen(st.id)} editing=${editing} onDesign=${info ? () => designOn(st.id) : undefined} />`)}
        <div class="lx-section">Takes</div>
        <div class="row-flex lx-actions">
          <button class=${cx('btn small', rec && 'danger on')} data-mics-record disabled=${!!rep || !rig.strips.length} onClick=${() => run({ op: 'mics-record', on: !rec })}
            title="Each mic as it comes in (before its clean-up and voice), and the rig's out, into the show folder's recordings">${rec ? html`● Stop · <span class="mono">${Math.round((Date.now() - rec.started) / 1000)} s</span>` : '● Record'}</button>
          <select data-mics-take value=${take} disabled=${!!rec || !now.takes.length} onChange=${(e: Picked) => setTake(e.target.value)} title="A take to replay">
            ${now.takes.length ? now.takes.map((t) => html`<option value=${t.dir}>${t.name}</option>`) : html`<option value="">no takes yet</option>`}</select>
          <button class="btn small" data-mics-replay-go disabled=${!!rec || !now.takes.length} onClick=${() => run({ op: 'mics-replay', on: !rep, take: take || undefined })}
            title="Play the take into the mics in place of their inputs, through their clean-up and voices: set them without the performers there">${rep ? 'Stop replay' : 'Replay'}</button>
        </div>
        ${editing ? html`<div class="row-flex lx-actions">
          <button class="btn small" data-mics-add onClick=${add} disabled=${rig.strips.length >= 16}>+ Add a mic</button>
          <button class="btn small" onClick=${fromCue} title="The selected cue's sound design becomes a voice the mics can have">New voice from the selected cue</button>
          <span class="grow"></span>
          <button class="btn small" onClick=${() => on(false)} title="Every mic closed; the strips are kept">Turn the rig off</button></div>` : null}`}
    </div>
  </div>`;
}

/** A Mics cue's changes in the inspector: one row per mic it changes — which mic, and its voice, mute, level and mix
 *  (each "leave" until set). */
export function MicChangesField({ value, s, onCommit }: { value: MicChange[] | null | undefined; s: State; onCommit: (v: MicChange[] | null) => void }) {
  const rows = Array.isArray(value) ? value : [];
  const rig = s.doc.settings.mics, now = (s as State & { mics?: MicsNow }).mics;
  const voices = [...(now ? now.voices : []).map((v) => ({ id: v.id, name: v.name })), ...Object.entries(rig.voices || {}).map(([id, v]) => ({ id, name: v.name }))];
  const put = (i: number, patch: Partial<MicChange>, drop: (keyof MicChange)[] = []) => {
    const next = rows.map((r, k) => { if (k !== i) return r; const n: MicChange = { ...r, ...patch }; for (const d of drop) delete n[d]; return n; });
    onCommit(next.length ? next : null);
  };
  const free = rig.strips.find((x) => !rows.some((r) => r.strip === x.id));
  if (!rig.strips.length) return html`<div class="dim">The show has no mic rig yet: View ▸ Mics.</div>`;
  return html`<div class="mic-changes">
    ${rows.map((r, i) => html`<div class="mic-change" key=${i}>
      <select value=${r.strip} onChange=${(e: Picked) => put(i, { strip: e.target.value })}>${rig.strips.map((x) => html`<option value=${x.id}>${x.name}</option>`)}
        ${!rig.strips.some((x) => x.id === r.strip) ? html`<option value=${r.strip}>${r.strip} (not there)</option>` : null}</select>
      <select title="Its voice" value=${r.voice === undefined ? '\u0000' : r.voice} onChange=${(e: Picked) => (e.target.value === '\u0000' ? put(i, {}, ['voice']) : put(i, { voice: e.target.value }))}>
        <option value=${'\u0000'}>voice: leave</option><option value="">no voice</option>${voices.map((v) => html`<option value=${v.id}>${v.name}</option>`)}</select>
      <select title="Muted or on" value=${r.mute === undefined ? '' : r.mute ? 'mute' : 'on'} onChange=${(e: Picked) => (e.target.value === '' ? put(i, {}, ['mute']) : put(i, { mute: e.target.value === 'mute' }))}>
        <option value="">mute: leave</option><option value="mute">muted</option><option value="on">on</option></select>
      <${TextBox} mono value=${r.level === undefined ? '' : String(r.level)} placeholder="level" onCommit=${(v: string) => (v.trim() === '' ? put(i, {}, ['level']) : Number.isFinite(Number(v)) ? put(i, { level: Number(v) }) : null)} />
      <button class="btn ghost small icon" title="Not this mic" onClick=${() => onCommit(rows.filter((_, k) => k !== i).length ? rows.filter((_, k) => k !== i) : null)}>×</button>
    </div>`)}
    ${free ? html`<button class="btn small" onClick=${() => onCommit([...rows, { strip: free.id, mute: false }])}>+ A mic</button>` : null}
  </div>`;
}
