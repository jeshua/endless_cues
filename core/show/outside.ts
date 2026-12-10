/**
 * A show changed outside the app: show.json written by someone else (a person in an editor, Claude Code, a script)
 * while the show is open (docs/agents.md).
 *
 * What changed outside is what differs between the file as the app last saw it (`seen`: as it saved or read it)
 * and the file now (`disk`). Only those changes are brought onto the show as it is in the app (`current`), each by
 * take.ts, so the person's own unsaved changes are kept: a cue renamed outside and a level changed in the window
 * both stand. A change that cannot be brought across on its own (a list added, say) is skipped and said; when
 * everything outside is like that, the file as a whole is offered instead, which takes the person's unsaved changes
 * with it, and `whole` says so. The result is a proposal's show, for review (or for applying at once, when the person
 * has said so).
 */
import { diffShows } from './diff';
import { take, keyOf, alone } from './take';
import type { Change } from './diff';
import type { ShowDoc } from './types';

export interface Outside { doc: ShowDoc; changes: Change[]; skipped: Change[]; whole: boolean }

/** The outside changes (`seen` → `disk`) brought onto `current`; null when nothing outside changed anything. */
function outsideChange(seen: ShowDoc, disk: ShowDoc, current: ShowDoc): Outside | null {
  const outside = diffShows(seen, disk);
  if (!outside.length) return null;
  const skipped: Change[] = [];
  let doc = current;
  // one change at a time, each against the show as the ones before it left it, so one that does not fit stops only itself
  for (const k of [...new Set(outside.filter(alone).map(keyOf))]) {
    if (!diffShows(doc, disk).some((c) => keyOf(c) === k)) continue;      // (made in the window too, already the same)
    try { doc = take(doc, disk, [k]).doc; } catch { skipped.push(...outside.filter((c) => keyOf(c) === k)); }
  }
  skipped.push(...outside.filter((c) => !alone(c)));
  const changes = diffShows(current, doc);
  if (changes.length) return { doc, changes, skipped, whole: false };
  // nothing could be brought across a change at a time: the file as it is, whole
  const all = diffShows(current, disk);
  return all.length ? { doc: disk, changes: all, skipped: [], whole: true } : null;
}

export { outsideChange };
