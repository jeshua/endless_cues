/**
 * The strings in the app's tables (the cue types, the keys, …): the window shows them through `t(field.label)`, so
 * they are found here, by reading the tables, rather than as literals in the code (bin/ec-strings.ts).
 *
 * A table whose words the window shows is added to TABLES with the keys of it that are words a person reads. The
 * tables stay English in themselves: the assistant, the docs and the show file read them too.
 */

/** The keys of a table entry that hold words a person reads (an `options` list is values, never shown as is). */
const WORDS = new Set(['label', 'summary', 'help', 'tip', 'placeholder', 'what', 'group', 'title', 'hint', 'unit']);

export interface TableString { text: string; where: string; note?: string }

/** Every string under one of WORDS in a table (objects and arrays, any depth), and every value of a `labels` map. */
function words(value: unknown, where: string, out: TableString[], key = '') {
  if (typeof value === 'string') { if (WORDS.has(key)) out.push({ text: value, where }); return; }
  if (Array.isArray(value)) { for (const v of value) words(v, where, out, key); return; }
  if (value && typeof value === 'object') {
    // an enum's choices with no label of their own are shown as they are (the inspector's `t(option)`)
    const { options, labels } = value as { options?: unknown; labels?: Record<string, unknown> };
    if (Array.isArray(options)) for (const o of options) if (typeof o === 'string' && o && !(labels && typeof labels[o] === 'string')) out.push({ text: o, where, note: 'a choice in a list, shown as is in English (a value: translate it as a short word)' });
    for (const [k, v] of Object.entries(value)) {
      if (k === 'labels' && v && typeof v === 'object' && !Array.isArray(v)) { for (const l of Object.values(v)) if (typeof l === 'string') out.push({ text: l, where }); continue; }
      words(v, where, out, WORDS.has(key) && typeof v !== 'object' ? key : k);
    }
  }
}

