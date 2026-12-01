/**
 * The mic rig's takes (docs/specs/19-mics.md, "Record and replay"): what each mic heard, raw, and what the rig sent.
 *
 * A take is a folder in the show folder, `recordings/<date>/<time>/`:
 *
 *   mic1 Lead.wav      one 16-bit mono WAV per strip: its input as it came in, before the trim, the clean-up and the
 *                      voice, so a take replayed through the strips can be heard with any voice and any settings
 *   rig out.wav        16-bit stereo: what the rig sent to its buses, after everything
 *   take.json          { version, started, rate, tracks: [{ key, name, file, channels, frames }], rig }
 *
 * Every file starts at the same moment and is as long as the others: a track with nothing coming in is written as
 * silence of its length. The WAV headers are written as the take ends, so a take cut short by a crash still has its
 * samples (and `readTake` reads its length from the file's size).
 *
 *   takeDir(showDir, when)                 where a new take goes (made, never one that is already there)
 *   new TakeWriter(dir, tracks, rate, rig) open its files; `write(key, pcm)` adds 16-bit samples; `close()` → TakeInfo
 *   readTake(dir)                          a take as written (its tracks' files checked), or throws why it cannot be read
 *   listTakes(showDir)                     the show's takes, newest first
 *
 * Node only (fs); no Electron.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface TakeTrack { key: string; name: string; channels: number }
export interface TakeInfo { version: 1; started: string; rate: number; tracks: (TakeTrack & { file: string; frames: number })[]; rig?: unknown }

const two = (n: number) => String(n).padStart(2, '0');
/** A file name safe on every platform. */
const safe = (s: string) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'track';

function header(bytes: number, rate: number, channels: number) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + bytes, 4); h.write('WAVEfmt ', 8, 'latin1'); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34); h.write('data', 36, 'latin1'); h.writeUInt32LE(bytes, 40);
  return h;
}

/** Where a new take goes: `<show>/recordings/<YYYY-MM-DD>/<HH-MM-SS>` (with -2, -3… if that is taken). Made. */
function takeDir(showDir: string, when = new Date()) {
  const day = `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}`;
  const base = path.join(showDir, 'recordings', day, `${two(when.getHours())}-${two(when.getMinutes())}-${two(when.getSeconds())}`);
  let dir = base;
  for (let n = 2; fs.existsSync(dir); n++) dir = `${base}-${n}`;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

class TakeWriter {
  declare dir: string; declare rate: number; declare rig: unknown; declare started: Date; declare closed: boolean;
  declare files: Map<string, TakeTrack & { file: string; fd: number; bytes: number }>;
  constructor(dir: string, tracks: TakeTrack[], rate: number, rig?: unknown) {
    this.dir = dir; this.rate = rate; this.rig = rig; this.started = new Date(); this.closed = false; this.files = new Map();
    fs.mkdirSync(dir, { recursive: true });
    const used = new Set<string>();
    for (const t of tracks) {
      let file = `${safe(t.name)}.wav`;
      for (let n = 2; used.has(file.toLowerCase()); n++) file = `${safe(t.name)} ${n}.wav`;
      used.add(file.toLowerCase());
      const fd = fs.openSync(path.join(dir, file), 'w');
      fs.writeSync(fd, header(0, rate, t.channels));
      this.files.set(t.key, { ...t, file, fd, bytes: 0 });
    }
  }
  /** 16-bit little-endian samples for one track (interleaved, as many channels as it has). */
  write(key: string, pcm: Uint8Array) {
    const f = this.files.get(key);
    if (!f || this.closed) return;
    fs.writeSync(f.fd, pcm);
    f.bytes += pcm.byteLength;
  }
  /** The rate, once the audio window has said it (it is the context's, not asked for). */
  setRate(rate: number) { if (rate > 0) this.rate = Math.round(rate); }
  /** Each track as long as the longest (silence after a track that had less), the headers written, take.json beside. */
  close(): TakeInfo {
    const frames = Math.max(0, ...[...this.files.values()].map((f) => f.bytes / (2 * f.channels)));
    const tracks: TakeInfo['tracks'] = [];
    for (const f of this.files.values()) {
      if (!this.closed) {
        const short = Math.round(frames - f.bytes / (2 * f.channels));
        if (short > 0) { const pad = Buffer.alloc(short * 2 * f.channels); fs.writeSync(f.fd, pad); f.bytes += pad.length; }
        fs.writeSync(f.fd, header(f.bytes, this.rate, f.channels), 0, 44, 0);
        fs.closeSync(f.fd);
      }
      tracks.push({ key: f.key, name: f.name, channels: f.channels, file: f.file, frames: Math.round(f.bytes / (2 * f.channels)) });
    }
    this.closed = true;
    const info: TakeInfo = { version: 1, started: this.started.toISOString(), rate: this.rate, tracks, ...(this.rig !== undefined ? { rig: this.rig } : {}) };
    fs.writeFileSync(path.join(this.dir, 'take.json'), JSON.stringify(info, null, 2));
    return info;
  }
}

/** A take as written: its take.json, each track's file there and its length from the file itself. */
function readTake(dir: string): TakeInfo {
  let info: TakeInfo;
  try { info = JSON.parse(fs.readFileSync(path.join(dir, 'take.json'), 'utf8')); }
  catch (err) { throw new Error(`not a take (no take.json in ${dir}): ${(err as Error).message}`); }
  if (!info || !Array.isArray(info.tracks) || !(info.rate > 0)) throw new Error(`not a take: ${dir}/take.json has no tracks or rate`);
  for (const t of info.tracks) {
    const f = path.join(dir, String(t.file));
    if (!fs.existsSync(f)) throw new Error(`the take's ${t.file} is not there`);
    t.frames = Math.max(0, Math.floor((fs.statSync(f).size - 44) / (2 * (t.channels || 1))));
  }
  return info;
}

/** The show's takes, newest first: { dir, name ("2026-12-01 21-04-10"), started, tracks }. */
function listTakes(showDir: string | null | undefined): { dir: string; name: string; started: string; tracks: number }[] {
  if (!showDir) return [];
  const root = path.join(showDir, 'recordings'), out: { dir: string; name: string; started: string; tracks: number }[] = [];
  let days: string[] = [];
  try { days = fs.readdirSync(root); } catch { return []; }
  for (const day of days) {
    let times: string[] = [];
    try { times = fs.readdirSync(path.join(root, day)); } catch { continue; }
    for (const t of times) {
      const dir = path.join(root, day, t);
      try { const info = JSON.parse(fs.readFileSync(path.join(dir, 'take.json'), 'utf8')) as TakeInfo; out.push({ dir, name: `${day} ${t}`, started: info.started, tracks: info.tracks.length }); } catch { /* not a take */ }
    }
  }
  return out.sort((a, b) => (a.name < b.name ? 1 : -1));
}

export { takeDir, TakeWriter, readTake, listTakes, header };
