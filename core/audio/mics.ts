/**
 * The mic rig: the show's microphones, each always open while the rig is on, each with a voice.
 *
 * A Mic cue opens an input for as long as it runs; the rig is for performers who wear a mic all show. It is off
 * until a person turns it on (`settings.mics.on`), and does nothing until it has a strip.
 *
 *   settings.mics = { on, input, strips: [Strip…], voices: { id: { name, chain, eq } } }
 *
 * A strip is one microphone: one channel of the rig's input device, the performer on it (`trim`, their own gain),
 * where it goes (`bus`, `level`, `pan`, `mute`), what every mic gets (a `lowCut` and the `cleanup`: expander,
 * de-esser, compressor) and its character (`voice`: one of the built-in VOICES or the show's own, `mix` of it over
 * the dry mic). Its last step is a ceiling, so a shout or a knocked mic never reaches the bus louder than `ceiling`.
 *
 *   defaults()                     the rig as a new show has it: off, no strips
 *   newStrip(mics, buses)          the next strip: the next channel, on the live (or voice) bus
 *   cleanMics(value, buses)        { mics, warnings }: the rig as this version keeps it (bad numbers clamped, what
 *                                  cannot be understood left out and said)
 *   trouble(value)                 what is wrong with a rig, as sentences (what an edit is refused for)
 *   problems(mics, buses)          { id, level, why }: what "Check the show" says about the rig
 *   VOICES, voiceOf(id, mics)      the built-in voices; a voice by id (the show's own first)
 *   matchGain(dry, wet, now)       the designer's level match: the gain that makes a voice as loud as the dry mic
 *   voiceIdFor(name, voices), voiceUses(id, mics, cues)   a new voice's id; the strips and Mics cues using one
 *   applyChanges(live, changes)    a Mics cue's changes on the strips as they now are (the host keeps that state)
 *   frontOf(strip), CLEANUP        what the audio window's mic front kernel is set to (core/audio/chain.ts MicFront)
 *
 * No dependency: the host, the tests and the renderer all use it.
 */
import type { ChainValue, EqValue } from './chain';
import { t } from '../i18n/i18n';

export interface CleanupSettings {
  on: boolean;
  expander: { on: boolean; threshold: number; ratio: number; release: number };
  deesser: { on: boolean; hz: number; threshold: number; ratio: number; max: number };
  comp: { on: boolean; threshold: number; ratio: number; attack: number; release: number; makeup: number };
}
export interface MicStrip {
  id: string;
  name: string;
  /** the channel of the rig's input, counted from 1 */
  channel: number;
  /** the performer's own gain into the strip, dB */
  trim: number;
  /** the strip's level onto its bus, dB */
  level: number;
  pan: number;
  mute: boolean;
  bus: string;
  /** the low cut's frequency, Hz (0: none) */
  lowCut: number;
  cleanup: CleanupSettings;
  /** the ceiling on what the strip sends, dBFS */
  ceiling: number;
  /** a voice's id ('' : the mic as it is) */
  voice: string;
  /** how much of the voice over the dry mic, 0–1 */
  mix: number;
}
/** A voice: its tools and eq, and its output gain (dB: what brings it level with the dry mic, `matchGain`). */
export interface MicVoice { name: string; chain?: ChainValue | null; eq?: EqValue | null; gain?: number; help?: string }
export interface MicsSettings { on: boolean; input: string; strips: MicStrip[]; voices: Record<string, MicVoice> }
/** One strip's change from a Mics cue: any of these, the rest left as they are. */
export interface MicChange { strip: string; voice?: string; mute?: boolean; level?: number; mix?: number }
type Loose = Record<string, unknown>;

const MAX_STRIPS = 16;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const num = (v: unknown, d: number, lo: number, hi: number) => (v === null || v === '' || v === undefined || !Number.isFinite(Number(v)) ? d : clamp(Math.round(Number(v) * 100) / 100, lo, hi));
const ID = /^[a-z][a-z0-9-]{0,31}$/;

/** Every setting of the clean-up: [default, low, high]. The defaults: a theatre head mic set for speech around −25 dBFS. */
const CLEANUP = {
  expander: { threshold: [-55, -80, -30], ratio: [2, 1, 8], release: [150, 20, 1000] },
  deesser: { hz: [5500, 3000, 10000], threshold: [-32, -60, -10], ratio: [4, 1, 10], max: [10, 0, 20] },
  comp: { threshold: [-20, -40, 0], ratio: [2.5, 1, 10], attack: [6, 0.5, 50], release: [120, 20, 1000], makeup: [0, -12, 12] },
} as const;
const STRIP_RANGES = { channel: [1, 1, 64], trim: [0, -24, 24], level: [0, -60, 12], pan: [0, -100, 100], lowCut: [100, 0, 400], ceiling: [-3, -24, 0], mix: [1, 0, 1] } as const;