/** The tables, each as a function so a table's module is only loaded when the strings are collected. */
const TABLES: { where: string; read: () => TableString[] }[] = [
  { where: 'core/show/cue-types.ts', read: () => {
    const C = require('../show/cue-types') as typeof import('../show/cue-types');
    const out: TableString[] = [];
    words(C.TYPES, 'core/show/cue-types.ts', out);
    words(C.COMMON, 'core/show/cue-types.ts', out);
    return out;
  } },
  { where: 'core/ui/keys.ts', read: () => {
    const K = require('../ui/keys') as typeof import('../ui/keys');
    const out: TableString[] = [];
    for (const [group, rows] of K.ACTIONS) { out.push({ text: group, where: 'core/ui/keys.ts' }); for (const r of rows) out.push({ text: r[1], where: 'core/ui/keys.ts', note: 'what a key does, in Settings ▸ Keys' }); }
    for (const r of K.MENU) out.push({ text: r[2], where: 'core/ui/keys.ts', note: 'what a key does, in Settings ▸ Keys' });
    for (const r of K.PAGE) out.push({ text: r[1], where: 'core/ui/keys.ts', note: 'what a key does, in Settings ▸ Keys' });
    for (const r of K.SHOWN) out.push({ text: r[0], where: 'core/ui/keys.ts', note: 'what a key does, in Settings ▸ Keys' });
    return out;
  } },
  // sound design (the inspector's tab, a Fade's sweep, the lines on Time & Loops): the tools, their settings, the eq's bands, the built-in presets
  { where: 'core/audio/chain.ts', read: () => {
    const C = require('../audio/chain') as typeof import('../audio/chain');
    const L = require('../audio/lanes') as typeof import('../audio/lanes');
    const w = 'core/audio/chain.ts', out: TableString[] = [];
    for (const tl of C.TOOLS) {
      out.push({ text: tl.label, where: w, note: 'a sound-design tool (an effect)' }, { text: tl.group, where: w, note: 'a group of sound-design tools, a heading' }, { text: tl.help, where: w });
      for (const p of tl.params) {
        out.push({ text: p.label, where: w, note: 'a setting of a sound-design tool, under its knob' });
        const lane = L.specOf(`chain.${tl.key}.${p.key}`, C.TOOLS);
        if (lane) out.push({ text: lane.label.split(' · ').pop()!, where: 'core/audio/lanes.ts', note: 'a setting drawn as a line over a sound' });
      }
    }
    for (const b of C.EQ_BANDS) out.push({ text: b.label, where: w, note: 'a band of an eq' });
    for (const n of Object.keys(C.PRESETS)) out.push({ text: n, where: w, note: 'the name of a built-in sound-design preset' });
    return out;
  } },
  // the kinds of sound (Settings ▸ Audio, a sound just added)
  { where: 'core/audio/kinds.ts', read: () => {
    const K = require('../audio/kinds') as typeof import('../audio/kinds');
    const out: TableString[] = [];
    words(K.KINDS, 'core/audio/kinds.ts', out);
    return out;
  } },
  // the mic rig's built-in voices (the Mics drawer, a Mics cue)
  { where: 'core/audio/mics.ts', read: () => {
    const M = require('../audio/mics') as typeof import('../audio/mics');
    const out: TableString[] = [];
    for (const v of Object.values(M.VOICES)) { out.push({ text: v.name, where: 'core/audio/mics.ts', note: 'a built-in voice for a microphone' }); if (v.help) out.push({ text: v.help, where: 'core/audio/mics.ts' }); }
    return out;
  } },
  // the places the assistant points at (app/renderer/Point.ts names one beside its ring); only the label: the rest is the model's
  { where: 'core/ui/places.ts', read: () => {
    const P = require('../ui/places') as typeof import('../ui/places');
    return Object.values(P.FIXED).flatMap((d) => (d ? [{ text: d.label, where: 'core/ui/places.ts', note: 'a part of the window, named beside a ring the assistant draws around it' }] : []));
  } },
  // the Rig's groups of readiness lines (the window's own names for them are in app/renderer/Rig.ts)
  { where: 'core/rig/check.ts', read: () => {
    const C = require('../rig/check') as typeof import('../rig/check');
    return Object.values(C.GROUPS).map((g) => ({ text: g, where: 'core/rig/check.ts', note: 'a group of the Rig page’s readiness lines, a heading' }));
  } },
  // the prop kit's form (the Rig's Write firmware…), and why a board's pin is refused
  { where: 'core/kit/kit.ts', read: () => {
    const K = require('../kit/kit') as typeof import('../kit/kit');
    const w = 'core/kit/kit.ts', out: TableString[] = [];
    words(K.OPTIONS, w, out);
    for (const b of Object.values(K.BOARDS)) {
      for (const why of new Set(Object.values(b.avoid))) out.push({ text: why, where: w, note: 'why a pin of a board cannot be used: “pin 2 cannot be used on ESP32: …”' });
    }
    return out;
  } },
  // a device's fields as the Rig's editor names them (their labels, their help as a tooltip, a choice's words), and the kinds of device
  { where: 'core/rig/devices.ts', read: () => {
    const D = require('../rig/devices') as typeof import('../rig/devices');
    const w = 'core/rig/devices.ts', out: TableString[] = [];
    for (const table of [D.FIELDS, D.COMMAND_FIELDS, D.PARAM_FIELDS, D.ALIVE_FIELDS, D.REPORT_FIELDS]) words(table, w, out);
    for (const k of D.KINDS) out.push({ text: k, where: w, note: 'a kind of device (a label only), in the Rig' });
    return out;
  } },
  // the device models (Settings ▸ Network's kinds of patch, the Rig's From a model…): each one's name and its setup note
  // (a model's commands are copied into the show when a device is made from it, and stay as written there)
  { where: 'core/net/devices.ts', read: () => {
    const N = require('../net/devices') as typeof import('../net/devices');
    const w = 'core/net/devices.ts';
    return N.list().flatMap((m) => [{ text: m.label, where: w, note: 'a kind of equipment (often its maker and model)' }, ...(m.notes ? [{ text: m.notes, where: w, note: 'how to set the equipment up' }] : []),
      ...(m.reports || []).map((r) => ({ text: r.label, where: w, note: 'what a device reports about itself, shown on the Rig page (a short label)' }))]);
  } },
  // the modules (Settings ▸ Integrations): each one's name, summary, details and settings, and the lighting desk's kinds
  // of desk with their steps (app/main/host.ts `moduleStates` puts them in the app's language)
  { where: 'app/main/modules', read: () => {
    const out: TableString[] = [];
    for (const n of ['osc-control', 'lighting-desk', 'web-remote', 'show-feedback', 'backup-link']) {
      const M = require(`../../app/main/modules/${n}`) as { name: string; summary: string; details?: string; fields: unknown; KINDS?: Record<string, { label: string; setup?: string }> };
      const w = `app/main/modules/${n}.ts`;
      out.push({ text: M.name, where: w, note: 'the name of a module, in Settings ▸ Integrations' }, { text: M.summary, where: w });
      if (M.details) out.push({ text: M.details, where: w });
      words(M.fields, w, out);
      for (const k of Object.values(M.KINDS || {})) if (k.setup) out.push({ text: k.setup, where: w, note: 'how to set up a lighting desk for this app' });
    }
    return out.filter((x) => !/^[\d.:]+$|^\/[\w/]+$/.test(x.text));      // (a placeholder that is an address, not words)
  } },
];

export function tableStrings(): TableString[] {
  return TABLES.flatMap((tb) => tb.read());
}
