#!/usr/bin/env node
/*!
 * Every string the app shows a person, found in the code (core/i18n/i18n.ts says how a string is marked):
 *
 *   node bin/ec-strings.js            writes core/i18n/strings.json: each English text, where it is used, its note
 *   node bin/ec-strings.js --check    writes nothing; exits 1 if strings.json is out of date (the test runs this)
 *   node bin/ec-strings.js --missing <code>   the strings that language's catalogue has not translated yet
 *
 * A note for translators is a comment `// i18n: …` on the line before a call, or after it on the same line.
 */
import fs from 'node:fs';
import path from 'node:path';
import { tableStrings } from '../core/i18n/tables';

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'core', 'i18n', 'strings.json');
/** Where the strings are: the app, core and the demo show, not the tests, the smoke run, the test-run driver or the command lines. */
const DIRS = ['app', 'core', 'examples'];
const SKIP = (rel: string) => /(^|\/)(vendor|fixtures|firmware|node_modules)\//.test(rel) || /\/smoke[-.]/.test(rel) || /app\/main\/drive\.ts$/.test(rel) || rel.endsWith('.d.ts');

export interface Found { text: string; one?: string; where: string; note?: string }
export interface Problem { where: string; problem: string }
export interface Entry { where: string[]; one?: string; note?: string }

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** A string literal's value at s[i] (', " or a backtick with no ${}), and where it ends; null when s[i] starts none. */
function literal(s: string, i: number): { value: string; end: number; template?: boolean } | null {
  const q = s[i];
  if (q !== '\'' && q !== '"' && q !== '`') return null;
  let v = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') {
      const n = s[++j];
      const esc: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', f: '\f', v: '\v' };
      if (n === 'u') {
        if (s[j + 1] === '{') { const k = s.indexOf('}', j); v += String.fromCodePoint(parseInt(s.slice(j + 2, k), 16)); j = k; } else { v += String.fromCharCode(parseInt(s.slice(j + 1, j + 5), 16)); j += 4; }
      } else if (n === 'x') { v += String.fromCharCode(parseInt(s.slice(j + 1, j + 3), 16)); j += 2; } else if (n === '\n') { /* a continued line */ } else v += esc[n] ?? n;
      continue;
    }
    if (q === '`' && c === '$' && s[j + 1] === '{') return { value: v, end: j, template: true };
    if (c === q) return { value: v, end: j + 1 };
    v += c;
  }
  return null;
}

/** Skips a string, a template (with what is inside its ${}), or a comment at i; returns where it ends, or i if none. */
function skip(s: string, i: number): number {
  const c = s[i];
  if (c === '/' && s[i + 1] === '/') { const k = s.indexOf('\n', i); return k < 0 ? s.length : k; }
  if (c === '/' && s[i + 1] === '*') { const k = s.indexOf('*/', i + 2); return k < 0 ? s.length : k + 2; }
  if (c === '\'' || c === '"') { for (let j = i + 1; j < s.length; j++) { if (s[j] === '\\') j++; else if (s[j] === c || s[j] === '\n') return j + 1; } return s.length; }
  if (c === '`') {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === '`') return j + 1;
      else if (s[j] === '$' && s[j + 1] === '{') {
        let depth = 1; j += 2;
        while (j < s.length && depth) { const k = skip(s, j); if (k !== j) { j = k; continue; } if (s[j] === '{') depth++; else if (s[j] === '}') depth--; if (depth) j++; }
      }
    }
    return s.length;
  }
  return i;
}

/** The source with its comments and the text of its templates blanked (the same length, lines kept), and what is
 *  inside a template's ${…} left as code: a `t()` inside an html`…${t('…')}…` template is found like any other. */
function codeOnly(s: string): string {
  const out = s.split('');
  const blank = (a: number, b: number) => { for (let k = a; k < b && k < s.length; k++) if (out[k] !== '\n') out[k] = ' '; };
  // a template's text from i: where it ends, and whether it ends at a ${ (an expression follows) or at its backtick
  const text = (i: number) => {
    for (let j = i; j < s.length; j++) {
      if (s[j] === '\\') { j++; continue; }
      if (s[j] === '`') return { end: j + 1, expr: false };
      if (s[j] === '$' && s[j + 1] === '{') return { end: j + 2, expr: true };
    }
    return { end: s.length, expr: false };
  };
  const exprs: number[] = [];     // the brace depth at which each open ${ … } closes
  let depth = 0, i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) { const k = skip(s, i); blank(i, k); i = k; continue; }
    if (c === '\'' || c === '"') { i = skip(s, i); continue; }
    if (c === '`') { const r = text(i + 1); blank(i, r.end); if (r.expr) exprs.push(depth); i = r.end; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      if (exprs.length && exprs[exprs.length - 1] === depth) { exprs.pop(); const r = text(i + 1); blank(i, r.end); if (r.expr) exprs.push(depth); i = r.end; continue; }
      depth--;
    }
    i++;
  }
  return out.join('');
}

const lineOf = (s: string, i: number) => s.slice(0, i).split('\n').length;
const isId = (c: string | undefined) => !!c && /[\w$]/.test(c);

/** The `t(…)` and `tn(…)` calls in one file's source. A first text that is not a literal is allowed only as a plain
 *  expression (a table's label); a template with ${} in it is a problem (its words could not be translated). */
