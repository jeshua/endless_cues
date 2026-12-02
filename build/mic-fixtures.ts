/**
 * The mic front's and the ceiling's own output, from the TypeScript kernels (core/audio/chain.ts), for the native
 * engine's parity test (native/audio/tests/mic_parity.rs): the same signals through `MicFront` and `Ceiling` here and
 * in Rust must agree to the sample.
 *
 *   node build/mic-fixtures.js          (after npm run build) writes native/audio/tests/fixtures/mic/
 *
 * Each case is `<name>.in.f32` (mono, or interleaved stereo for the ceiling), `<name>.out.f32`, and a line in
 * cases.json: its rate, the settings, and (for a retune) the sample at which new settings were given. Little-endian
 * f32. Run it again whenever a kernel changes; the Rust test then says whether the port still matches.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as chain from '../core/audio/chain';

const OUT = path.join(__dirname, '..', 'native', 'audio', 'tests', 'fixtures', 'mic');

/** A voice-like test signal: a harmonic tone that comes and goes at a speaking rate, a hiss burst (an /s/), a shout,
 *  silence, and noise under it all. From a fixed seed: the same every time. */
function speechish(sr: number, secs: number) {
  const n = Math.round(sr * secs), x = new Float32Array(n);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2147483648 - 1; };
  let hp = 0, prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const syll = Math.max(0, Math.sin(2 * Math.PI * 3.1 * t)) ** 2;            // syllables at about six a second
    const f0 = 170 + 25 * Math.sin(2 * Math.PI * 0.7 * t);
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
    let level = 0.05 * syll;
    if (t > secs * 0.55 && t < secs * 0.7) level = 0.5 * syll;                 // a shout
    if (t > secs * 0.85) level = 0;                                            // silence (the expander's turn)
    const noise = rnd();
    hp = 0.85 * (hp + noise - prev); prev = noise;                             // a bright noise for the /s/
    const s = t > secs * 0.3 && t < secs * 0.38 ? 0.12 * hp : 0;
    x[i] = v * level + s + 0.0008 * noise;
  }
  return x;
}

function writeF32(file: string, a: Float32Array) { fs.writeFileSync(path.join(OUT, file), Buffer.from(a.buffer, a.byteOffset, a.byteLength)); }

type FrontSet = Record<string, number | boolean>;
interface Case { name: string; sr: number; kind: 'front' | 'ceiling'; set: FrontSet | { db: number }; at?: number; then?: FrontSet }

const CASES: Case[] = [
  { name: 'front-default-48k', sr: 48000, kind: 'front', set: {} },
  { name: 'front-default-44k', sr: 44100, kind: 'front', set: {} },
  { name: 'front-hot-48k', sr: 48000, kind: 'front', set: { trim: 12, lowCut: 150, cpThreshold: -28, cpRatio: 4, cpMakeup: 3, dsThreshold: -40 } },
  { name: 'front-off-48k', sr: 48000, kind: 'front', set: { lowCut: 0, expander: false, deesser: false, comp: false, trim: -6 } },
  { name: 'front-retune-48k', sr: 48000, kind: 'front', set: {}, at: 7000, then: { lowCut: 160, dsHz: 7000, cpRelease: 250 } },
  { name: 'front-cutin-48k', sr: 48000, kind: 'front', set: { lowCut: 0 }, at: 9000, then: { lowCut: 120 } },
  { name: 'ceiling-48k', sr: 48000, kind: 'ceiling', set: { db: -6 } },
];

fs.mkdirSync(OUT, { recursive: true });
const index: object[] = [];
for (const c of CASES) {
  const mono = speechish(c.sr, 0.4);
  if (c.kind === 'front') {
    const k = new chain.MicFront({ sampleRate: c.sr, ...c.set });
    const out = new Float32Array(mono.length);
    const at = c.at ?? mono.length;
    // (in blocks of 128, as a worklet is run)
    for (let i = 0; i < mono.length; i += 128) {
      if (c.then && i === Math.floor(at / 128) * 128) k.set(c.then);
      const n = Math.min(128, mono.length - i), o = new Float32Array(n);
      k.process([mono.subarray(i, i + n)], [o]);
      out.set(o, i);
    }
    writeF32(`${c.name}.in.f32`, mono);
    writeF32(`${c.name}.out.f32`, out);
    index.push({ name: c.name, sr: c.sr, kind: c.kind, set: c.set, ...(c.then ? { at: Math.floor((c.at ?? 0) / 128) * 128, then: c.then } : {}) });
  } else {
    // stereo, loud: the right a little louder and later than the left
    const n = mono.length, l = new Float32Array(n), r = new Float32Array(n), inter = new Float32Array(n * 2), outI = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { l[i] = mono[i] * 4; r[i] = (i > 40 ? mono[i - 40] : 0) * 5; inter[2 * i] = l[i]; inter[2 * i + 1] = r[i]; }
    const k = new chain.Ceiling({ sampleRate: c.sr, ...c.set });
    for (let i = 0; i < n; i += 128) {
      const m = Math.min(128, n - i), ol = new Float32Array(m), or = new Float32Array(m);
      k.process([l.subarray(i, i + m), r.subarray(i, i + m)], [ol, or]);
      for (let j = 0; j < m; j++) { outI[2 * (i + j)] = ol[j]; outI[2 * (i + j) + 1] = or[j]; }
    }
    writeF32(`${c.name}.in.f32`, inter);
    writeF32(`${c.name}.out.f32`, outI);
    index.push({ name: c.name, sr: c.sr, kind: c.kind, set: c.set });
  }
}
fs.writeFileSync(path.join(OUT, 'cases.json'), JSON.stringify(index, null, 1) + '\n');
console.log(`wrote ${CASES.length} cases to ${path.relative(process.cwd(), OUT)}`);
