// A fade's shape, chosen and drawn: linear, an S-curve, one of the two on a fader, or a curve of your own (click to
// add a point, drag it, double-click it to take it away). The arithmetic is core/audio/curves.ts; this draws the same
// curves (one on a fader as for a fade between 0 dB and silence: its points for that are core's).
import { html, useState, useRef, cx, t } from './lib.js';
import { faderPoints } from '../../core/audio/curves.js';
import type { Shape } from '../../core/show/types';

const W = 132, H = 54, PAD = 5;
/** A custom shape's points, [[x, y], …] from [0, 0] to [1, 1]. */
type Points = number[][];

const kindOf = (v: unknown) => (Array.isArray(v) ? 'custom' : v === 's-curve' || v === 'fader' || v === 'fader-linear' ? v : 'linear');
/** How far along a fade of this shape is at x (0–1): as shapeAt in core/audio/curves.ts. `falling`: a shape on a
 *  fader drawn for a fade down (it is not the same curve both ways). */
export function shapeAt(shape: Shape | Points | string | null | undefined, x: number, falling = false) {
  if (shape === 'fader' || shape === 'fader-linear') shape = faderPoints(shape, falling ? 0 : -60, falling ? -60 : 0, 129) as Points;
  if (Array.isArray(shape)) {
    for (let i = 1; i < shape.length; i++) { const [x0, y0] = shape[i - 1], [x1, y1] = shape[i]; if (x <= x1) return x1 > x0 ? y0 + (y1 - y0) * ((x - x0) / (x1 - x0)) : y1; }
    return 1;
  }
  return shape === 's-curve' ? (1 - Math.cos(Math.PI * x)) / 2 : x;
}

/** `falling`: drawn as a level on its way down (the same curve, the other way up), which is how it will be heard. */
export interface ShapeFieldProps { value: Shape | Points | string | null | undefined; onChange: (shape: string | Points) => void; falling?: boolean; mixed?: boolean }
export function ShapeField({ value, onChange, falling, mixed }: ShapeFieldProps) {
  const kind = kindOf(value);
  const [drag, setDrag] = useState<{ i: number; pts: Points } | null>(null);          // { i, pts } while a point is being moved
  const svg = useRef<SVGSVGElement>(null);
  const pts: Points | null = drag ? drag.pts : Array.isArray(value) ? value : null;
  const shape = pts || value;
  const px = (x: number) => PAD + x * (W - 2 * PAD);
  const py = (y: number) => (falling ? PAD + y * (H - 2 * PAD) : H - PAD - y * (H - 2 * PAD));
  const at = (e: PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, ((e.clientX - r.left) / r.width * W - PAD) / (W - 2 * PAD)));
    const yy = ((e.clientY - r.top) / r.height * H - PAD) / (H - 2 * PAD);
    return [Math.round(x * 1000) / 1000, Math.round(Math.max(0, Math.min(1, falling ? yy : 1 - yy)) * 1000) / 1000];
  };
  const line = Array.from({ length: 41 }, (_, i) => `${i ? 'L' : 'M'}${px(i / 40).toFixed(1)} ${py(shapeAt(shape, i / 40, falling)).toFixed(1)}`).join(' ');
  const down = (e: PointerEvent, i: number | null) => {
    if (kind !== 'custom') return;
    e.preventDefault(); e.stopPropagation();
    svg.current!.setPointerCapture(e.pointerId);
    if (i == null) {                                 // a click on the empty curve: a new point there
      const p = at(e), next = [...pts!.slice(1, -1), p].sort((a, b) => a[0] - b[0]);
      setDrag({ i: next.indexOf(p) + 1, pts: [[0, 0], ...next, [1, 1]] });
    } else setDrag({ i, pts: pts! });
  };
  const move = (e: PointerEvent) => {
    if (!drag) return;
    const p = at(e), lo = drag.pts[drag.i - 1][0] + 0.01, hi = drag.pts[drag.i + 1][0] - 0.01;
    setDrag({ i: drag.i, pts: drag.pts.map((q, k) => (k === drag.i ? [Math.max(lo, Math.min(hi, p[0])), p[1]] : q)) });
  };
  const up = () => { if (!drag) return; const next = drag.pts; setDrag(null); onChange(next); };
  return html`<div class="shapefield">
    <select value=${mixed ? '' : kind} onChange=${(e: Event) => onChange((e.target as HTMLSelectElement).value)}>
      ${mixed ? html`<option value="">${t('(mixed)')}</option>` : null}
      <option value="linear">${t('Linear')}</option><option value="s-curve">${t('S-curve')}</option><option value="fader">${t('S-curve on a fader')}</option>
      <option value="fader-linear">${t('Linear on a fader')}</option><option value="custom">${t('Custom')}</option></select>
    <svg ref=${svg} class=${cx('shape', kind === 'custom' && 'custom')} viewBox=${`0 0 ${W} ${H}`} width=${W} height=${H}
         onPointerDown=${(e: PointerEvent) => down(e, null)} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up}>
      <title>${kind === 'custom' ? t('Click: add a point. Drag: move. Double-click: remove.') : falling ? t('The level, falling') : t('The level, rising')}</title>
      <rect x="0.5" y="0.5" width=${W - 1} height=${H - 1} rx="4" class="sbox" />
      <path class="sline" d=${line} />
      ${kind === 'custom' ? pts!.slice(1, -1).map((p, i) => html`<circle class=${cx('spoint', drag && drag.i === i + 1 && 'on')} cx=${px(p[0])} cy=${py(p[1])} r="4"
        onPointerDown=${(e: PointerEvent) => down(e, i + 1)} onDblClick=${(e: MouseEvent) => { e.stopPropagation(); const next = pts!.filter((_, k) => k !== i + 1); onChange(next); }} />`) : null}
    </svg>
  </div>`;
}
