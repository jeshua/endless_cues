// The mic rig's drawer (core/audio/mics.ts, docs/specs/19-mics.md): one card per microphone, its meters, its voice.
//
// In Edit mode a change here is a change to the show (settings.mics), kept when it is saved. In Show mode the show is
// locked, and a hand on a strip changes the rig as it is now (mics-set), as a Mics cue does, until Reset. A level or a
// mix dragged moves the sound as it goes (the rig as it is now); let go, it is written to the show (07 §5).
//
// Colour means what it means everywhere: green is signal coming in, red a mute (a mic cut is the one toggle drawn in
// --danger, 07) and a meter near the ceiling, yellow what a cue or a hand has changed that the show does not hold.
import { html, useState, useEffect, cmd, edit, cx } from './lib.js';
import type { Command } from './lib.js';
import { TextBox, Info as Tip } from './Inspector.js';
import { RackView } from './SoundDesign.js';
import type { State, CueIndex, Info, Cue } from './lib.js';
import type { MicStrip, MicChange, MicVoice } from '../../core/audio/mics';
import type { ChainValue, EqValue } from '../../core/audio/chain';
import { newStrip, voiceIdFor, voiceUsers, stripUsers } from '../../core/audio/mics.js';

declare global {
  interface Window {
    /** A digit for the Mics drawer (a voice for the mic chosen there), after the cues' hotkeys: true when taken. */
    ecMicsKey?: ((e: KeyboardEvent) => boolean) | null;
  }
}

