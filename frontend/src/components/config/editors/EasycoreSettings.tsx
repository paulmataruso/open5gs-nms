// UI for the settings only the EasyCore core understands. Every section is
// rendered by its editor only when the host runs EasyCore (useCoreStack), and
// every NF reads these once at start, so Apply restarts it.
import { Plus, X } from 'lucide-react';
import {
  S2B_NUMBER_FIELDS, setS2b, parseWholeNumber, restartCounterOn, restartCounterValue,
  RES_PRIO_OPTIONS, reservationPriorityProblems, AMF_NAS_TIMERS, TIMER_MAX_SECONDS, setTimer,
  type S2bBlock, type ReservationPriority, type TimeBlock,
} from './easycore-settings';

const H3 = 'text-sm font-semibold font-display text-nms-accent mb-1';
const HELP = 'text-xs text-nms-text-dim';

function Toggle({ id, label, checked, disabled, onChange, help }: {
  id: string; label: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; help: string;
}): JSX.Element {
  return (
    <div className="flex items-start gap-3">
      <input id={id} type="checkbox" className="nms-checkbox mt-0.5" checked={checked} disabled={disabled}
        onChange={(e) => onChange(e.target.checked)} />
      <div>
        <label htmlFor={id} className="text-sm font-medium text-nms-text">{label}</label>
        <p className={HELP}>{help}</p>
      </div>
    </div>
  );
}

// ── GTP-C restart counter (SMF, SGW-C, MME) ────────────────────────────────

export function RestartCounterToggle({ nf, gtpc, loaded, onChange }: {
  nf: string;
  gtpc: { restart_counter?: unknown } | null | undefined;
  loaded: unknown;
  /** The new restart_counter value (false, or null/undefined to remove it). */
  onChange: (value: false | null | undefined) => void;
}): JSX.Element {
  return (
    <div>
      <h3 className={H3}>GTP-C Restart Counter</h3>
      <Toggle
        id={`${nf}-gtpc-restart-counter`}
        label="Send a TS 23.007 Restart Counter"
        checked={restartCounterOn(gtpc)}
        onChange={(on) => onChange(restartCounterValue(on, loaded))}
        help={`The ${nf.toUpperCase()} keeps a counter, adds one each start, and sends it in Echo and Create Session so peers can tell it restarted. Turning it off is the stock Open5GS behaviour.`}
      />
    </div>
  );
}

// ── SMF S2b ────────────────────────────────────────────────────────────────

export function S2bSection({ s2b, loaded, restartCounter, onChange }: {
  s2b: S2bBlock | null | undefined;
  loaded: unknown;
  restartCounter: boolean;
  onChange: (next: S2bBlock | null | undefined) => void;
}): JSX.Element {
  const set = (key: keyof S2bBlock, value: boolean | number | 'unset'): void => onChange(setS2b(s2b, key, value, loaded));
  const echo = typeof s2b?.echo_interval === 'number' ? s2b.echo_interval : undefined;
  return (
    <div>
      <h3 className={H3}>VoWiFi ePDG Peers (S2b)</h3>
      <p className={`${HELP} mb-3`}>
        How the SMF treats ePDG sessions (EPC GTPv2 sessions with RAT type WLAN). Only matters when VoWiFi is in use.
      </p>
      <div className="space-y-3">
        <Toggle id="smf-s2b-replace-cross-peer" label="Replace a session that moved to another ePDG"
          checked={s2b?.replace_cross_peer === true} onChange={(v) => set('replace_cross_peer', v)}
          help="When an ePDG re-creates a session another ePDG still holds, release the old one once the new one is authorised, so the UPF, PCRF and AAA do not keep it." />
        <Toggle id="smf-s2b-peer-restart-cleanup" label="Release sessions when an ePDG restarts"
          checked={s2b?.peer_restart_cleanup === true} disabled={!restartCounter}
          onChange={(v) => set('peer_restart_cleanup', v)}
          help={restartCounter
            ? "Release an ePDG's sessions when its Restart Counter changes."
            : 'Needs the GTP-C Restart Counter (above) turned on.'} />
        <div className="grid grid-cols-2 gap-4">
          {S2B_NUMBER_FIELDS.map((f) => {
            const id = `smf-s2b-${f.key}`;
            const v = s2b?.[f.key];
            return (
              <div key={f.key}>
                <label htmlFor={id} className="nms-label">{f.label}</label>
                <input id={id} type="number" inputMode="numeric" min={f.min} max={f.max}
                  className="nms-input font-mono text-sm w-full" placeholder={f.placeholder}
                  value={typeof v === 'number' ? String(v) : ''}
                  onChange={(e) => {
                    const parsed = parseWholeNumber(e.target.value, f.min, f.max);
                    if (parsed !== null) set(f.key, parsed);
                  }} />
                <p className={`${HELP} mt-1`}>{f.help}</p>
              </div>
            );
          })}
        </div>
        {echo !== undefined && echo < 60 && typeof s2b?.path_failure_hold === 'number' && s2b.path_failure_hold > 0 && (
          <p className="text-xs text-nms-amber">An Echo interval under 60 seconds is shorter than TS 23.007 recommends.</p>
        )}
      </div>
    </div>
  );
}

