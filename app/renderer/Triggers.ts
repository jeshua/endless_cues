// What starts a cue besides GO, for the whole show: the table of every trigger (Settings ▸ Integrations ▸ Triggers), and the
// timecode card (Settings ▸ Integrations ▸ Network). Both only draw what the host worked out (core/show/triggers.ts,
// core/timecode/transport.ts).
import { html, edit, cx, t, tn } from './lib.js';
import type { State } from './lib.js';
import type { TriggerRow } from '../../core/show/triggers';

const set = (path: string, value: unknown, label?: string) => edit([{ op: 'show.set', path, value }], label || path.split('.').pop());
const KIND: Record<string, string> = { hotkey: 'Hotkey', osc: 'OSC', midi: 'MIDI', clock: 'Clock', timecode: 'Timecode' };
/** A kind of trigger as the table names it (KIND gives the order). */
const kindLabel = (k: string) => (({ hotkey: t('Hotkey'), osc: 'OSC', midi: 'MIDI', clock: t('Clock'), timecode: t('Timecode') } as Record<string, string>)[k] || k);
const RATES = () => [['24', '24'], ['25', '25'], ['29.97df', t('29.97 drop')], ['30', '30']];   // i18n: a timecode rate, 29.97 frames a second with drop frame

/** Every trigger in the show, by kind, with whatever else each would set off beside its own cue. */
/** A trigger as the host lists it (core/show/triggers.ts): the cue it starts, or what it does to the show. */
export type { TriggerRow };

export function TriggersPane({ s }: { s: State }) {
  const rows: TriggerRow[] = s.triggers || [];
  const clashing = rows.filter((r) => r.clash.length).length, bad = rows.filter((r) => r.bad).length;
  const order = Object.keys(KIND);
  const sorted = [...rows].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.text.localeCompare(b.text, undefined, { numeric: true }));
  const counts = [t('{n} in all', { n: rows.length }), clashing ? t('{n} shared', { n: clashing }) : '', bad ? t('{n} cannot work', { n: bad }) : ''].filter(Boolean).join('; ');
  return html`<h2>${t('Triggers')}</h2><p class="lede">${t('What starts a cue besides GO. Set on each cue’s Triggers tab.')}
    ${rows.length ? ` ${counts}.` : ''}</p>
    ${rows.length ? html`<div class="tablelike trig-table">
      <div class="tr head"><span>${t('Kind')}</span><span>${t('Trigger')}</span><span>${t('Starts')}</span><span>${t('Also sets off')}</span></div>
      ${sorted.map((r, i) => html`<div class=${cx('tr', (r.clash.length || r.bad) && 'marked')} key=${i} data-trigger=${r.kind}>
        <span class="dim">${kindLabel(r.kind)}</span>
        <span class="mono">${r.text}</span>
        <span>${r.id ? html`${r.number ? html`<b>${r.number}</b> · ` : ''}${r.name}${(s.doc.lists || []).length > 1 ? html` <span class="dim">(${r.list})</span>` : ''}` : html`<i>${r.what}</i> <span class="dim">${t('(the show)')}</span>`}</span>
        <span>${r.bad ? html`<span>${t('Cannot work: {why}', { why: r.bad })}</span>` : r.clash.length ? html`<b>${r.clash.join(', ')}</b>` : html`<span class="dim">—</span>`}</span>
      </div>`)}
    </div>` : html`<div class="nothing">${t('No cue has a trigger. Add one on a cue’s Triggers tab.')}</div>`}
    ${clashing ? html`<p class="dim" style="margin-top:12px">${t('Cues that share a trigger all start.')}</p>` : null}`;
}

/** Timecode: what is going out (Timecode cues), and incoming timecode the show chases. */
export function TimecodeCard({ s }: { s: State }) {
  const cfg = s.doc.settings.timecode || {}, tc = s.timecode || { out: [], in: null, triggers: 0 };
  const src = cfg.source || 'off';
  const running = tc.in && tc.in.running;
  const up = (k: string, v: unknown) => set(`settings.timecode.${k}`, v, 'timecode');
  return html`<div class="card" data-card="timecode">
    <div class="ch"><b>${t('Timecode')}</b><span class="st">${src === 'off' ? t('not chasing') : html`<span class=${cx('dot', running && 'go')}></span>${tc.in ? html`<span class="mono" data-tc-in>${tc.in.text}</span> · ${RATES().find((r) => r[0] === tc.in!.rate)![1]} fps · ${running ? t('running') : t('stopped')}` : src === 'mtc' ? t('waiting for MTC on any MIDI input') : t('waiting for LTC')}`}</span></div>
    <p>${t('Timecode cues send MTC or LTC.')} ${tc.triggers ? tn(tc.triggers, 'When chasing, {n} cue with a Timecode trigger starts as its time passes.', 'When chasing, {n} cues with a Timecode trigger start as their time passes.') : t('When chasing, cues with a Timecode trigger start as their time passes.')}${tc.out.length ? html` ${t('Going out now:')} ${tc.out.filter((o) => o.text).map((o) => html`<span class="mono">${o.text}</span> ${o.kind === 'ltc' ? 'LTC' : 'MTC'}${o.paused ? t(', held') : ''} `)}` : ''}</p>
    <div class="cfg">
      <div title=${t('MTC: any MIDI input. LTC: an audio input')}><label>${t('Chase')}</label><div class="seg">${[['off', t('Off')], ['mtc', 'MTC'], ['ltc', 'LTC']].map(([v, l]) => html`<button class=${cx(src === v && 'on')} data-chase=${v} onClick=${() => up('source', v)}>${l}</button>`)}</div></div>
      <div><label>${t('Triggers are written at')}</label><select value=${cfg.rate || '30'} onChange=${(e: Event) => up('rate', (e.target as HTMLSelectElement).value)}>${RATES().map(([v, l]) => html`<option value=${v}>${l} fps</option>`)}</select></div>
      ${src === 'ltc' ? html`<div><label>${t('LTC input')}</label><select value=${cfg.input || ''} onChange=${(e: Event) => up('input', (e.target as HTMLSelectElement).value)}>
          <option value="">${t('This computer’s default input')}</option>${cfg.input && !(s.mixer.inputs || []).includes(cfg.input) ? html`<option value=${cfg.input}>${t('{name} (not connected)', { name: cfg.input })}</option>` : null}${(s.mixer.inputs || []).map((n) => html`<option value=${n}>${n}</option>`)}</select></div>
        <div><label>${t('Input channel')}</label><select value=${Number(cfg.channel) || 1} onChange=${(e: Event) => up('channel', Number((e.target as HTMLSelectElement).value))}>${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => html`<option value=${n}>${n}</option>`)}</select></div>` : null}
      ${src !== 'off' ? html`<div title=${t('Timecode arriving mid-cue starts that cue part way in')}><label>${t('Start part way in')}</label><button class=${cx('switch', cfg.catchUp !== false && 'on')} onClick=${() => up('catchUp', cfg.catchUp === false)}></button></div>
        <div title=${t('It stands on the next cue timecode will start')}><label>${t('Playhead follows')}</label><button class=${cx('switch', cfg.follow !== false && 'on')} onClick=${() => up('follow', cfg.follow === false)}></button></div>` : null}
    </div>
    ${tc.ltcInError && src === 'ltc' ? html`<div class="problem" style="margin-top:10px">${t('LTC cannot be heard: {why}.', { why: tc.ltcInError })}</div>` : null}
  </div>`;
}
