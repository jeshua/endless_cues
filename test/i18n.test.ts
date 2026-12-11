// The app in other languages (core/i18n): strings looked up by their English, counted by each language's plural
// rules, the language picked from the system's, and every catalogue checked against the strings the code has.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { t, tn, setLanguage, pickLanguage, inSentence, LANGUAGES, PSEUDO, type Catalogue, type Plural } from '../core/i18n/i18n';
import { DIR, load } from '../core/i18n/catalogues';
import { scan, collect, render, type Entry } from '../bin/ec-strings';

const ROOT = path.join(__dirname, '..');

test('English is its own key; a string with no translation is shown in English', () => {
  setLanguage('en');
  assert.equal(t('Save'), 'Save');
  assert.equal(t('{name} is missing', { name: 'a.wav' }), 'a.wav is missing');
  setLanguage('de', { Save: 'Sichern', '{name} is missing': '{name} fehlt' });
  assert.equal(t('Save'), 'Sichern');
  assert.equal(t('{name} is missing', { name: 'a.wav' }), 'a.wav fehlt');
  assert.equal(t('Open…'), 'Open…');
  setLanguage('en');
});

test('a label inside a sentence: lower-case, but German keeps its nouns’ capitals', () => {
  setLanguage('en');
  assert.equal(inSentence('Firmware'), 'firmware');
  setLanguage('de');
  assert.equal(inSentence('Firmware'), 'Firmware');
  assert.equal(inSentence('Auf Pegel'), 'auf Pegel');
  assert.equal(inSentence('Dauer'), 'Dauer');
  setLanguage('fr');
  assert.equal(inSentence('Durée'), 'durée');
  setLanguage('en');
});

test('a count takes its language’s plural form; English falls back to one and other', () => {
  setLanguage('en');
  assert.equal(tn(1, 'One cue', '{n} cues'), 'One cue');
  assert.equal(tn(3, 'One cue', '{n} cues'), '3 cues');
  setLanguage('ko', { '{n} cues': { other: '큐 {n}개' } });
  assert.equal(tn(1, 'One cue', '{n} cues'), '큐 1개');
  // (French counts 0 as one: its own rules, not English's)
  setLanguage('fr', { '{n} cues': { one: '{n} cue', other: '{n} cues (fr)' } });
  assert.equal(tn(0, 'One cue', '{n} cues'), '0 cue', 'French counts 0 as one');
  assert.equal(tn(2, 'One cue', '{n} cues'), '2 cues (fr)');
  setLanguage('en');
});

test('the language: chosen, else the system’s nearest, else English', () => {
  assert.equal(pickLanguage('de', ['fr-FR']), 'de');
  assert.equal(pickLanguage(null, ['fr-CA', 'de']), 'fr');
  assert.equal(pickLanguage('', ['pt-PT']), 'pt-BR');
  assert.equal(pickLanguage(undefined, ['zh-CN']), 'zh-Hans');
  assert.equal(pickLanguage(undefined, ['zh-TW', 'ja-JP']), 'ja', 'traditional Chinese is not given simplified');
  assert.equal(pickLanguage('xx', ['sv-SE']), 'en');
  assert.equal(pickLanguage(PSEUDO), PSEUDO);
});

test('the pseudo-language marks every string and keeps its placeholders', () => {
  setLanguage(PSEUDO);
  const s = t('{name} is missing', { name: 'a.wav' });
  assert.match(s, /^\[a\.wav íš míššíñg·+\]$/);
  setLanguage('en');
});

test('the scanner: literals, notes, counts; templates and joins refused', () => {
  const r = scan(`a = t('Hi {x}', { x }); // i18n: a greeting\nb = tn(n, 'One', '{n} more'); c = t(\`x \${y}\`); d = t('a' + b); e = t(f.label); g = o.t('no');`, 'x.ts');
  assert.deepEqual(r.found.map((f) => [f.text, f.one, f.note]), [['Hi {x}', undefined, 'a greeting'], ['{n} more', 'One', undefined]]);
  assert.equal(r.problems.length, 2);
});

test('the code’s strings are all marked well, and core/i18n/strings.json is up to date (node bin/ec-strings.js)', () => {
  const { strings, problems } = collect(ROOT);
  assert.deepEqual(problems, []);
  assert.equal(fs.readFileSync(path.join(DIR, '..', 'strings.json'), 'utf8'), render(strings), 'run node bin/ec-strings.js');
});

const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('every catalogue: one per language offered, its keys strings the code has, its placeholders the English ones', () => {
  const strings = JSON.parse(fs.readFileSync(path.join(DIR, '..', 'strings.json'), 'utf8')) as Record<string, Entry>;
  for (const { code } of LANGUAGES) {
    if (code === 'en') continue;
    const file = path.join(DIR, `${code}.json`);
    assert.ok(fs.existsSync(file), `${code}.json`);
    const cat: Catalogue = load(code);
    for (const [key, value] of Object.entries(cat)) {
      assert.ok(key in strings, `${code}: "${key}" is no longer in the code`);
      const want = holes(key);
      const forms: string[] = typeof value === 'string' ? [value] : Object.values(value as Plural).filter((v): v is string => typeof v === 'string');
      if (typeof value !== 'string') assert.ok(strings[key].one !== undefined && (value as Plural).other, `${code}: "${key}" has plural forms but is not counted, or has no other form`);
      for (const f of forms) {
        const got = holes(f);
        // a plural form may leave out {n} ("one cue"); nothing else may be dropped, and nothing new added
        assert.deepEqual(got.filter((h) => h !== 'n'), want.filter((h) => h !== 'n'), `${code}: "${key}" → "${f}"`);
        if (!strings[key].one) assert.deepEqual(got, want, `${code}: "${key}" → "${f}"`);
      }
    }
  }
});