function defaultCleanup(): CleanupSettings {
  const of = (d: Record<string, readonly number[]>) => Object.fromEntries(Object.entries(d).map(([k, r]) => [k, r[0]]));
  return { on: true, expander: { on: true, ...of(CLEANUP.expander) } as CleanupSettings['expander'], deesser: { on: true, ...of(CLEANUP.deesser) } as CleanupSettings['deesser'], comp: { on: true, ...of(CLEANUP.comp) } as CleanupSettings['comp'] };
}
function defaults(): MicsSettings { return { on: false, input: '', strips: [], voices: {} }; }

/**
 * The built-in voices: made only of the sound-design tools every cue has (core/audio/chain.ts), so a show's own
 * voice is made the same way. Each ends near the level of the dry mic for speech (measured offline; trim it by ear).
 */
const VOICES: Record<string, MicVoice> = {
  radio: { name: 'Radio', help: 'A two-way radio: no lows, no highs, a little grit.', chain: { highpass: { hz: 400, slope: 24 }, lowpass: { hz: 3000, slope: 24 }, drive: { db: 10, tone: 3500, out: -6 } }, eq: { mid: 4 } },
  telephone: { name: 'Telephone', help: 'A voice down a phone line.', chain: { highpass: { hz: 300, slope: 24 }, lowpass: { hz: 3400, slope: 24 }, comp: { threshold: -24, ratio: 4, attack: 5, release: 120, makeup: 4 } } },
  megaphone: { name: 'Megaphone', help: 'Through a loudhailer: honky and driven.', chain: { highpass: { hz: 600, slope: 24 }, lowpass: { hz: 4500, slope: 12 }, drive: { db: 18, tone: 4000, out: -9 } }, eq: { mid: 6 } },
  giant: { name: 'Giant', help: 'Something huge: down an octave, a big low end, a large room.', chain: { pitch: { semitones: -12, cents: 0 }, reverb: { size: 0.8, decay: 2.2, predelay: 30, mix: 0.25 } }, eq: { low: 4 } },
  creature: { name: 'Small creature', help: 'Small and quick: up a fifth, bright and close.', chain: { pitch: { semitones: 7, cents: 0 }, highpass: { hz: 150, slope: 12 } }, eq: { high: 3 } },
  robot: { name: 'Robot', help: 'A machine voice: crushed, narrow, ringing in its own housing.', chain: { highpass: { hz: 250, slope: 24 }, crush: { bits: 6, hz: 9000 }, chorus: { rate: 0.1, depth: 0, delay: 5, feedback: 0.7, mix: 0.6 } }, eq: { mid: 3 } },
  cave: { name: 'Cave', help: 'A voice in a cave: long, dark echoes.', chain: { delay: { time: 0.28, feedback: 0.35, tone: 2500, mix: 0.25 }, reverb: { size: 0.9, decay: 3.5, predelay: 40, mix: 0.35 } } },
  underwater: { name: 'Underwater', help: 'Under water: muffled and wavering.', chain: { lowpass: { hz: 700, slope: 24 }, chorus: { rate: 0.4, depth: 4, delay: 12, feedback: 0.3, mix: 0.6 }, reverb: { size: 0.5, decay: 1.4, predelay: 10, mix: 0.25 } }, eq: { low: 3 } },
  ghost: { name: 'Ghost', help: 'Thin, high and far away, trailing off.', chain: { pitch: { semitones: 3, cents: 0 }, highpass: { hz: 300, slope: 12 }, chorus: { rate: 0.2, depth: 3, delay: 20, feedback: 0.2, mix: 0.5 }, reverb: { size: 1, decay: 4, predelay: 60, mix: 0.45 } } },
  stadium: { name: 'Stadium', help: 'Announced to a stadium: a short slap and a huge space.', chain: { delay: { time: 0.12, feedback: 0.15, tone: 5000, mix: 0.2 }, reverb: { size: 1, decay: 2.8, predelay: 20, mix: 0.3 } } },
};