type Typed = Event & { target: HTMLInputElement };
type Picked = Event & { target: HTMLSelectElement };
type Lists = Parameters<typeof voiceUsers>[2];
/** The rig as the host has it now (host.ts `snapshot`: mics). */
interface MicsNow { live: Record<string, MicChange>; by?: Record<string, string>; input: { ok: boolean; label: string; channels?: number; detail?: string; missing?: string[] } | null; muted: boolean; meters: Record<string, { in: number; out: number; gr: number }>; voices: { id: string; name: string; help: string }[];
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
/** The voices a mic can have: the built-in ones, then the show's own. */
interface Voices { builtIn: { id: string; name: string }[]; own: { id: string; name: string }[]; all: { id: string; name: string }[] }

const setRig = (path: string, value: unknown, label: string) => edit([{ op: 'show.set', path: `settings.mics.${path}`, value }], label);
/** A meter: −60 … 0 dBFS as a bar, red over −6. */
function Meter({ db, label }: { db: number; label: string }) {
  const w = Math.max(0, Math.min(100, (db + 60) / 60 * 100));
  return html`<div class=${cx('mic-meter', db > -6 && 'hot', db > -50 && 'live')} role="meter" aria-label=${label} aria-valuemin="-60" aria-valuemax="0" aria-valuenow=${Math.max(-60, db)} title=${`${label}: ${db <= -60 ? 'nothing' : `${db} dBFS`}`}><i style=${`width:${w}%`}></i></div>`;
}
/** A voice picker: built in, then the show's own; a voice that is gone said so. */
function VoiceOptions({ v, value, none = '— the mic as it is —' }: { v: Voices; value: string; none?: string | null }) {
  return html`${none !== null ? html`<option value="">${none}</option>` : null}
    <optgroup label="Built in">${v.builtIn.map((x, i) => html`<option value=${x.id}>${i < 9 ? `${i + 1} · ` : ''}${x.name}</option>`)}</optgroup>
    ${v.own.length ? html`<optgroup label="This show's">${v.own.map((x, i) => html`<option value=${x.id}>${v.builtIn.length + i < 9 ? `${v.builtIn.length + i + 1} · ` : ''}${x.name}</option>`)}</optgroup>` : null}
    ${value && !v.all.some((x) => x.id === value) ? html`<option value=${value}>a voice that is gone</option>` : null}`;
}
/**
 * One level as Lights draws it: a slider and the number beside it, typed or dragged. `onMove` is the drag (the sound as
 * it goes); `onSet` the value let go of, or typed (the show). Changed by a hand or a cue: in the standby colour.
 */
function Level({ value, min, max, step = 1, unit = '', changed, label, onMove, onSet, reset }: {
  value: number; min: number; max: number; step?: number; unit?: string; changed?: boolean; label: string;
  onMove?: (v: number) => void; onSet: (v: number) => void; reset?: number;
}) {
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  // (where the hand has it, until the host says the same back: the meters redraw the drawer thirty times a second,
  // and a slider drawn from the last word would jump back under the hand)
  const [held, setHeld] = useState<number | null>(null);
  useEffect(() => { if (held !== null && value === held) setHeld(null); }, [value, held]);
  useEffect(() => { if (held === null) return; const t = setTimeout(() => setHeld(null), 1500); return () => clearTimeout(t); }, [held]);
  const shown = held !== null ? held : value;
  const hold = (v: number) => { setHeld(v); return v; };
  return html`<div class=${cx('lx-level mic-level', changed && 'manual')}>
    <div class="lx-track"><i style=${`width:${((clamp(shown) - min) / (max - min)) * 100}%`}></i>
      <input type="range" min=${min} max=${max} step=${step} value=${shown} aria-label=${label}
        onInput=${(e: Typed) => { const v = hold(Number(e.target.value)); if (onMove) onMove(v); }} onChange=${(e: Typed) => onSet(hold(Number(e.target.value)))}
        onDblClick=${() => reset !== undefined && onSet(hold(reset))} /></div>
    <span class="mic-num"><${TextBox} mono style="width:46px" value=${String(shown)} onCommit=${(v: string) => { const n = Number(String(v).replace('−', '-')); if (Number.isFinite(n)) onSet(hold(clamp(n))); }} />${unit ? html`<span class="dim">${unit}</span>` : null}</span>
  </div>`;
}
/** A switch that is on or off: neutral off, accent on (Settings' own). */
const Toggle = ({ on, label, title, disabled, onClick }: { on: boolean; label: string; title: string; disabled?: boolean; onClick: () => void }) =>
  html`<button class=${cx('btn small', on && 'on')} aria-pressed=${on} disabled=${disabled} title=${title} onClick=${onClick}>${label}</button>`;

function Strip({ st, live, by, now, s, voices, selected, onSelect, editing, onDesign, ask }: {
  st: MicStrip; live: MicChange | undefined; by: string | undefined; now: MicsNow; s: State; voices: Voices; selected: boolean; onSelect: () => void; editing: boolean;
  onDesign?: () => void; ask: (then: () => void, text: string) => void;
}) {
  // what it is now: the show's strip with what cues and hands have changed over it
  const eff = { ...st, ...(live || {}) } as MicStrip;
  const keys = (['voice', 'mute', 'level', 'mix'] as const).filter((k) => !!live && live[k] !== undefined && live[k] !== st[k]);
  const m = now.meters[st.id] || { in: -60, out: -60, gr: 0 };
  const [naming, setNaming] = useState(false);
  // (Edit mode: the show, and what a cue had changed of that setting let go of, so the show's is what is heard;
  // Show mode: the rig as it is now)
  const put = (k: 'voice' | 'mute' | 'level' | 'mix' | 'pan' | 'name' | 'channel' | 'bus' | 'lowCut' | 'trim', v: unknown, label: string) => {
    const now = ['voice', 'mute', 'level', 'mix'].includes(k);
    // (a level or a mix let go of after a drag: the drag's own change let go of too, whether or not it is drawn yet)
    if (editing || !now) { setRig(`strips.${st.id}.${k}`, v, label); if (now && ((live && live[k as 'voice' | 'mute' | 'level' | 'mix'] !== undefined) || k === 'level' || k === 'mix')) cmd({ op: 'mics-clear', strip: st.id, keys: [k] }); }
    else cmd({ op: 'mics-set', strip: st.id, [k]: v });
  };
  const move = (k: 'level' | 'mix', v: number) => cmd({ op: 'mics-set', strip: st.id, [k]: v });
  const noInput = !!(now.input && now.input.missing && now.input.missing.includes(st.id));
  const replayed = !!(now.replay && now.replay.strips.includes(st.id));
  const channels = Math.max(16, (now.input && now.input.channels) || 0);
  const muted = eff.mute || now.muted;
  const del = () => {
    const users = stripUsers(st.id, s.doc.lists as unknown as Lists);
    const go = () => edit([{ op: 'show.set', path: 'settings.mics.strips', value: s.doc.settings.mics.strips.filter((x) => x.id !== st.id) }], `delete ${st.name}`);
    if (users.length) ask(go, `${users.join(', ')} ${users.length === 1 ? 'changes' : 'change'} ${st.name}. Delete it?`); else go();
  };
  const c = st.cleanup;
  return html`<div class=${cx('mic-strip', selected && 'sel', keys.length && 'changed', muted && 'muted')} data-mic=${st.id} onClick=${onSelect}>
    <div class="mic-top">
      ${naming ? html`<${TextBox} value=${st.name} onCommit=${(v: string) => { setNaming(false); if (v.trim() && v.trim() !== st.name) put('name', v.trim().slice(0, 40), 'rename mic'); }} />`
        : html`<span class="nm" title=${editing ? `${st.name} (double-click to rename)` : st.name} onDblClick=${() => editing && setNaming(true)}>${st.name}</span>`}
      ${noInput ? html`<span class="chip bad" data-mic-no-input title=${`The input gives ${now.input && now.input.channels} channel${now.input && now.input.channels === 1 ? '' : 's'}: nothing on this mic's`}>no input</span>` : null}
      ${replayed ? html`<span class="chip" title="A take plays into this mic">take</span>` : null}
      <select class="mic-ch" title="Its input channel" aria-label="Input channel" disabled=${!editing} value=${String(st.channel)} onChange=${(e: Picked) => put('channel', Number(e.target.value), 'mic channel')}>
        ${Array.from({ length: channels }, (_, i) => html`<option value=${String(i + 1)}>in ${i + 1}</option>`)}</select>
      <button class=${cx('btn small mic-mute', muted && 'danger on')} data-mic-mute aria-pressed=${muted} title=${now.muted ? 'Every mic is muted (Mute all)' : muted ? 'Open this mic' : 'Mute this mic'} onClick=${(e: Event) => { e.stopPropagation(); put('mute', !eff.mute, eff.mute ? 'unmute mic' : 'mute mic'); }}>${muted ? 'Muted' : 'Mute'}</button>
    </div>
    <div class="mic-meters"><span class="dim">in</span><${Meter} db=${m.in} label="In" /><span class="dim">out</span><${Meter} db=${m.out} label="To its bus" />
      <span class=${cx('mic-gr mono', m.gr < -1 && 'on')} title="Taken off just now">${m.gr < -0.5 ? `${m.gr} dB` : ''}</span></div>
    ${keys.length ? html`<div class="mic-changed" data-mic-changed>Changed by ${by && by !== 'hand' ? by : 'hand'}: ${keys.join(', ')}
      <button class="btn ghost small icon" data-mic-revert title="Back to the show's" onClick=${(e: Event) => { e.stopPropagation(); cmd({ op: 'mics-clear', strip: st.id, keys: (['voice', 'mute', 'level', 'mix'] as const).filter((k) => !!live && live[k] !== undefined) }); }}>↺</button></div>` : null}
    <div class="mic-row"><label>Voice</label>
      <select data-mic-voice value=${eff.voice} onChange=${(e: Picked) => put('voice', e.target.value, 'mic voice')} title="What this mic sounds like (1–9)">
        <${VoiceOptions} v=${voices} value=${eff.voice} /></select>
      ${editing && onDesign ? html`<button class="btn small" data-mic-design-open title="Design a voice on this mic" onClick=${(e: Event) => { e.stopPropagation(); onDesign(); }}>Design…</button>` : html`<span></span>`}</div>
    ${eff.voice ? html`<div class="mic-row"><label>Mix</label><${Level} label="Mix" value=${Math.round(eff.mix * 100)} min=${0} max=${100} unit="%" reset=${100} changed=${keys.includes('mix')}
      onMove=${(v: number) => move('mix', v / 100)} onSet=${(v: number) => put('mix', v / 100, 'mic mix')} /></div>` : null}
    <div class="mic-row"><label>Level</label><${Level} label="Level" value=${eff.level} min=${-60} max=${12} step=${0.5} unit="dB" reset=${0} changed=${keys.includes('level')}
      onMove=${(v: number) => move('level', v)} onSet=${(v: number) => put('level', v, 'mic level')} /></div>
    ${selected && editing ? html`<div class="mic-more">
      <div class="mic-row"><label>Bus</label><select value=${st.bus} onChange=${(e: Picked) => put('bus', e.target.value, 'mic bus')}>${s.doc.settings.audio.buses.map((b) => html`<option value=${b.id}>${b.name}</option>`)}</select><span></span></div>
      <div class="mic-row"><label>Pan</label><${Level} label="Pan" value=${st.pan} min=${-100} max=${100} reset=${0} onSet=${(v: number) => put('pan', v, 'mic pan')} /></div>
      <div class="mic-row"><label>Trim <${Tip} text="The performer's own gain into the mic, before everything else. Set it so a normal line reads about −25 on In." /></label>
        <${Level} label="Trim" value=${st.trim} min=${-24} max=${24} step=${0.5} unit="dB" reset=${0} onSet=${(v: number) => put('trim', v, 'mic trim')} /></div>
      <div class="mic-row"><label>Low cut <${Tip} text="Takes away rumble, handling noise and hum below this. 0 is off." /></label>
        <${Level} label="Low cut" value=${st.lowCut} min=${0} max=${400} step=${10} unit="Hz" reset=${100} onSet=${(v: number) => put('lowCut', v, 'mic low cut')} /></div>
      <div class="mic-row mic-cleanup"><label>Clean-up <${Tip} text="Turns down breaths between lines, a hard s, and shouts. Its levels are fixed for a head mic." /></label>
        <span class="row-flex">
          <${Toggle} on=${c.on} label=${c.on ? 'On' : 'Off'} title=${c.on ? 'Turn the clean-up off' : 'Turn the clean-up on'} onClick=${() => setRig(`strips.${st.id}.cleanup.on`, !c.on, c.on ? 'mic clean-up off' : 'mic clean-up on')} />
          ${(['expander', 'deesser', 'comp'] as const).map((k) => html`<${Toggle} key=${k} on=${c.on && c[k].on} disabled=${!c.on} label=${{ expander: 'Breaths', deesser: 'Hard s', comp: 'Shouts' }[k]}
            title=${{ expander: 'Turn down breaths between lines', deesser: 'Turn down a hard s', comp: 'Bring loud lines down' }[k]}
            onClick=${() => setRig(`strips.${st.id}.cleanup.${k}.on`, !c[k].on, `mic ${{ expander: 'breaths', deesser: 'hard s', comp: 'shouts' }[k]}`)} />`)}</span></div>
      <div class="mic-row mic-del"><button class="btn ghost small danger" data-mic-delete onClick=${(e: Event) => { e.stopPropagation(); del(); }}>Delete</button></div>
    </div>` : null}
  </div>`;
}

/**
 * The voice designer (docs/specs/19-mics.md "Designing a voice"): one mic heard through a voice as it is made. The rack
 * is the inspector's; each turn goes to the mic at once (the same tools with other numbers glide; another tool
 * crossfades), and none is the show's until Save, which is one edit (voice.add or voice.set). A built-in voice is
 * read-only: saving it makes a copy. The source is the mic's live input or a stretch of a take, round and round.
 */
function Designer({ d, s, info, now, voices, say, ask, picked }: { d: Design; s: State; info: Info; now: MicsNow; voices: Voices; say: (text: string, bad?: boolean) => void; ask: (then: () => void, text?: string) => void; picked: Cue | null }) {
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
    const r = await edit([{ op: 'voice.add', id, voice: { ...voice(), name: n } }], `save voice ${n}`);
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
  const del = () => {
    if (!own) return;
    // (who uses it, in the same words the operation would refuse with)
    const users = voiceUsers(d.base, rig, s.doc.lists as unknown as Lists);
    const go = async () => { const r = await edit([{ op: 'voice.remove', id: d.base, force: users.length > 0 }], `delete voice ${own.name}`); if (!(r && r.error)) { await set({ base: '' }); say(`${own.name} deleted.`); } };
    if (users.length) ask(go, `${users.join(', ')} ${users.length === 1 ? 'uses' : 'use'} ${own.name}. Delete it?`); else go();
  };
  const fromCue = () => {
    if (!picked || (!picked.chain && !picked.eq)) { say('Select a cue with a sound design first.', true); return; }
    set({ chain: picked.chain || null, eq: picked.eq || null });
  };
  const src = d.take;
  const play = (patch: { take?: string; start?: number; end?: number }) => run({ op: 'mics-design-source', source: 'take', take: patch.take || (src ? src.dir : take || undefined), start: patch.start ?? (src ? src.start : 0), end: patch.end ?? (src ? src.end : 0) });
  const diff = d.diff === null ? null : `${d.diff > 0 ? '+' : ''}${d.diff} dB`;
  const leave = () => run({ op: 'mics-design', close: true });
  return html`<div class="mic-design" data-mic-design>
    <div class="mic-row mic-design-head"><span class="lx-section">Design · ${st ? st.name : 'a mic'}</span>
      ${d.dirty ? html`<span class="chip standby" data-design-unsaved title="Not kept until you save">Unsaved</span>` : null}
      <span class="grow"></span>
      <button class="btn small" data-design-done onClick=${() => (d.dirty ? ask(leave) : leave())} title="Back to the mic's own voice">Done</button></div>
    <div class="mic-row"><label>Voice</label>
      <select data-design-voice value=${d.base} title="Start from a voice (1–9)" onChange=${(e: Picked) => { const v = e.target.value; const go = () => run({ op: 'mics-design', strip: d.strip, voice: v }); if (d.dirty) ask(go); else go(); }}>
        <${VoiceOptions} v=${voices} value=${d.base} none="A new voice" /></select>
      ${d.builtIn ? html`<span class="chip" title="Read-only: save it as new">built in</span>` : null}
      <button class="btn ghost small" data-design-from-cue disabled=${!picked || (!picked.chain && !picked.eq)} onClick=${fromCue} title="Its sound design into the voice">Start from the selected cue</button></div>
    <div class="mic-row"><label>Source</label>
      <span class="seg"><button class=${cx(d.source === 'live' && 'on')} aria-pressed=${d.source === 'live'} data-design-live onClick=${() => run({ op: 'mics-design-source', source: 'live' })} title="The mic, live">Live</button>
        <button class=${cx(d.source === 'take' && 'on')} aria-pressed=${d.source === 'take'} data-design-take disabled=${!now.takes.length} onClick=${() => play({})} title=${now.takes.length ? 'A stretch of a take, looped' : 'Record a take first'}>Take</button></span>
      <${Tip} text="Live is the mic. Take plays a stretch of a recording into it, round and round, with the other mics off." /></div>
    ${src ? html`<div class="mic-row"><label></label>
      <select value=${src.dir} onChange=${(e: Picked) => { setTake(e.target.value); play({ take: e.target.value, start: 0, end: 0 }); }}>
        ${now.takes.map((t) => html`<option value=${t.dir}>${t.name}</option>`)}</select>
      <span class="mic-span"><${TextBox} mono value=${String(src.start)} onCommit=${(v: string) => Number.isFinite(Number(v)) && play({ start: Number(v) })} /><span class="dim">to</span><${TextBox} mono value=${String(src.end)} onCommit=${(v: string) => Number.isFinite(Number(v)) && play({ end: Number(v) })} /><span class="dim">of ${src.secs} s</span></span></div>
    <div class="mic-banner" data-design-banner><b>A take is playing</b> into ${st ? st.name : 'the mic'}: the mics are off.
      <button class="btn small" onClick=${() => run({ op: 'mics-design-source', source: 'live' })}>Mics on</button></div>` : null}
    <div class="mic-row"><label>Hear</label>
      <span class="seg"><button class=${cx(d.ab === 'voice' && 'on')} aria-pressed=${d.ab === 'voice'} data-design-ab="voice" onClick=${() => set({ ab: 'voice' })} title="The voice">Voice</button><button class=${cx(d.ab === 'dry' && 'on')} aria-pressed=${d.ab === 'dry'} data-design-ab="dry" onClick=${() => set({ ab: 'dry' })} title="The mic as it is">Dry</button></span></div>
    <div class="mic-row"><label>Mix</label><${Level} label="Mix" value=${Math.round(d.mix * 100)} min=${0} max=${100} unit="%" reset=${100} onMove=${(v: number) => set({ mix: v / 100 })} onSet=${(v: number) => set({ mix: v / 100 })} /></div>
    <div class="mic-row"><label>Gain</label><${Level} label="Gain" value=${d.gain} min=${-24} max=${24} step=${0.5} unit="dB" reset=${0} onMove=${(v: number) => set({ gain: v })} onSet=${(v: number) => set({ gain: v })} /></div>
    <div class="mic-row"><label></label>
      <span class="row-flex"><button class="btn small" data-design-match disabled=${!d.chain && !d.eq} onClick=${async () => { const r = await run({ op: 'mics-design-match' }); if (r && !r.error) say(`Matched: ${(r as { gain: number }).gain > 0 ? '+' : ''}${(r as { gain: number }).gain} dB.`); }} title="Make the voice as loud as the dry mic">Match level</button>
      <span class="mono dim" data-design-diff title="The voice against the dry mic">${diff !== null ? `${diff} vs dry` : '—'}</span>
      <${Tip} text="Match level sets the gain so the voice is as loud as the dry mic over the last few seconds, and changing voices never jumps." /></span></div>
    <${RackView} id=${`design:${d.strip}:${d.base}`} chain=${d.chain} eq=${d.eq} s=${s} info=${info} saved=${own ? { chain: own.chain || {}, eq: own.eq || {} } : null}
      setChain=${(v: unknown) => set({ chain: v })} setEq=${(v: unknown) => set({ eq: v })} setBoth=${(c: unknown, e: unknown) => set({ chain: c, eq: e })} />
    <div class="mic-row mic-design-save">
      ${own ? html`<button class="btn small" data-design-update disabled=${!d.dirty} onClick=${update} title="Every mic and cue with it hears it">Update ${own.name}</button>` : null}
      <input type="text" data-design-name aria-label="Name for a new voice" placeholder=${d.name ? `${d.name} copy` : 'Name'} value=${name} onInput=${(e: Typed) => setName(e.target.value)} onKeyDown=${(e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') saveNew(); }} />
      <button class="btn small" data-design-save-new onClick=${saveNew} title="Keep it as the show's own">Save as new</button>
      <span class="grow"></span>
      ${own && !renaming ? html`<button class="btn ghost small" onClick=${() => setRenaming(true)}>Rename</button>` : null}
      ${own && renaming ? html`<${TextBox} value=${own.name} onCommit=${async (v: string) => { setRenaming(false); if (v.trim() && v.trim() !== own.name) await edit([{ op: 'voice.rename', id: d.base, name: v.trim().slice(0, 40) }], 'rename voice'); }} />` : null}
      ${own ? html`<button class="btn ghost small danger" data-design-delete onClick=${del}>Delete</button>` : null}
    </div>
  </div>`;
}

export function MicsDrawer({ s, sel, byId, close, say, info }: { s: State; sel: string[]; byId: CueIndex; close: () => void; say: (text: string, bad?: boolean) => void; info: Info | null }) {
  const rig = s.doc.settings.mics;
  const now = (s as State & { mics?: MicsNow }).mics || { live: {}, input: null, muted: false, meters: {}, voices: [], recording: null, replay: null, takes: [] };
  const [chosen, setChosen] = useState<string | null>(null);
  const [inputShown, setInputShown] = useState(false);
  const editing = s.mode !== 'show';
  const own = (Object.entries(rig.voices || {}) as [string, MicVoice][]).map(([id, v]) => ({ id, name: v.name }));
  const builtIn = now.voices.map((v) => ({ id: v.id, name: v.name }));
  const voices: Voices = { builtIn, own, all: [...builtIn, ...own] };
  const add = () => { const st = newStrip(rig, s.doc.settings.audio.buses); edit([{ op: 'show.set', path: 'settings.mics.strips', value: [...rig.strips, st] }], 'add mic'); setChosen(st.id); };
  const on = (v: boolean) => edit([{ op: 'show.set', path: 'settings.mics.on', value: v }, ...(v && !rig.strips.length ? [{ op: 'show.set' as const, path: 'settings.mics.strips', value: [newStrip(rig, s.doc.settings.audio.buses)] }] : [])], v ? 'mic rig on' : 'mic rig off');
  const picked = sel.length === 1 && byId.get(sel[0]) ? byId.get(sel[0])!.cue : null;
  // the designer, and its one question: leaving a draft that is not saved (or deleting what cues use)
  const design = now.design || null;
  const [asking, setAsking] = useState<{ then: () => void; text: string } | null>(null);
  const ask = (then: () => void, text = 'The voice is not saved. Leave it?') => setAsking({ then, text });
  const designOn = (strip: string) => { const go = () => cmd({ op: 'mics-design', strip }).then((r) => { if (r && r.error) say(String(r.error), true); }); if (design && design.dirty) ask(go); else go(); };
  const shut = () => { if (design && design.dirty) ask(() => { cmd({ op: 'mics-design', close: true }); close(); }); else { if (design) cmd({ op: 'mics-design', close: true }); close(); } };
  // keys 1–9 choose a voice for the chosen mic, 0 none: the window gives them here after the cues' hotkeys (app.ts),
  // while this drawer is open and a mic is chosen; never Space, never GO
  const chosenNow = design ? design.strip : chosen;
  useEffect(() => {
    const hook = (e: KeyboardEvent) => {
      if (!chosenNow || e.metaKey || e.ctrlKey || e.altKey || !/^[0-9]$/.test(e.key) || !rig.on) return false;
      const i = Number(e.key), v = i === 0 ? '' : (voices.all[i - 1] || { id: null }).id;
      if (v === null) return false;
      // (while a voice is designed: that voice into the designer, asked first when the draft is unsaved)
      if (design) { const go = () => cmd({ op: 'mics-design', strip: design.strip, voice: v }); if (design.dirty) ask(go); else go(); return true; }
      const live = now.live[chosenNow];
      if (editing) { setRig(`strips.${chosenNow}.voice`, v, 'mic voice'); if (live && live.voice !== undefined) cmd({ op: 'mics-clear', strip: chosenNow, keys: ['voice'] }); } else cmd({ op: 'mics-set', strip: chosenNow, voice: v });
      return true;
    };
    window.ecMicsKey = hook;
    return () => { if (window.ecMicsKey === hook) window.ecMicsKey = null; };
  });
  const inp = now.input;
  const [take, setTake] = useState('');
  const rec = now.recording, rep = now.replay;
  const run = async (c: Command) => { const r = await cmd(c); if (r && r.error) say(String(r.error), true); };
  const inputs = ((s.mixer as { inputs?: unknown[] }).inputs || []).map(String);
  const k = now.counts;
  const slipped = k ? k.dropped + k.repeated + k.dry + k.jumps + k.overflow : 0;
  const inStep = k ? (slipped ? `In step: ${k.dropped + k.repeated} slipped, ${k.dry} dry, ${k.jumps} moved, ${k.overflow} lost` : 'In step: nothing slipped') : '';
  const status = !rig.strips.length ? 'no mics' : !inp ? 'opening…' : inp.ok ? `${inp.label}${inp.channels ? ` · ${inp.channels} in` : ''}` : `not open: ${inp.detail || ''}`;
  return html`<div class="drawer-pane mics" tabIndex=${0} data-mics>
    <div class="drawer-head"><span>Mics</span>
      ${rig.on ? html`<button class=${cx('chip', inp && !inp.ok && 'bad')} data-mics-input-chip aria-expanded=${inputShown}
        title=${[inp && inp.detail ? inp.detail : 'The input: click to choose', inStep].filter(Boolean).join('\n')} onClick=${() => setInputShown(!inputShown)}><span class=${cx('dot', inp && inp.ok ? 'go' : inp ? 'danger' : '')}></span>${status}</button>` : null}
      <span class="grow"></span>
      ${rig.on && rig.strips.length ? html`<button class=${cx('btn small', now.muted ? 'danger on' : '')} aria-pressed=${now.muted} data-mics-mute-all onClick=${() => cmd({ op: 'mics-mute-all' })} title=${now.muted ? 'Open every mic' : 'Mute every mic. Panic never does'}>${now.muted ? 'All muted' : 'Mute all'}</button>` : null}
      ${rig.on && editing ? html`<button class="btn ghost small" data-mics-off onClick=${() => on(false)} title="Close every mic. They are kept">Turn off</button>` : null}
      <button class="btn ghost small icon" title="Close" aria-label="Close" onClick=${shut}>×</button></div>
    <div class="drawer-body">
      ${asking ? html`<div class="mic-banner" data-design-ask>${asking.text}
        <button class="btn small danger" data-design-ask-yes onClick=${() => { const a = asking; setAsking(null); a.then(); }}>${/Delete/.test(asking.text) ? 'Delete' : 'Leave'}</button>
        <button class="btn small" onClick=${() => setAsking(null)}>${/Delete/.test(asking.text) ? 'Keep' : 'Stay'}</button></div>` : null}
      ${!rig.on ? html`<div class="nothing" data-mics-empty>No mic rig.<br/><br/>
        <button class="btn primary" data-mics-on disabled=${!editing} title=${editing ? 'Microphones open all show, each with a voice' : 'Show mode: switch to Edit'} onClick=${() => on(true)}>Use a mic rig</button></div>` : html`
        ${inputShown || (inp && !inp.ok) ? html`<div class="mic-row"><label>Input</label>
          <select data-mics-input disabled=${!editing} value=${rig.input} onChange=${(e: Picked) => { setRig('input', e.target.value, 'mic rig input'); setInputShown(false); }}>
            <option value="">This computer’s default input</option>
            ${rig.input && !inputs.includes(rig.input) ? html`<option value=${rig.input}>${rig.input}: not connected</option>` : null}
            ${inputs.map((n) => html`<option value=${n}>${n}</option>`)}</select><span></span></div>` : null}
        ${k && slipped ? html`<div class="mic-row dim" data-mics-counts><label>In step</label><span class="mono">${k.dropped + k.repeated} slipped · ${k.dry} dry · ${k.jumps} moved · ${k.overflow} lost</span>
          <${Tip} text="How the input keeps up with the output: a few slipped frames over an evening is normal when they are two devices." /></div>` : null}
        ${rep && !(design && design.source === 'take') ? html`<div class="mic-banner" data-mics-replay><b>Replaying a take</b>: the mics are off until it ends.
          <button class="btn small" onClick=${() => run({ op: 'mics-replay', on: false })}>Stop</button></div>` : null}
        ${design && info ? html`<${Designer} d=${design} s=${s} info=${info} now=${now} voices=${voices} say=${say} ask=${ask} picked=${picked} />` : null}
        ${rig.strips.map((st) => html`<${Strip} key=${st.id} st=${st} live=${now.live[st.id]} by=${(now.by || {})[st.id]} now=${now} s=${s} voices=${voices} selected=${chosen === st.id}
          onSelect=${() => setChosen(st.id)} editing=${editing} onDesign=${info ? () => designOn(st.id) : undefined} ask=${ask} />`)}
        ${editing ? html`<button class="btn small mic-add" data-mics-add onClick=${add} disabled=${rig.strips.length >= 16}>+ Add a mic</button>` : null}
        <div class="lx-section">Takes</div>
        <div class="row-flex lx-actions">
          <button class=${cx('btn small', rec && 'danger on')} aria-pressed=${!!rec} data-mics-record disabled=${!!rep || !rig.strips.length} onClick=${() => run({ op: 'mics-record', on: !rec })}
            title="Record each mic as it comes in, into the show folder">${rec ? html`● Stop · <span class="mono">${Math.round((Date.now() - rec.started) / 1000)} s</span>` : '● Record'}</button>
          <select data-mics-take aria-label="Take" value=${take} disabled=${!!rec || !now.takes.length || !editing} onChange=${(e: Picked) => setTake(e.target.value)} title=${editing ? 'A take to replay' : 'Show mode: Replay is for rehearsals'}>
            ${now.takes.length ? now.takes.map((t) => html`<option value=${t.dir}>${t.name}</option>`) : html`<option value="">no takes yet</option>`}</select>
          <button class="btn small" data-mics-replay-go disabled=${!!rec || !now.takes.length || !editing} onClick=${() => run({ op: 'mics-replay', on: !rep, take: take || undefined })}
            title=${editing ? 'Play the take into the mics in place of their inputs' : 'Show mode: Replay is for rehearsals'}>${rep ? 'Stop replay' : 'Replay'}</button>
        </div>`}
    </div>
  </div>`;
}

/** A Mics cue's changes in the inspector: one row per mic it changes — which mic, and its voice, mute, level and mix
 *  (each "leave" until set). */
export function MicChangesField({ value, s, onCommit }: { value: MicChange[] | null | undefined; s: State; onCommit: (v: MicChange[] | null) => void }) {
  const rows = Array.isArray(value) ? value : [];
  const rig = s.doc.settings.mics, now = (s as State & { mics?: MicsNow }).mics;
  const builtIn = (now ? now.voices : []).map((v) => ({ id: v.id, name: v.name }));
  const own = Object.entries(rig.voices || {}).map(([id, v]) => ({ id, name: v.name }));
  const voices: Voices = { builtIn, own, all: [...builtIn, ...own] };
  const put = (i: number, patch: Partial<MicChange>, drop: (keyof MicChange)[] = []) => {
    const next = rows.map((r, k) => { if (k !== i) return r; const n: MicChange = { ...r, ...patch }; for (const d of drop) delete n[d]; return n; });
    onCommit(next.length ? next : null);
  };
  const free = rig.strips.find((x) => !rows.some((r) => r.strip === x.id));
  if (!rig.strips.length) return html`<div class="dim">No mic rig yet: View ▸ Mics.</div>`;
  return html`<div class="mic-changes">
    ${rows.map((r, i) => html`<div class="mic-change" key=${i} data-mic-change=${i}>
      <select aria-label="Mic" value=${r.strip} onChange=${(e: Picked) => put(i, { strip: e.target.value })}>${rig.strips.map((x) => html`<option value=${x.id}>${x.name}</option>`)}
        ${!rig.strips.some((x) => x.id === r.strip) ? html`<option value=${r.strip}>a mic that is gone</option>` : null}</select>
      <select aria-label="Voice" title="Its voice" value=${r.voice === undefined ? 'leave' : r.voice} onChange=${(e: Picked) => (e.target.value === 'leave' ? put(i, {}, ['voice']) : put(i, { voice: e.target.value }))}>
        <option value="leave">voice: leave</option><${VoiceOptions} v=${voices} value=${r.voice || ''} none="no voice" /></select>
      <select aria-label="Mute" title="Muted or open" value=${r.mute === undefined ? 'leave' : r.mute ? 'mute' : 'on'} onChange=${(e: Picked) => (e.target.value === 'leave' ? put(i, {}, ['mute']) : put(i, { mute: e.target.value === 'mute' }))}>
        <option value="leave">mute: leave</option><option value="mute">muted</option><option value="on">open</option></select>
      <span class="mic-num"><${TextBox} mono value=${r.level === undefined ? '' : String(r.level)} placeholder="level" onCommit=${(v: string) => (v.trim() === '' ? put(i, {}, ['level']) : Number.isFinite(Number(v)) ? put(i, { level: Number(v) }) : null)} /><span class="dim">dB</span></span>
      <span class="mic-num"><${TextBox} mono value=${r.mix === undefined ? '' : String(Math.round(r.mix * 100))} placeholder="mix" onCommit=${(v: string) => (v.trim() === '' ? put(i, {}, ['mix']) : Number.isFinite(Number(v)) ? put(i, { mix: Math.max(0, Math.min(100, Number(v))) / 100 }) : null)} /><span class="dim">%</span></span>
      <button class="btn ghost small icon" title="Not this mic" aria-label="Not this mic" onClick=${() => onCommit(rows.filter((_, k) => k !== i).length ? rows.filter((_, k) => k !== i) : null)}>×</button>
    </div>`)}
    ${free ? html`<button class="btn small" onClick=${() => onCommit([...rows, { strip: free.id, mute: false }])}>+ A mic</button>` : null}
  </div>`;
}