// ── PCF reservation priorities ─────────────────────────────────────────────

export function ReservationPrioritiesSection({ rows, loaded, onChange }: {
  rows: ReservationPriority[] | null | undefined;
  loaded: unknown;
  onChange: (next: ReservationPriority[] | null | undefined) => void;
}): JSX.Element {
  const list = rows ?? [];
  const write = (next: ReservationPriority[]): void =>
    onChange(next.length > 0 ? next : (loaded === undefined ? undefined : null));
  const problems = reservationPriorityProblems(list);
  return (
    <div>
      <h3 className={H3}>AF Reservation Priority → ARP</h3>
      <p className={`${HELP} mb-3`}>
        Maps the reservation priority the P-CSCF sends over N5 (VoNR) to the ARP priority level of the media bearer
        (1 is highest). An unmapped priority keeps the default ARP.
      </p>
      <div className="space-y-2">
        {list.map((r, i) => (
          <div key={i} className="flex items-center gap-2">
            <select aria-label={`Reservation priority ${i + 1}`} className="nms-input text-sm w-36"
              value={r.res_prio ?? ''}
              onChange={(e) => write(list.map((x, j) => (j === i ? { ...x, res_prio: e.target.value } : x)))}>
              <option value="" disabled>Choose…</option>
              {RES_PRIO_OPTIONS.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            <span className="text-xs text-nms-text-dim">→ ARP</span>
            <input aria-label={`ARP priority level ${i + 1}`} type="number" min={1} max={15}
              className="nms-input font-mono text-sm w-24" value={r.priority_level ?? ''}
              onChange={(e) => {
                const parsed = parseWholeNumber(e.target.value, 1, 15);
                if (parsed === null) return;
                write(list.map((x, j) => (j === i ? { ...x, priority_level: parsed === 'unset' ? undefined : parsed } : x)));
              }} />
            <button type="button" className="nms-btn-ghost p-1" aria-label={`Remove reservation priority mapping ${i + 1}`}
              onClick={() => write(list.filter((_, j) => j !== i))}><X className="w-4 h-4" /></button>
          </div>
        ))}
        <button type="button" className="nms-btn-ghost text-xs flex items-center gap-1"
          onClick={() => write([...list, { res_prio: RES_PRIO_OPTIONS.find((p) => !list.some((x) => x.res_prio === p)), priority_level: 1 }])}>
          <Plus className="w-3 h-3" /> Add mapping
        </button>
        {problems.length > 0 && (
          <ul className="text-xs text-nms-amber list-disc pl-4">
            {problems.map((p) => <li key={p}>{p} — the PCF ignores this row.</li>)}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── AMF NAS timers ─────────────────────────────────────────────────────────

// Kept outside the component: the AMF editor remounts on every edit, and a
// disclosure that reset to closed would snap shut after each keystroke.
let amfTimersOpen = false;

export function AmfNasTimersSection({ time, loaded, onChange }: {
  time: TimeBlock | null | undefined;
  loaded: TimeBlock | null | undefined;
  onChange: (next: TimeBlock | null | undefined) => void;
}): JSX.Element {
  return (
    <details className="group" open={amfTimersOpen}
      onToggle={(e) => { amfTimersOpen = (e.currentTarget as HTMLDetailsElement).open; }}>
      <summary className={`${H3} cursor-pointer`}>NAS Timers (advanced)</summary>
      <p className={`${HELP} mb-3 mt-1`}>
        Seconds. Leave blank for the built-in value shown. Only the duration is configurable, not the retry count.
      </p>
      <div className="grid grid-cols-4 gap-4">
        {AMF_NAS_TIMERS.map((t) => {
          const id = `amf-time-${t.key}`;
          const v = time?.[t.key]?.value;
          return (
            <div key={t.key}>
              <label htmlFor={id} className="nms-label">{t.label}</label>
              <input id={id} type="number" inputMode="numeric" min={t.min} max={TIMER_MAX_SECONDS}
                className="nms-input font-mono text-sm w-full" placeholder={String(t.defaultSeconds)}
                value={typeof v === 'number' ? String(v) : ''}
                onChange={(e) => {
                  const parsed = parseWholeNumber(e.target.value, t.min, TIMER_MAX_SECONDS);
                  if (parsed !== null) onChange(setTimer(time, t.key, parsed, loaded));
                }} />
              <p className={`${HELP} mt-1`}>{t.help}</p>
            </div>
          );
        })}
      </div>
    </details>
  );
}