/** A voice by id: the show's own, else the built-in one, else null. */
function voiceOf(id: string, mics: Pick<MicsSettings, 'voices'> | null | undefined): MicVoice | null {
  if (!id) return null;
  return (mics && mics.voices && mics.voices[id]) || VOICES[id] || null;
}

/** The bus a new strip is put on: the first for microphones (kind `live`), else for voices, else the first. */
function busFor(buses: { id: string; kind?: string }[]) {
  return (buses.find((b) => b.kind === 'live') || buses.find((b) => b.kind === 'voice') || buses[0] || { id: 'vocals' }).id;
}

function newStrip(mics: Pick<MicsSettings, 'strips'>, buses: { id: string; kind?: string }[]): MicStrip {
  const taken = new Set(mics.strips.map((s) => s.id)), channels = new Set(mics.strips.map((s) => s.channel));
  let n = 1; while (taken.has(`mic${n}`)) n++;
  let ch = 1; while (channels.has(ch)) ch++;
  return { id: `mic${n}`, name: `Mic ${n}`, channel: ch, trim: 0, level: 0, pan: 0, mute: false, bus: busFor(buses), lowCut: 100, cleanup: defaultCleanup(), ceiling: -3, voice: '', mix: 1 };
}

function cleanCleanup(raw: unknown): CleanupSettings {
  const d = defaultCleanup();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Loose;
  const part = <K extends keyof typeof CLEANUP>(k: K): CleanupSettings[K] => {
    const src = (r[k] && typeof r[k] === 'object' ? r[k] : {}) as Loose;
    const out: Loose = { on: typeof src.on === 'boolean' ? src.on : true };
    for (const [key, [def, lo, hi]] of Object.entries(CLEANUP[k])) out[key] = num(src[key], def, lo, hi);
    return out as unknown as CleanupSettings[K];
  };
  return { on: typeof r.on === 'boolean' ? r.on : d.on, expander: part('expander'), deesser: part('deesser'), comp: part('comp') };
}

/** One strip as this version keeps it, or null with why (no usable id). */
function cleanStrip(raw: unknown, buses: { id: string; kind?: string }[], taken: Set<string>): { strip: MicStrip | null; why?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { strip: null, why: 'a strip that is not { id, name, channel, … }' };
  const r = raw as Loose;
  const id = String(r.id || '');
  if (!ID.test(id)) return { strip: null, why: `a strip's id “${id}” (lower-case letters, digits and -, starting with a letter)` };
  if (taken.has(id)) return { strip: null, why: `two strips had the id ${id}` };
  taken.add(id);
  const n = (k: keyof typeof STRIP_RANGES) => num(r[k], STRIP_RANGES[k][0], STRIP_RANGES[k][1], STRIP_RANGES[k][2]);
  return { strip: {
    id, name: String(r.name || id).slice(0, 40), channel: Math.round(n('channel')), trim: n('trim'), level: n('level'), pan: n('pan'),
    mute: r.mute === true, bus: typeof r.bus === 'string' && r.bus ? r.bus : busFor(buses), lowCut: n('lowCut'), cleanup: cleanCleanup(r.cleanup),
    ceiling: n('ceiling'), voice: typeof r.voice === 'string' ? r.voice : '', mix: n('mix'),
  } };
}

/** A voice as this version keeps it (none: not a voice). */
function cleanVoice(raw: unknown): MicVoice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Loose;
  const v: MicVoice = { name: String(r.name || 'Voice').slice(0, 40), chain: (r.chain && typeof r.chain === 'object' ? r.chain : null) as ChainValue | null, eq: (r.eq && typeof r.eq === 'object' ? r.eq : null) as EqValue | null };
  const gain = num(r.gain, 0, -GAIN_MAX, GAIN_MAX);
  if (gain) v.gain = gain;
  return v;
}

// ── designing a voice ─────────────────────────────────────────────────────
// A voice is designed on a mic as it is heard (the Mics drawer's Design): knob turns are the rig's as it is now, and
// only Save writes the show. Two things here are the designer's arithmetic.

/** How far a voice's output gain may go either way (dB). */
const GAIN_MAX = 24;

/** The level of a stretch of meter readings (each the RMS of a short look, in dBFS): their mean power, in dB. Readings
 *  of nothing (below −70 dBFS, the gaps between words) are not counted; none left: null. */
function energyDb(readings: number[]): number | null {
  const live = readings.filter((d) => Number.isFinite(d) && d > -70);
  if (!live.length) return null;
  const mean = live.reduce((a, d) => a + 10 ** (d / 10), 0) / live.length;
  return 10 * Math.log10(mean);
}

