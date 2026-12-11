/**
 * A Script cue's script: a short list of show commands, run in order.
 *
 *   # the storm, by hand
 *   /cue/12/start
 *   wait 2.5
 *   /cue/13/stop
 *   /playhead/20
 *
 * It is NOT a programming language, and that is the design. QLab's Script cue
 * runs AppleScript, which can do anything the person at the keyboard can; a
 * show file here may come from anyone (a download, an email, an assistant), and
 * opening one must never be a way to run code with the app's powers. So a
 * script can only say what an operator's own hands could do to THIS show's
 * transport: start, stop, pause and resume cues, press GO, move the playhead,
 * panic, and wait. No files, no network of its own, no editing, no saving, no
 * loops, no variables. Everything it does is a line a person can read.
 *
 * The words are the OSC control module's (app/main/modules/osc-control.ts), so
 * whoever has driven the app from a Stream Deck already knows them, and a line
 * can be copied from one to the other:
 *
 *   /go                                  GO, as the button does
 *   /panic   /pause   /resume            everything
 *   /playhead/<number>   /playhead/next   /playhead/previous
 *   /cue/<number>/start                  (also: go, preview, stop, hardStop, panic, pause, resume, togglePause)
 *   /cue_id/<id>/start                   the same, naming the cue by its id
 *   wait <seconds>                       1.5, or 1:30
 *   # a note                             (and blank lines) are skipped
 *
 * parse() never throws: a line it cannot read is reported with its number and
 * left out of the steps, and show.ts lists it among the cue's problems.
 */
import { parseSmart } from './cue-types';
import { t } from '../i18n/i18n';

/** One step of a script: what the engine is asked to do, from which line. */
export interface Step { line: number; do: string; secs?: number; step?: number; number?: string; id?: string }
/** A line that could not be read. */
export interface ScriptError { line: number; why: string }

const MAX_LINES = 200;
/** A cue's verb -> what the engine is asked to do (the same meanings the OSC control module gives them). */
const VERBS: Record<string, string> = { start: 'start', go: 'start', preview: 'preview', stop: 'stop', hardStop: 'stop', panic: 'stop', pause: 'pause', hardPause: 'pause', resume: 'resume', togglePause: 'toggle' };
const ALL: Record<string, string> = { '/go': 'go', '/panic': 'panic', '/pause': 'pause-all', '/resume': 'resume-all' };

function parse(text: unknown): { steps: Step[]; errors: ScriptError[] } {
  const steps: Step[] = [], errors: ScriptError[] = [];
  const lines = String(text || '').split(/\r?\n/);
  let full = false;                 // (the line saying a script is too long, said once)
  lines.forEach((raw, i) => {
    const line = i + 1, s = raw.trim();
    if (!s || s.startsWith('#')) return;
    const bad = (why: string) => errors.push({ line, why });
    if (steps.length >= MAX_LINES) { if (steps.length === MAX_LINES && !full) { full = true; bad(t('a script has at most {max} steps', { max: MAX_LINES })); } return; }
    const w = /^wait\s+(\S+)\s*(?:s|secs?|seconds?)?$/i.exec(s);
    if (w) { const secs = parseSmart('seconds', w[1]); if (Number.isFinite(secs) && secs >= 0) steps.push({ line, do: 'wait', secs }); else bad(t('“{text}” is not a time (wait 2, wait 1.5, wait 1:30)', { text: w[1] })); return; }      // i18n: “wait” is typed as is, in English
    if (!s.startsWith('/')) { bad(t('“{text}” is not a command: a line is "wait <seconds>" or an address such as /cue/12/start', { text: s.split(/\s+/)[0] })); return; }      // i18n: “wait” is typed as is, in English
    if (/\s/.test(s)) { bad(t('a command takes no arguments here: write the cue’s number in the address (/cue/12/start)')); return; }
    if (ALL[s]) { steps.push({ line, do: ALL[s] }); return; }
    const parts = s.split('/').slice(1).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    if (parts[0] === 'playhead' && parts.length === 2 && parts[1]) {
      if (parts[1] === 'next' || parts[1] === 'previous') steps.push({ line, do: 'move', step: parts[1] === 'next' ? 1 : -1 });
      else steps.push({ line, do: 'playhead', number: parts[1] });
      return;
    }
    if ((parts[0] === 'cue' || parts[0] === 'cue_id') && parts.length === 3 && parts[1]) {
      const verb = VERBS[parts[2]];
      if (!verb) { bad(t('“{verb}” is not something a script can do to a cue ({verbs})', { verb: parts[2], verbs: Object.keys(VERBS).join(', ') })); return; }
      steps.push({ line, do: verb, ...(parts[0] === 'cue' ? { number: parts[1] } : { id: parts[1] }) });
      return;
    }
    bad(t('{text} is not a command a script can run (/go, /panic, /pause, /resume, /playhead/<number>, /cue/<number>/start …, wait <seconds>)', { text: s }));
  });
  return { steps, errors };
}

/** How long a script takes: the sum of its waits. */
const lengthOf = (steps: Step[]) => steps.reduce((n, s) => n + (s.do === 'wait' ? s.secs! : 0), 0);

export { parse, lengthOf, VERBS, MAX_LINES };
