/** The catalogues on disk (`locales/<code>.json`), read by the main process and handed to the window (i18n.ts). */

import fs from 'node:fs';
import path from 'node:path';
import { LANGUAGES, type Catalogue } from './i18n';

export const DIR = path.join(__dirname, 'locales');

/** A language's catalogue: English and a language with no file yet have none (every string shown in English). */
export function load(code: string): Catalogue {
  if (code === 'en' || !LANGUAGES.some((l) => l.code === code)) return {};
  try { return JSON.parse(fs.readFileSync(path.join(DIR, `${code}.json`), 'utf8')) as Catalogue; } catch { return {}; }
}