/**
 * Level match: the output gain that makes a voice as loud as the dry mic, from the same stretch of the source read
 * both ways (the front's output, and the voice's output before its gain). `dry` and `wet` are RMS readings in dBFS
 * taken together. Gives { gain, diff }: the gain to set (dB, a tenth at a time, within ±24), and how far the voice at
 * its gain `now` was from the dry mic (dB; + louder). Nothing to go on (silence): null.
 */
function matchGain(dry: number[], wet: number[], now = 0): { gain: number; diff: number } | null {
  const d = energyDb(dry), w = energyDb(wet);
  if (d === null || w === null) return null;
  const round = (x: number) => Math.round(x * 10) / 10 + 0;
  return { gain: round(clamp(d - w, -GAIN_MAX, GAIN_MAX)), diff: round(w + now - d) };
}

/** An id for a new voice of the show, from its name: lower-case, unused by the show's voices and the built-in ones. */
function voiceIdFor(name: string, voices: Record<string, MicVoice> = {}): string {
  const base = (String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 28)) || 'voice';
  let id = base, n = 2;
  // ("leave" is the Mics cue's own word: never a voice's)
  while (voices[id] || VOICES[id] || id === 'leave') id = `${base}-${n++}`;
  return id;
}

/** Who uses a voice, by name, in a show's cue lists (groups looked into): its mics, and its Mics cues ("cue 4"). */
type CueLike = { id: string; type: string; number?: string; name?: string; mics?: MicChange[]; children?: CueLike[] };
function voiceUsers(id: string, mics: Pick<MicsSettings, 'strips'>, lists: { cues: CueLike[] }[]): string[] {
  const all: CueLike[] = [];
  const walk = (cues: CueLike[] | undefined) => { for (const c of cues || []) { all.push(c); walk(c.children); } };
  for (const l of lists) walk(l.cues);
  const u = voiceUses(id, mics, all);
  return [...u.strips.map((s) => (mics.strips.find((x) => x.id === s) || { name: s }).name), ...u.cues.map((c) => { const q = all.find((x) => x.id === c)!; return `cue ${q.number || q.name || 'Mics'}`; })];
}
/** The Mics cues that name a mic (groups looked into), as "cue 4". */
function stripUsers(strip: string, lists: { cues: CueLike[] }[]): string[] {
  const out: string[] = [];
  const walk = (cues: CueLike[] | undefined) => { for (const c of cues || []) { if (c.type === 'mics' && (c.mics || []).some((m) => m.strip === strip)) out.push(`cue ${c.number || c.name || 'Mics'}`); walk(c.children); } };
  for (const l of lists) walk(l.cues);
  return out;
}
/** Who uses a voice: the strips that have it, and the Mics cues that change a mic to it (by id). */
function voiceUses(id: string, mics: Pick<MicsSettings, 'strips'>, cues: { id: string; type: string; number?: string; name?: string; mics?: MicChange[] }[]): { strips: string[]; cues: string[] } {
  return {
    strips: mics.strips.filter((s) => s.voice === id).map((s) => s.id),
    cues: cues.filter((c) => c.type === 'mics' && Array.isArray(c.mics) && c.mics.some((m) => m.voice === id)).map((c) => c.id),
  };
}

/** The rig as this version keeps it; what had to be left out, said. */
function cleanMics(value: unknown, buses: { id: string; kind?: string }[] = []): { mics: MicsSettings; warnings: string[] } {
  const warnings: string[] = [];
  const r = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Loose;
  const taken = new Set<string>(), strips: MicStrip[] = [];
  for (const raw of Array.isArray(r.strips) ? r.strips : []) {
    if (strips.length >= MAX_STRIPS) { warnings.push(`mics: more than ${MAX_STRIPS} strips; the rest were left out`); break; }
    const c = cleanStrip(raw, buses, taken);
    if (c.strip) strips.push(c.strip); else warnings.push(`mics: ${c.why} was left out`);
  }
  const voices: Record<string, MicVoice> = {};
  if (r.voices && typeof r.voices === 'object' && !Array.isArray(r.voices)) {
    for (const [id, v] of Object.entries(r.voices as Loose)) { const c = ID.test(id) ? cleanVoice(v) : null; if (c) voices[id] = c; else warnings.push(`mics: the voice “${id}” was left out`); }
  }
  return { mics: { on: r.on === true, input: typeof r.input === 'string' ? r.input : '', strips, voices }, warnings };
}