export function scan(src: string, rel: string): { found: Found[]; problems: Problem[] } {
  const found: Found[] = [], problems: Problem[] = [];
  const lines = src.split('\n');
  const noteAt = (line: number) => {
    const same = /\/\/\s*i18n:\s*(.+)$/.exec(lines[line - 1] || '');
    const before = /^\s*\/\/\s*i18n:\s*(.+)$/.exec(lines[line - 2] || '');
    return (same && same[1].trim()) || (before && before[1].trim()) || undefined;
  };
  const code = codeOnly(src);
  let i = 0;
  while (i < src.length) {
    const k = code[i] === '\'' || code[i] === '"' ? skip(code, i) : i;
    if (k !== i) { i = k; continue; }
    const m = /^(tn|t)\s*\(/.exec(code.slice(i, i + 4));
    if (m && !isId(src[i - 1]) && src[i - 1] !== '.' && !/(function|const|let|var)\s+$/.test(src.slice(Math.max(0, i - 12), i))) {
      let j = i + m[0].length;
      const ws = () => { for (;;) { const k2 = skip(src, j); if (k2 !== j && src[j] === '/') { j = k2; continue; } if (/\s/.test(src[j])) { j++; continue; } break; } };
      const where = rel;
      const note = noteAt(lineOf(src, i));
      if (m[1] === 'tn') {
        // tn(n, one, other, …): skip the count to its comma
        let depth = 0;
        while (j < src.length) { const k2 = skip(src, j); if (k2 !== j) { j = k2; continue; } const c = src[j]; if (c === '(' || c === '[' || c === '{') depth++; else if (c === ')' || c === ']' || c === '}') { if (!depth) break; depth--; } else if (c === ',' && !depth) break; j++; }
        j++; ws();
        const one = literal(src, j);
        if (!one || one.template) { problems.push({ where, problem: 'tn() needs its one and other texts written out as plain strings' }); i = j; continue; }
        j = one.end; ws();
        if (src[j] !== ',') { problems.push({ where, problem: 'tn() needs both texts' }); i = j; continue; }
        j++; ws();
        const other = literal(src, j);
        if (!other || other.template) { problems.push({ where, problem: 'tn() needs its one and other texts written out as plain strings' }); i = j; continue; }
        found.push({ text: other.value, one: one.value, where, note });
        i = other.end; continue;
      }
      ws();
      const lit = literal(src, j);
      if (lit && lit.template) problems.push({ where, problem: 't() is given a template with ${…} in it: write {name} in the text and pass the value, t(\'… {name} …\', { name })' });
      else if (lit) {
        let e = lit.end; while (/\s/.test(src[e])) e++;
        if (src[e] === '+') problems.push({ where, problem: 't() is given strings joined with +: make it one text with {values} in it' });
        else found.push({ text: lit.value, where, note });
      }
      i = j; continue;
    }
    i++;
  }
  return { found, problems };
}

export function collect(root = ROOT): { strings: Record<string, Entry>; problems: Problem[] } {
  const all: Found[] = [], problems: Problem[] = [];
  for (const d of DIRS) for (const f of walk(path.join(root, d))) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    if (SKIP(rel)) continue;
    const r = scan(fs.readFileSync(f, 'utf8'), rel);
    all.push(...r.found); problems.push(...r.problems);
  }
  for (const s of tableStrings()) all.push({ text: s.text, where: s.where, note: s.note });
  const strings: Record<string, Entry> = {};
  for (const f of all) {
    if (!f.text.trim() || !/\p{L}/u.test(f.text)) continue;     // (nothing to translate: a dash, a symbol, a number)
    const e = strings[f.text] || (strings[f.text] = { where: [] });
    if (!e.where.includes(f.where)) e.where.push(f.where);
    if (f.one) {
      e.one = e.one || f.one;     // (a translation gives its own forms: the English for one may differ from call to call)
    }
    if (f.note && !e.note) e.note = f.note;
  }
  const sorted: Record<string, Entry> = {};
  for (const k of Object.keys(strings).sort((a, b) => a.localeCompare(b, 'en'))) sorted[k] = { ...strings[k], where: strings[k].where.sort() };
  return { strings: sorted, problems };
}

export const render = (strings: Record<string, Entry>) => JSON.stringify(strings, null, 1) + '\n';

function main(argv: string[]) {
  const { strings, problems } = collect();
  for (const p of problems) console.error(`${p.where}: ${p.problem}`);
  if (argv[0] === '--missing') {
    const code = argv[1];
    const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'core', 'i18n', 'locales', `${code}.json`), 'utf8')) as Record<string, unknown>;
    const missing = Object.keys(strings).filter((k) => !(k in cat));
    for (const k of missing) console.log(JSON.stringify(k));
    console.error(`${missing.length} of ${Object.keys(strings).length} not translated in ${code}`);
    return;
  }
  const text = render(strings);
  if (argv[0] === '--check') {
    const now = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (now !== text) { console.error('core/i18n/strings.json is out of date: run node bin/ec-strings.js'); process.exitCode = 1; }
    if (problems.length) process.exitCode = 1;
    return;
  }
  fs.writeFileSync(OUT, text);
  console.log(`${Object.keys(strings).length} strings in core/i18n/strings.json${problems.length ? `, ${problems.length} problems` : ''}`);
  if (problems.length) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2));
