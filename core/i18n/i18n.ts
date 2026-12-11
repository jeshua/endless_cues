/**
 * The app in other languages. Every string a person reads in the window, the menus, a dialog or the web remote goes
 * through `t` (or `tn` when it counts something); the English text is its own key, so the code reads as it did and a
 * string with no translation yet is shown in English.
 *
 *   t('Save Show As…')                          a string
 *   t('{name} is missing', { name })            with a value put in ({name} in the text, the same in a translation)
 *   tn(n, 'One cue', '{n} cues')                a count: the second text is the key, a translation gives each of
 *                                               its language's plural forms (Intl.PluralRules: zero, one, two, few, many, other)
 *   t(field.label)                              a label from a table (cue types, keys, the Rig's fields): those tables
 *                                               are read whole by bin/ec-strings.ts, so a label is found without a literal
 *
 * A catalogue (`locales/<code>.json`) maps each English text to its translation: a string, or for a `tn` key an object
 * of plural forms. `strings.json` is written by `node bin/ec-strings.js` from the code: every string, where it is
 * used, and the note a translator needs; the catalogues are checked against it (test/i18n.test.ts). How to
 * translate, and the theatre's terms: TRANSLATING.md.
 *
 * What is not translated: what is written into a show (a cue's default name, a list's name), logs, the command lines,
 * the assistant's prompts and tools (the model reads English), and the docs. Those stay English whatever is chosen.
 *
 * Nothing here needs Electron or a window: the main process sets the language once from this computer's settings
 * (config.json `language`), the window is handed the same catalogue by `ec.init()`.
 */

export type Plural = Partial<Record<Intl.LDMLPluralRule, string>>;
export type Catalogue = Record<string, string | Plural>;

/** The languages the app offers, each named in itself, in the order Settings shows them. */
export const LANGUAGES: readonly { code: string; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'it', name: 'Italiano' },
  { code: 'pt-BR', name: 'Português (Brasil)' },
  { code: 'ja', name: '日本語' },
  { code: 'zh-Hans', name: '简体中文' },
  { code: 'ko', name: '한국어' },
];
/** A made-up language for finding what is not yet translated: every string through `t` comes out accented and bracketed. */
export const PSEUDO = 'en-XA';

let current = 'en';
let strings: Catalogue = {};
let rules = new Intl.PluralRules('en');

/** The language in use and its catalogue (English: none). */
export function setLanguage(code: string, catalogue: Catalogue = {}) {
  current = code;
  said.clear();
  strings = catalogue;
  rules = new Intl.PluralRules(code === PSEUDO ? 'en' : code);
}
export const language = () => current;

/** A label as it reads inside a sentence ("no file", "firmware 1.0"): lower-case, except in German, whose nouns keep
 *  their capital ("keine Datei", "Firmware 1.0"); there only a label's leading little word is lowered ("auf Pegel"). */
const DE_SMALL = /^(Auf|An|Bis|Für|In|Mit|Nach|Von|Vor|Zu|Zum|Zur|Der|Die|Das|Ein|Eine)(?= )/;
export const inSentence = (label: string) => (current === 'de' ? label.replace(DE_SMALL, (w) => w.toLowerCase()) : label.toLowerCase());

/**
 * The language to use: the one chosen on this computer, else the first of the system's preferred languages the app
 * has (by its full code, then by its language alone: `pt-PT` takes `pt-BR`, `zh-CN` and `zh` take `zh-Hans`), else English.
 */
export function pickLanguage(chosen: string | null | undefined, preferred: readonly string[] = []): string {
  if (chosen === PSEUDO) return PSEUDO;
  const have = LANGUAGES.map((l) => l.code);
  if (chosen && have.includes(chosen)) return chosen;
  for (const p of preferred) {
    const exact = have.find((c) => c.toLowerCase() === p.toLowerCase());
    if (exact) return exact;
    const lang = p.toLowerCase().split(/[-_]/)[0];
    if (lang === 'zh' && /hant|tw|hk|mo/i.test(p)) continue;      // (traditional Chinese is not offered: English rather than simplified)
    const near = have.find((c) => c.toLowerCase().split('-')[0] === lang);
    if (near) return near;
  }
  return 'en';
}

const fill = (text: string, vars?: Record<string, string | number>) =>
  vars ? text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : text;

const ACCENT: Record<string, string> = { a: 'á', e: 'é', i: 'í', o: 'ö', u: 'ü', c: 'ç', n: 'ñ', s: 'š', y: 'ý', A: 'Å', E: 'É', I: 'Í', O: 'Ö', U: 'Ü', C: 'Ç', N: 'Ñ', S: 'Š' };
/** English made strange but readable, its {placeholders} kept, and about a third longer (as German and French run). */
function pseudo(text: string) {
  const parts = text.split(/(\{\w+\})/);
  const out = parts.map((p) => (/^\{\w+\}$/.test(p) ? p : p.replace(/[a-zA-Z]/g, (ch) => ACCENT[ch] || ch))).join('');
  return `[${out}${'·'.repeat(Math.ceil(text.length / 3))}]`;
}

// What was said lately in another language, by its English: logs, the show log and what decides that something went
// wrong (core/report/issues.ts) read English whatever the window says, so a line made from a translated string is
// put back (`english`). Kept for the last few hundred strings made; the oldest go first.
const said = new Map<string, string>();
function remember(shown: string, en: string) {
  if (shown === en || shown.length < 3) return shown;
  said.delete(shown); said.set(shown, en);
  if (said.size > 600) said.delete(said.keys().next().value!);
  return shown;
}
/** A line for a log, in English: each translated string made lately that it holds is put back as the English it was. */
export function english(line: string): string {
  if (current === 'en' || !said.size) return line;
  let out = line;
  for (const [shown, en] of [...said].reverse()) if (out.includes(shown)) out = out.split(shown).join(en);
  return out;
}

/** A string in the language in use. */
export function t(text: string, vars?: Record<string, string | number>): string {
  if (current === 'en') return fill(text, vars);
  if (current === PSEUDO) return remember(fill(pseudo(text), vars), fill(text, vars));
  const s = strings[text];
  return remember(fill(typeof s === 'string' && s ? s : text, vars), fill(text, vars));
}

/** A string that counts: `one` when n is 1 in English, `other` (the key) otherwise; `{n}` is the count. */
export function tn(n: number, one: string, other: string, vars?: Record<string, string | number>): string {
  const all = { n, ...(vars || {}) };
  const en = fill(n === 1 ? one : other, all);
  if (current === 'en') return en;
  if (current === PSEUDO) return remember(fill(pseudo(n === 1 ? one : other), all), en);
  const s = strings[other];
  if (s && typeof s === 'object') {
    const form = s[rules.select(n)] || s.other;
    if (form) return remember(fill(form, all), en);
  } else if (typeof s === 'string' && s) return remember(fill(s, all), en);
  return en;
}