/** What is wrong with a rig that an edit must not leave (each a sentence); none: []. */
function trouble(value: unknown): string[] {
  const out: string[] = [];
  if (value === undefined) return out;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['settings.mics is { on, input, strips, voices }'];
  const r = value as Loose;
  if (r.strips !== undefined && !Array.isArray(r.strips)) out.push('settings.mics.strips is a list of strips');
  const seen = new Set<string>();
  for (const s of Array.isArray(r.strips) ? r.strips : []) {
    const c = cleanStrip(s, [], seen);
    if (!c.strip) out.push(`settings.mics: ${c.why}`);
  }
  if (Array.isArray(r.strips) && r.strips.length > MAX_STRIPS) out.push(`settings.mics: at most ${MAX_STRIPS} strips`);
  return out;
}

/** What "Check the show" says about the rig: strips whose bus or voice is not there, two strips on one channel. */
function problems(mics: MicsSettings | undefined, buses: { id: string }[]): { id: string; level: 'error' | 'warning'; why: string }[] {
  const out: { id: string; level: 'error' | 'warning'; why: string }[] = [];
  if (!mics || !mics.on) return out;
  const ids = new Set(buses.map((b) => b.id)), byChannel = new Map<number, string>();
  // (a Mics cue naming a voice that is not there is the cue's own problem: core/show/show.ts problems)
  for (const s of mics.strips) {
    if (!ids.has(s.bus)) out.push({ id: `mics:${s.id}`, level: 'error', why: t('the mic {name} is on a bus that is not there ({bus})', { name: s.name, bus: s.bus }) });
    if (s.voice && !voiceOf(s.voice, mics)) out.push({ id: `mics:${s.id}`, level: 'warning', why: t('the mic {name} has a voice that is not there ({voice}): it is heard as it is', { name: s.name, voice: s.voice }) });
    const other = byChannel.get(s.channel);
    if (other) out.push({ id: `mics:${s.id}`, level: 'warning', why: t('the mics {one} and {other} are both on input channel {channel}', { one: other, other: s.name, channel: s.channel }) });

    else byChannel.set(s.channel, s.name);
  }
  return out;
}

/** A Mics cue's changes, as the cue keeps them: each names a strip and changes at least one thing. */
function cleanChanges(value: unknown): MicChange[] {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw new Error('mics: a list of { "strip": …, "voice"?, "mute"?, "level"?, "mix"? }');
  return value.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error(`mics: change ${i + 1} is not { "strip": … }`);
    const r = raw as Loose;
    const strip = String(r.strip || '');
    if (!strip) throw new Error(`mics: change ${i + 1} names no strip`);
    const c: MicChange = { strip };
    if (typeof r.voice === 'string') c.voice = r.voice;
    if (typeof r.mute === 'boolean') c.mute = r.mute;
    if (r.level !== undefined && r.level !== null && r.level !== '') { if (!Number.isFinite(Number(r.level))) throw new Error(`mics: change ${i + 1}'s level is a number of dB`); c.level = num(r.level, 0, -60, 12); }
    if (r.mix !== undefined && r.mix !== null && r.mix !== '') { if (!Number.isFinite(Number(r.mix))) throw new Error(`mics: change ${i + 1}'s mix is 0 to 1`); c.mix = num(r.mix, 1, 0, 1); }
    if (Object.keys(c).length === 1) throw new Error(`mics: change ${i + 1} (${strip}) changes nothing: give it a voice, mute, level or mix`);
    return c;
  });
}

/** The strips after a Mics cue: `live` is the strips as they are now (each change to a strip that is not there is skipped). */
function applyChanges(live: MicStrip[], changes: MicChange[]): { strips: MicStrip[]; skipped: string[] } {
  const skipped: string[] = [];
  const strips = live.map((s) => ({ ...s }));
  for (const c of changes) {
    const s = strips.find((x) => x.id === c.strip || x.name === c.strip);
    if (!s) { skipped.push(c.strip); continue; }
    if (c.voice !== undefined) s.voice = c.voice;
    if (c.mute !== undefined) s.mute = c.mute;
    if (c.level !== undefined) s.level = c.level;
    if (c.mix !== undefined) s.mix = c.mix;
  }
  return { strips, skipped };
}

// ── the rig as it is now ──────────────────────────────────────────────────
// What Mics cues (and a hand in Show mode) have changed, strip by strip, over the show's own settings: `Live` is
// { stripId: { strip, voice?, mute?, level?, mix? } }, only the keys something has changed. The host keeps it.
export type Live = Record<string, MicChange>;
type Key = 'voice' | 'mute' | 'level' | 'mix';
const KEYS: Key[] = ['voice', 'mute', 'level', 'mix'];

/** `live` after some changes, each to a strip named by its id or its name (one not in `strips` is left out). */
function liveAfter(live: Live, changes: MicChange[], strips: Pick<MicStrip, 'id' | 'name'>[]): Live {
  const out: Live = { ...live };
  for (const c of changes) {
    const s = strips.find((x) => x.id === c.strip) || strips.find((x) => x.name === c.strip);
    if (!s) continue;
    const next: MicChange = { ...(out[s.id] || { strip: s.id }), strip: s.id };
    for (const k of KEYS) if (c[k] !== undefined) (next as unknown as Record<Key, unknown>)[k] = c[k];
    out[s.id] = next;
  }
  return out;
}
/**
 * `live` after Reset: every voice, level and mix back as the show has them, and **every mute kept**. Reset is the
 * operator putting the show back to its top; a mic muted (by a cue, for an offstage actor, or by hand, for feedback)
 * that Reset opened again could put a mic into the PA no one meant to hear. A mute is undone by a cue or a hand.
 */
function liveAfterReset(live: Live): Live {
  const out: Live = {};
  for (const [id, c] of Object.entries(live)) if (c.mute !== undefined) out[id] = { strip: id, mute: c.mute };
  return out;
}
/** `live` with some keys of one strip let go of (an edit to the show in Edit mode: the show's value is the one heard). */
function liveCleared(live: Live, strip: string, keys: Key[]): Live {
  const was = live[strip];
  if (!was) return live;
  const next: MicChange = { ...was };
  for (const k of keys) delete next[k];
  const out = { ...live };
  if (KEYS.some((k) => next[k] !== undefined)) out[strip] = next; else delete out[strip];
  return out;
}
/** `live` for the strips there are: a strip removed takes what was changed on it (a new strip with its id starts afresh). */
function livePruned(live: Live, ids: string[]): Live {
  const keep = new Set(ids);
  return Object.fromEntries(Object.entries(live).filter(([id]) => keep.has(id)));
}

/** The mic front kernel's settings for a strip (core/audio/chain.ts MicFront). */
function frontOf(s: MicStrip) {
  const c = s.cleanup, on = c.on;
  return {
    trim: s.trim, lowCut: s.lowCut,
    expander: on && c.expander.on, exThreshold: c.expander.threshold, exRatio: c.expander.ratio, exRelease: c.expander.release,
    deesser: on && c.deesser.on, dsHz: c.deesser.hz, dsThreshold: c.deesser.threshold, dsRatio: c.deesser.ratio, dsMax: c.deesser.max,
    comp: on && c.comp.on, cpThreshold: c.comp.threshold, cpRatio: c.comp.ratio, cpAttack: c.comp.attack, cpRelease: c.comp.release, cpMakeup: c.comp.makeup,
  };
}

/** A strip in a few words, for the log and the cue list: "Mic 2 → Robot, muted". */
function changeText(c: MicChange, mics?: Pick<MicsSettings, 'voices' | 'strips'> | null) {
  const s = mics && mics.strips.find((x) => x.id === c.strip);
  const parts: string[] = [];
  if (c.voice !== undefined) parts.push(c.voice ? (voiceOf(c.voice, mics as MicsSettings) || { name: 'a voice that is gone' }).name : 'no voice');
  if (c.mute !== undefined) parts.push(c.mute ? 'muted' : 'on');
  if (c.level !== undefined) parts.push(`${c.level > 0 ? '+' : ''}${c.level} dB`);
  if (c.mix !== undefined) parts.push(`mix ${Math.round(c.mix * 100)}%`);
  return `${s ? s.name : c.strip}: ${parts.join(', ')}`;
}

export { MAX_STRIPS, CLEANUP, STRIP_RANGES, VOICES, GAIN_MAX, cleanVoice, energyDb, matchGain, voiceIdFor, voiceUses, voiceUsers, stripUsers, defaults, defaultCleanup, newStrip, busFor, cleanMics, cleanStrip, cleanChanges, trouble, problems, voiceOf, applyChanges, frontOf, changeText, liveAfter, liveAfterReset, liveCleared, livePruned };
