import { useEffect, useState, useMemo, useCallback } from 'react';
import { Radio, Activity, Users, Circle, Wifi, Network, Shield, ChevronRight, ArrowUp, ArrowDown, Pencil, Check, X, Map, Server, ArrowRight, Filter, Tag, ShieldOff, ShieldAlert, UserX, UserCheck, Pin, Lock, Unlock, RotateCcw, ChevronDown, Layers } from 'lucide-react';
import { useTopologyStore } from '../../stores';
import { radioTagsApi, radioBlockApi, gnbBlockApi, configApi, type RadioTagFull } from '../../api';
import { getBlockedUes, blockUe, unblockUe, deregisterUe } from '../../api/ueBlock';
import { ConfirmModal } from '../common/ConfirmModal';
import { imsApi } from '../../api/ims';
import { useAuth } from '../../contexts/auth-context';
import toast from 'react-hot-toast';
import { clsx } from 'clsx';
import { FEATURES } from '../../config/features';
import { gsmApi, type BtsEntry, type GsmSignalSample, type PdpContext } from '../../api/gsm';
import { hnbgwApi, parseHnbList, type RegisteredHnb } from '../../api/hnbgw';
import { pstnApi } from '../../api/pstn';
import { asterisk2gApi } from '../../api/asterisk-2g';
import { vowifiApi } from '../../api/vowifi';
import { secgwApi } from '../../api/secgw';
import { ocsApi } from '../../api/ocs';
import { smsApi } from '../../api/sms';
import { mmsApi } from '../../api/mms';
import { Signal } from 'lucide-react';
import { useEscapeKey } from '../../hooks/useKeyboardA11y';
import {
  groupRadioRows, RADIO_GROUP_KINDS,
  type RadioGroupKind, type RadioGroup,
} from './radio-grouping';
import { buildIPTable, buildConnectionPairs } from './ran-tables';
import type { IPRow } from './ran-tables';

interface RANPageProps {
  onNavigateToSubscriber?: (imsi: string) => void;
}

interface ConnectedRadio {
  ip: string;
  numConnectedUes: number;
  setupSuccess: boolean;
  plmn?: string;
  // MME/AMF's own live count — ECM/CM-CONNECTED UEs only. Confirmed against Open5GS's real
  // source (src/mme/enb-info.c): this is a live walk of the eNB's/gNB's own currently-attached
  // UE-context list, which is unconditionally emptied the instant a UE goes idle (that's what
  // idle IS — no active S1AP/NGAP UE context) — it can never include idle UEs, no matter what
  // an earlier comment here claimed. The per-radio card's own "total UEs" stat is derived
  // separately from the actual matched UE list (which does include idle, each carrying a
  // last-known radioIp) rather than from this field — see buildRadioRows's totalUeCount.
  //
  // Baicells-only — the radio's own TR-069-reported RRC-connected count, shown as a secondary
  // annotation alongside numConnectedUes since the two can legitimately disagree (different
  // sampling instant, different definition of "connected"). Undefined for non-Baicells radios/gNodeBs.
  selfReportedUeCount?: number | null;
}

interface UeApnSession {
  apn: string;
  ip: string;
}

interface ActiveUE {
  // Primary session — mirrors sessions[0]. Kept for any place that only
  // needs a single at-a-glance value.
  ip: string;
  imsi: string;
  cmState?: string;
  dnn?: string;
  apn?: string;
  // Every concurrent PDU/PDN session this UE currently holds (one per
  // APN — e.g. "internet" + "ims" for VoLTE). Always at least one entry.
  sessions?: UeApnSession[];
  sliceSst?: number;
  sliceSd?: string;
  securityEnc?: string;
  securityInt?: string;
  ambrDownlink?: number;
  ambrUplink?: number;
  radioIp?: string;
  metricsOnly?: boolean;
  nickname?: string;
}

// sessions[] is always populated by the backend now, but this guards
// against an older cached API response / metrics-fallback edge case that
// might not have it, so the UI never crashes on a missing array.
// Once a radio is blocked, MME/UPF's own live connection state legitimately drops it
// (S1-MME/S1-U is severed, so it really is disconnected) — but that means it silently
// vanishes from connectedEnodebs entirely, taking the only Unblock button with it. Real
// bug found live 2026-08-30. Synthesize a placeholder row for any blocked IP the live
// list no longer reports, so it stays visible (and unblockable) until the operator
// explicitly restores it.
function withBlockedRadios(live: ConnectedRadio[], blockedIps: Set<string>): ConnectedRadio[] {
  if (blockedIps.size === 0) return live;
  const liveIps = new Set(live.map(r => r.ip));
  const synthetic: ConnectedRadio[] = [];
  for (const ip of blockedIps) {
    if (!liveIps.has(ip)) synthetic.push({ ip, numConnectedUes: 0, setupSuccess: false });
  }
  return synthetic.length > 0 ? [...live, ...synthetic] : live;
}

function ueSessions(ue: ActiveUE): UeApnSession[] {
  if (ue.sessions && ue.sessions.length > 0) return ue.sessions;
  return [{ apn: ue.dnn || ue.apn || '', ip: ue.ip }];
}

function formatAmbr(bps?: number): string {
  if (!bps) return '—';
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(1)} Gbps`;
  if (bps >= 1_000_000)     return `${(bps / 1_000_000).toFixed(0)} Mbps`;
  if (bps >= 1_000)         return `${(bps / 1_000).toFixed(0)} Kbps`;
  return `${bps} bps`;
}

// ── Inline radio tag editor ───────────────────────────────────────────────────

function RadioTagCell({ ip, nickname, isAdmin, onSave }: {
  ip: string; nickname?: string; isAdmin: boolean;
  onSave: (ip: string, nickname: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue]     = useState(nickname || '');
  const handleSave = async () => { await onSave(ip, value.trim()); setEditing(false); };
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleSave();
    if (e.key === 'Escape') { setValue(nickname || ''); setEditing(false); }
  };
  if (editing) {
    return (
      <div className="flex items-center gap-1 mt-0.5">
        <input aria-label="Nickname" autoFocus className="nms-input text-xs py-0.5 px-1.5 h-6 font-mono w-32"
          value={value} onChange={e => setValue(e.target.value)} onKeyDown={handleKeyDown}
          onBlur={handleSave} placeholder="e.g. Site A gNB" maxLength={64} />
        <button aria-label="Save nickname" onClick={handleSave} className="text-nms-green hover:text-nms-green/80"><Check className="w-3 h-3" /></button>
        <button aria-label="Cancel editing nickname" onClick={() => { setValue(nickname || ''); setEditing(false); }} className="text-nms-text-dim hover:text-nms-red"><X className="w-3 h-3" /></button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1 mt-0.5 group/tag">
      {nickname ? <span className="text-xs text-nms-text-dim font-medium">{nickname}</span>
        : isAdmin && <span className="text-xs text-nms-text-dim/40 italic hidden group-hover/tag:inline">add nickname</span>}
      {isAdmin && (
        <button onClick={() => { setValue(nickname || ''); setEditing(true); }}
          className="opacity-0 group-hover/tag:opacity-100 transition-opacity text-nms-text-dim hover:text-nms-accent ml-0.5" title="Edit radio nickname">
          <Pencil className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// ── Inline LTE-band tag editor ─────────────────────────────────────────────────
// Same interaction shape as RadioTagCell above, rendered as a small badge
// instead of plain text so it reads as a distinct, filterable attribute
// rather than a second nickname.

function RadioBandTag({ ip, band, isAdmin, onSave }: {
  ip: string; band?: string; isAdmin: boolean;
  onSave: (ip: string, band: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue]     = useState(band || '');
  const handleSave = async () => { await onSave(ip, value.trim()); setEditing(false); };
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleSave();
    if (e.key === 'Escape') { setValue(band || ''); setEditing(false); }
  };
  if (editing) {
    return (
      <div className="flex items-center gap-1">
        <input aria-label="Band" autoFocus className="nms-input text-xs py-0.5 px-1.5 h-6 font-mono w-20"
          value={value} onChange={e => setValue(e.target.value)} onKeyDown={handleKeyDown}
          onBlur={handleSave} placeholder="e.g. B48" maxLength={32} />
        <button aria-label="Save band" onClick={handleSave} className="text-nms-green hover:text-nms-green/80"><Check className="w-3 h-3" /></button>
        <button aria-label="Cancel editing band" onClick={() => { setValue(band || ''); setEditing(false); }} className="text-nms-text-dim hover:text-nms-red"><X className="w-3 h-3" /></button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1 shrink-0 group/band">
      {band ? (
        <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap text-xs font-medium px-1.5 py-0.5 rounded bg-nms-accent/10 text-nms-accent">
          <Tag className="w-2.5 h-2.5 shrink-0" />{band}
        </span>
      ) : isAdmin && <span className="text-xs text-nms-text-dim/40 italic hidden group-hover/band:inline">add band</span>}
      {isAdmin && (
        <button onClick={() => { setValue(band || ''); setEditing(true); }}
          className="opacity-0 group-hover/band:opacity-100 transition-opacity text-nms-text-dim hover:text-nms-accent" title="Edit LTE band">
          <Pencil className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// ── Inline group assignment editor ───────────────────────────────────────────
// Third member of the RadioTagCell/RadioBandTag family, same interaction shape.
// Backed by a datalist of the groups already in use, so assigning a radio to an
// existing group is a pick rather than a retype — a typo would otherwise create
// a near-duplicate group, which is the main way this kind of free-text grouping
// goes wrong. (groupRadioRows() also matches case-insensitively, which catches
// the other common near-miss.)

function RadioGroupTag({ radioKey, group, isAdmin, knownGroups, onSave }: {
  // An IP for a 4G/5G radio, or `bts:<id>` for a 2G BTS — the group store's key
  // column is plain text and the `bts:` prefix cannot collide with an IP.
  radioKey: string; group?: string | null; isAdmin: boolean; knownGroups: string[];
  onSave: (radioKey: string, group: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue]     = useState(group || '');
  const listId = `radio-groups-${radioKey.replace(/[^\w.-]/g, '_')}`;
  const handleSave = async () => { await onSave(radioKey, value.trim()); setEditing(false); };
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleSave();
    if (e.key === 'Escape') { setValue(group || ''); setEditing(false); }
  };
  if (editing) {
    return (
      <div className="flex items-center gap-1">
        <input aria-label="Group" autoFocus list={listId}
          className="nms-input text-xs py-0.5 px-1.5 h-6 w-36"
          value={value} onChange={e => setValue(e.target.value)} onKeyDown={handleKeyDown}
          onBlur={handleSave} placeholder="e.g. North Site" maxLength={48} />
        <datalist id={listId}>
          {knownGroups.map(g => <option key={g} value={g} />)}
        </datalist>
        <button aria-label="Save group" onClick={handleSave} className="text-nms-green hover:text-nms-green/80"><Check className="w-3 h-3" /></button>
        <button aria-label="Cancel editing group" onClick={() => { setValue(group || ''); setEditing(false); }} className="text-nms-text-dim hover:text-nms-red"><X className="w-3 h-3" /></button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1 shrink-0 group/grp">
      {group ? (
        // whitespace-nowrap + shrink-0: a group name is a single label, so it
        // stays on one line and the row grows to fit it rather than the name
        // wrapping inside its own chip.
        <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap text-xs font-medium px-1.5 py-0.5 rounded bg-nms-surface text-nms-text-dim border border-nms-border">
          <Layers className="w-2.5 h-2.5 shrink-0" />{group}
        </span>
      ) : isAdmin && <span className="text-xs text-nms-text-dim/40 italic hidden group-hover/grp:inline">add group</span>}
      {isAdmin && (
        <button onClick={() => { setValue(group || ''); setEditing(true); }}
          className="opacity-0 group-hover/grp:opacity-100 transition-opacity text-nms-text-dim hover:text-nms-accent" title="Assign this radio to a group">
          <Pencil className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// ── Collapsible named group container ────────────────────────────────────────
// Wraps whichever radio layout is selected, so the contents look exactly like
// the ungrouped list does — the group only adds a titled, indented shell around
// it. Indentation is on the CONTENT, not the header, which is what makes the
// nesting legible at a glance.
//
// A real <button> for the header, so keyboard activation, focus ring and
// aria-expanded all come for free; a div with onClick would need all three
// adding by hand and still not announce its state.

function RadioGroupShell({ name, isUngrouped, collapsed, onToggle, count, countNoun, meta, children }: {
  name: string; isUngrouped: boolean; collapsed: boolean; onToggle: () => void;
  count: number; countNoun: string; meta?: React.ReactNode; children: React.ReactNode;
}): JSX.Element {
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <section className={clsx(
      'rounded-lg border',
      // The catch-all reads as deliberately secondary to the operator's own
      // groups rather than as another peer group.
      isUngrouped ? 'border-nms-border/60 bg-nms-surface-2/10' : 'border-nms-border bg-nms-surface-2/30',
    )}>
      <button type="button" onClick={onToggle} aria-expanded={!collapsed}
        className={clsx(
          'w-full flex items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-nms-surface-2/60',
          collapsed ? 'rounded-lg' : 'rounded-t-lg',
        )}
        title={collapsed ? `Expand ${name}` : `Collapse ${name}`}>
        <Chevron className="w-4 h-4 text-nms-text-dim shrink-0" />
        <Layers className={clsx('w-3.5 h-3.5 shrink-0', isUngrouped ? 'text-nms-text-dim/50' : 'text-nms-accent')} />
        {/* min-w-0 is what makes `truncate` work on a flex item: without it a
            flex item's automatic minimum size is its content width, so a long
            name overflows the header instead of ellipsing. The name takes every
            spare pixel first (flex-1), and `title` keeps the full text
            readable when it is still too long for the card. */}
        <span className={clsx(
          'flex-1 min-w-0 text-sm font-semibold font-display truncate',
          isUngrouped ? 'text-nms-text-dim' : 'text-nms-text',
        )} title={name}>{name}</span>
        <span className="flex items-center gap-3 shrink-0">
          {meta}
          <span className="text-xs text-nms-text-dim">
            {count} {count === 1 ? countNoun : `${countNoun}s`}
          </span>
        </span>
      </button>
      {/* pl-6 lines the contents up under the group name, past the chevron. */}
      {!collapsed && <div className="px-3 pb-3 pl-6">{children}</div>}
    </section>
  );
}

// ── UE sub-row ────────────────────────────────────────────────────────────────

function UESubRow({ ue, gen, onNavigate }: {
  ue: ActiveUE; gen: '4G' | '5G'; onNavigate?: (imsi: string) => void;
}): JSX.Element {
  const sessions = ueSessions(ue);
  return (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-nms-border last:border-b-0 hover:bg-nms-surface-2/40 transition-colors">
      <ChevronRight className="w-3 h-3 text-nms-text-dim flex-shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <button onClick={() => onNavigate?.(ue.imsi)} className="text-xs font-mono text-nms-accent hover:underline text-left truncate">{ue.imsi}</button>
        </div>
        {ue.nickname && <span className="text-xs text-nms-text-dim block truncate">{ue.nickname}</span>}
      </div>
      <div className="w-28 flex-shrink-0 flex flex-col items-center">
        {sessions.map((s, i) => (
          <span key={i} className="text-xs font-mono text-nms-text">{s.ip || '—'}</span>
        ))}
      </div>
      <div className="w-20 flex-shrink-0 flex flex-col items-center">
        {sessions.map((s, i) => (
          <span key={i} className="text-xs font-mono text-nms-text-dim truncate">{s.apn || '—'}</span>
        ))}
      </div>
      <div className="w-20 flex justify-end flex-shrink-0">
        <span className={clsx('inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-medium',
          (ue.cmState === 'connected' || !ue.cmState) ? 'bg-nms-green/10 text-nms-green' : 'bg-nms-text-dim/10 text-nms-text-dim')}>
          <Circle className="w-1.5 h-1.5 fill-current" />{ue.cmState || 'active'}
        </span>
      </div>
      {gen === '5G' && (
        <div className="w-16 flex items-center gap-1 flex-shrink-0"
          title={!ue.securityEnc ? 'Security active — algorithm not reported by AMF for CM-Idle UEs' : undefined}>
          <Shield className={clsx('w-3 h-3 flex-shrink-0', ue.securityEnc ? 'text-nms-accent' : 'text-nms-text-dim/40')} />
          <span className={clsx('text-xs font-mono', ue.securityEnc ? 'text-nms-text-dim' : 'text-nms-text-dim/40')}>
            {ue.securityEnc?.toUpperCase() ?? '?'}
          </span>
        </div>
      )}
    </div>
  );
}

// ── Radio list layouts (user-selectable, with a persisted default — see the layout picker in
// the main page component below) ────────────────────────────────────────────────────────
//
// The original single "grid-cols-3 rows + nested UE sub-table" layout below (now
// RadioListTable) gets visually cramped once a radio row also has to carry a band tag, a
// blocked badge, a nickname editor AND a block button, per the user's own "getting really
// tight and messy" feedback (2026-08-30). Rather than lock in one replacement, this section
// keeps three genuinely different layouts (of the five originally prototyped — Cards and
// Tiles were tried and dropped) behind one shared row-data prep (buildRadioRows) and a shared
// block-button control (RadioBlockButton), switchable at runtime via the pill selector, with
// the choice persisted to localStorage as each operator's own default.

export type RadioLayoutKind = 'table' | 'accordion' | 'split';

// Not exported: nothing outside this file reads it, and exporting a non-component
// from a component module silently disables Fast Refresh for the whole file.
const RADIO_LAYOUTS: { key: RadioLayoutKind; label: string }[] = [
  { key: 'table',     label: 'Table' },
  { key: 'accordion', label: 'Collapsible List' },
  { key: 'split',     label: 'List + Detail Panel' },
];

const RADIO_LAYOUT_STORAGE_KEY = 'nms.ranPage.radioLayout';

function loadDefaultRadioLayout(): RadioLayoutKind {
  try {
    const saved = localStorage.getItem(RADIO_LAYOUT_STORAGE_KEY);
    if (saved === 'table' || saved === 'accordion' || saved === 'split') return saved;
  } catch { /* localStorage unavailable (private mode, etc.) — fall through to default */ }
  return 'table';
}

// Grouping preferences live beside the layout one, for the same reason: this is
// a per-operator display choice, not shared operational data. radio-grouping.ts
// stays free of localStorage so its ordering rules remain testable in node.
const RADIO_GROUP_KIND_STORAGE_KEY = 'nms.ranPage.radioGroupKind';
const RADIO_GROUP_COLLAPSE_PREFIX  = 'nms.ranPage.radioGroupCollapsed';

function loadRadioGroupKind(): RadioGroupKind {
  try {
    const saved = localStorage.getItem(RADIO_GROUP_KIND_STORAGE_KEY);
    if (saved === 'custom' || saved === 'band' || saved === 'status') return saved;
  } catch { /* unavailable — fall through */ }
  return 'custom';
}

// Scoped per list AND per grouping kind: collapsing a 4G group must not collapse
// the same-named 5G one, and switching Band -> Status must not inherit the
// other's collapsed set.
function collapseKey(scope: string, kind: RadioGroupKind): string {
  return `${RADIO_GROUP_COLLAPSE_PREFIX}.${scope}.${kind}`;
}

function loadCollapsedGroups(scope: string, kind: RadioGroupKind): Set<string> {
  try {
    const raw = localStorage.getItem(collapseKey(scope, kind));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((k: unknown): k is string => typeof k === 'string')) : new Set();
  } catch { return new Set(); }
}

function saveCollapsedGroups(scope: string, kind: RadioGroupKind, collapsed: Set<string>): void {
  try { localStorage.setItem(collapseKey(scope, kind), JSON.stringify([...collapsed])); } catch { /* ignore */ }
}

/**
 * Shared collapse state for one grouped list. Re-reads when the grouping kind
 * changes so each kind keeps its own remembered set.
 */
function useCollapsedGroups(scope: string, kind: RadioGroupKind) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsedGroups(scope, kind));
  useEffect(() => { setCollapsed(loadCollapsedGroups(scope, kind)); }, [scope, kind]);
  const toggle = useCallback((key: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      saveCollapsedGroups(scope, kind, next);
      return next;
    });
  }, [scope, kind]);
  return { collapsed, toggle };
}

interface RadioRowData {
  radio: ConnectedRadio;
  isSyntheticIp: boolean;
  radioUEs: ActiveUE[];
  // Idle + connected, from the actual matched UE list — NOT radio.numConnectedUes, which is
  // MME/AMF's own live count and structurally connected-only (confirmed against Open5GS's
  // real source, src/mme/enb-info.c — see ConnectedRadio's own comment above). Real bug fixed
  // live 2026-08-30: radio cards previously showed only connected UEs, undercounting whenever
  // any UE on that radio was idle.
  totalUeCount: number;
  nickname?: string;
  band?: string;
  isBlocked: boolean;
}

// Synthetic metrics-fallback radios have a non-IP placeholder string for their IP. When the
// JSON API isn't available (Open5GS < v2.7.7), pair all metricsOnly UEs with the synthetic
// radio rather than leaving "session details pending".
function buildRadioRows(radios: ConnectedRadio[], ues: ActiveUE[], radioTags: Record<string, string>, radioBands: Record<string, string>, blockedIps: Set<string>): RadioRowData[] {
  return radios.map(radio => {
    const isSyntheticIp = !/^\d+\.\d+\.\d+\.\d+$/.test(radio.ip);
    const radioUEs = ues.filter(ue => ue.radioIp === radio.ip || (isSyntheticIp && (ue.metricsOnly || !ue.radioIp)));
    return { radio, isSyntheticIp, radioUEs, totalUeCount: radioUEs.length, nickname: radioTags[radio.ip], band: radioBands[radio.ip], isBlocked: blockedIps.has(radio.ip) };
  });
}

interface RadioListProps {
  layout: RadioLayoutKind;
  radios: ConnectedRadio[]; ues: ActiveUE[]; generation: '4G' | '5G'; deviceLabel: string;
  radioTags: Record<string, string>; radioBands: Record<string, string>; isAdmin: boolean;
  // Grouping. `groupScope` identifies this particular list for collapse-state
  // persistence (each interface card has its own).
  radioGroups: Record<string, string | null>;
  knownGroups: string[];
  groupKind: RadioGroupKind;
  groupScope: string;
  onGroupSave: (ip: string, group: string) => Promise<void>;
  onTagSave: (ip: string, nickname: string) => Promise<void>;
  onBandSave: (ip: string, band: string) => Promise<void>;
  onNavigateToSubscriber?: (imsi: string) => void;
  hasActiveFilter: boolean;
  blockedIps: Set<string>;
  onRequestBlock: (ip: string) => void;
  onUnblock: (ip: string) => Promise<void>;
}

function RadioBlockButton({ ip, isBlocked, isAdmin, isSyntheticIp, deviceNoun, deviceNounCap, blockedInterfaces, onRequestBlock, onUnblock, compact }: {
  ip: string; isBlocked: boolean; isAdmin: boolean; isSyntheticIp: boolean;
  deviceNoun: string; deviceNounCap: string; blockedInterfaces: string;
  onRequestBlock: (ip: string) => void; onUnblock: (ip: string) => Promise<void>;
  compact?: boolean;
}): JSX.Element | null {
  if (!isAdmin || isSyntheticIp) return null;
  const cls = 'flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded transition-colors border';
  return isBlocked ? (
    <button onClick={() => onUnblock(ip)} title={`Restore ${blockedInterfaces} to this ${deviceNoun}`}
      className={clsx(cls, 'animate-flash-red text-nms-red border-nms-red/40 hover:text-white hover:bg-nms-red-strong')}>
      <ShieldOff className="w-2.5 h-2.5" />{compact ? 'Unblock' : `Unblock ${deviceNounCap}`}
    </button>
  ) : (
    <button onClick={() => onRequestBlock(ip)} title={`Block this ${deviceNoun}'s ${blockedInterfaces} paths to the core (nftables, this host only — the ${deviceNoun} itself is not touched)`}
      className={clsx(cls, 'text-nms-red hover:text-white hover:bg-nms-red-strong border-nms-red/40 hover:border-nms-red')}>
      <ShieldAlert className="w-2.5 h-2.5" />{compact ? 'Block' : `Block ${deviceNounCap}`}
    </button>
  );
}

// Rendered TWICE per UE row — once beside the IMSI, where an operator looking
// at one subscriber is already looking, and once in the Actions column beside
// Block, where the other per-UE actions live. Extracted for the same reason
// RadioBlockButton is: two hand-copied buttons drift, and a stale copy is
// invisible until someone clicks it. Both copies share one pending flag, so
// pressing either disables both.
function UeBounceButton({ imsi, gen, cmState, isBlocked, isAdmin, pending, onRequest }: {
  imsi: string; gen: string; cmState?: string;
  isBlocked: boolean; isAdmin: boolean; pending: boolean;
  onRequest: (ue: { imsi: string; gen: string; cmState?: string }) => void;
}): JSX.Element | null {
  // Hidden on a blocked UE (it is blackholed, so it cannot re-attach — the
  // button would promise something that cannot happen) and on 2G, whose own
  // Block is an osmo-bsc per-BTS admin lock with no per-UE detach path at all.
  if (!isAdmin || isBlocked || gen === '2G') return null;
  return (
    <button
      onClick={() => onRequest({ imsi, gen, cmState })}
      disabled={pending}
      className="inline-flex items-center gap-1 text-[10px] font-semibold text-nms-text-dim hover:text-nms-accent border border-nms-border hover:border-nms-accent px-1.5 py-0.5 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
      title="Force this UE to detach and re-attach immediately — the network-side equivalent of toggling airplane mode. Nothing persists."
    >
      <RotateCcw className={clsx('w-2.5 h-2.5', pending && 'animate-spin')} />
      {pending ? 'Bouncing…' : 'Bounce'}
    </button>
  );
}

function EmptyRadioList({ deviceLabel, hasActiveFilter }: { deviceLabel: string; hasActiveFilter: boolean }): JSX.Element {
  return (
    <div className="text-center py-8 text-nms-text-dim text-sm space-y-2">
      {hasActiveFilter ? (
        <p>No {deviceLabel}s match the current filter</p>
      ) : (
        <>
          <p>No {deviceLabel}s connected</p>
          <p className="text-xs text-nms-text-dim/60">If your {deviceLabel}s are connected, this feature requires Open5GS ≥ v2.7.7.</p>
        </>
      )}
    </div>
  );
}

const UE_LIST_HEADER = (is5G: boolean) => (
  <div className="flex items-center gap-2 px-3 py-1 border-b border-nms-border/50">
    <div className="w-3 flex-shrink-0" />
    <span className="flex-1 text-xs text-nms-text-dim">IMSI</span>
    <span className="w-28 text-xs text-nms-text-dim text-center flex-shrink-0">UE IP</span>
    <span className="w-20 text-xs text-nms-text-dim text-center flex-shrink-0">DNN</span>
    <span className="w-20 text-xs text-nms-text-dim text-right flex-shrink-0">State</span>
    {is5G && <span className="w-16 text-xs text-nms-text-dim flex-shrink-0">Enc</span>}
  </div>
);

// ── Layout A: Compact Table (the original layout — dense grid rows, UEs nested inline) ─────

function RadioListTable({ radios, ues, generation, deviceLabel, radioTags, radioBands, isAdmin,
  onTagSave, onBandSave, onNavigateToSubscriber, hasActiveFilter, blockedIps, onRequestBlock, onUnblock,
  radioGroups, knownGroups, onGroupSave }: RadioListProps): JSX.Element {
  const is5G = generation === '5G';
  const blockedInterfaces = is5G ? 'N2 and N3' : 'S1-MME and S1-U';
  const deviceNoun = is5G ? 'gNodeB' : 'radio';
  const deviceNounCap = is5G ? 'gNodeB' : 'Radio';
  const rows = buildRadioRows(radios, ues, radioTags, radioBands, blockedIps);
  if (rows.length === 0) return <EmptyRadioList deviceLabel={deviceLabel} hasActiveFilter={hasActiveFilter} />;
  return (
    <div className="border border-nms-border rounded-md overflow-hidden">
      <div className="bg-nms-surface-2 px-3 py-2 border-b border-nms-border grid grid-cols-[minmax(0,1fr)_5rem_8rem] text-xs font-semibold text-nms-text uppercase tracking-wider">
        <span>IP / Nickname</span><span className="text-center">UEs</span><span className="text-right">Status</span>
      </div>
      {rows.map(({ radio, isSyntheticIp, radioUEs, totalUeCount, nickname, band, isBlocked }, idx) => (
        <div key={radio.ip + idx}>
          <div className={clsx(
            'grid grid-cols-[minmax(0,1fr)_5rem_8rem] items-start px-3 py-2 border-b border-nms-border hover:bg-nms-surface-2/50 transition-colors',
            isBlocked ? 'animate-flash-red ring-1 ring-inset ring-nms-red/40' : 'bg-nms-surface-2/20',
          )}>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-mono font-semibold text-nms-text shrink-0">{radio.ip}</span>
                <RadioBandTag ip={radio.ip} band={band} isAdmin={isAdmin} onSave={onBandSave} />
                <RadioGroupTag radioKey={radio.ip} group={radioGroups[radio.ip]} isAdmin={isAdmin} knownGroups={knownGroups} onSave={onGroupSave} />
                {isBlocked && (
                  <span className="flex items-center gap-1 text-[10px] font-bold text-nms-red bg-nms-red/10 border border-nms-red/30 px-1.5 py-0.5 rounded" title={`${blockedInterfaces} blocked from this NMS (nftables) — the ${deviceNoun} itself is untouched`}>
                    <ShieldOff className="w-2.5 h-2.5" />{deviceNoun.toUpperCase()} BLOCKED
                  </span>
                )}
              </div>
              <RadioTagCell ip={radio.ip} nickname={nickname} isAdmin={isAdmin} onSave={onTagSave} />
            </div>
            <div className="text-center self-center">
              <span className="text-sm font-bold text-nms-accent" title="Total UEs on this radio, idle + connected">{totalUeCount}</span>
              {radio.numConnectedUes !== totalUeCount && (
                <span className="block text-[10px] text-nms-text-dim" title="MME/AMF's own live count — connected only, excludes idle UEs">
                  {radio.numConnectedUes} connected
                </span>
              )}
              {radio.selfReportedUeCount != null && radio.selfReportedUeCount !== radio.numConnectedUes && (
                <span className="block text-[10px] text-nms-text-dim" title="Radio's own self-reported count — RRC-connected only, can legitimately differ from MME's count">
                  radio: {radio.selfReportedUeCount}
                </span>
              )}
            </div>
            <div className="flex items-center justify-end gap-2 self-center">
              <RadioBlockButton ip={radio.ip} isBlocked={isBlocked} isAdmin={isAdmin} isSyntheticIp={isSyntheticIp}
                deviceNoun={deviceNoun} deviceNounCap={deviceNounCap} blockedInterfaces={blockedInterfaces}
                onRequestBlock={onRequestBlock} onUnblock={onUnblock} />
              <Circle className={clsx('w-2 h-2', radio.setupSuccess ? 'fill-nms-green text-nms-green' : 'fill-nms-red text-nms-red')} />
            </div>
          </div>
          {radioUEs.length > 0 && (
            <div className="bg-nms-surface-2/10">
              {idx === 0 && UE_LIST_HEADER(is5G)}
              {radioUEs.map((ue, ueIdx) => <UESubRow key={ueIdx} ue={ue} gen={generation} onNavigate={onNavigateToSubscriber} />)}
            </div>
          )}
          {radioUEs.length === 0 && radio.numConnectedUes > 0 && (
            <div className="px-6 py-1.5 border-b border-nms-border/50 last:border-b-0">
              <span className="text-xs text-nms-text-dim italic">{radio.numConnectedUes} UE{radio.numConnectedUes > 1 ? 's' : ''} connected (session details pending)</span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ── Layout C: Collapsible List (one-line summary per radio, click to expand details) ───────

function RadioListAccordion({ radios, ues, generation, deviceLabel, radioTags, radioBands, isAdmin,
  onTagSave, onBandSave, onNavigateToSubscriber, hasActiveFilter, blockedIps, onRequestBlock, onUnblock,
  radioGroups, knownGroups, onGroupSave }: RadioListProps): JSX.Element {
  const is5G = generation === '5G';
  const blockedInterfaces = is5G ? 'N2 and N3' : 'S1-MME and S1-U';
  const deviceNoun = is5G ? 'gNodeB' : 'radio';
  const deviceNounCap = is5G ? 'gNodeB' : 'Radio';
  const rows = buildRadioRows(radios, ues, radioTags, radioBands, blockedIps);
  // Default-open any radio that already has UEs on it (idle or connected) — computed once at
  // mount from the first render's rows, not re-synced on every 30s data refresh, so a radio an
  // operator has manually collapsed stays collapsed even if its UE count changes later.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(rows.filter(r => r.radioUEs.length > 0).map(r => r.radio.ip)));
  const toggle = (ip: string) => setExpanded(prev => { const next = new Set(prev); next.has(ip) ? next.delete(ip) : next.add(ip); return next; });
  if (rows.length === 0) return <EmptyRadioList deviceLabel={deviceLabel} hasActiveFilter={hasActiveFilter} />;
  return (
    <div className="border border-nms-border rounded-md overflow-hidden divide-y divide-nms-border">
      {rows.map(({ radio, isSyntheticIp, radioUEs, totalUeCount, nickname, band, isBlocked }, idx) => {
        const isOpen = expanded.has(radio.ip);
        return (
          <div key={radio.ip + idx} className={isBlocked ? 'animate-flash-red' : undefined}>
            <button onClick={() => toggle(radio.ip)}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-nms-surface-2/50 transition-colors text-left">
              <ChevronRight className={clsx('w-3.5 h-3.5 text-nms-text-dim flex-shrink-0 transition-transform', isOpen && 'rotate-90')} />
              <span className="text-sm font-mono font-semibold text-nms-text">{radio.ip}</span>
              {nickname && <span className="text-xs text-nms-text-dim truncate">{nickname}</span>}
              {isBlocked && (
                <span className="flex items-center gap-1 text-[10px] font-bold text-nms-red bg-nms-red/10 border border-nms-red/30 px-1.5 py-0.5 rounded flex-shrink-0">
                  <ShieldOff className="w-2.5 h-2.5" />BLOCKED
                </span>
              )}
              <span className="ml-auto flex items-center gap-2 flex-shrink-0">
                <span className="text-xs font-semibold text-nms-accent bg-nms-accent/10 px-1.5 py-0.5 rounded-full" title="Total UEs, idle + connected">{totalUeCount} UE{totalUeCount === 1 ? '' : 's'}</span>
                <Circle className={clsx('w-2 h-2', radio.setupSuccess ? 'fill-nms-green text-nms-green' : 'fill-nms-red text-nms-red')} />
              </span>
            </button>
            {isOpen && (
              <div className="px-3 pb-3 pl-9 bg-nms-surface-2/10 space-y-2">
                <div className="flex items-center gap-3 flex-wrap">
                  <RadioBandTag ip={radio.ip} band={band} isAdmin={isAdmin} onSave={onBandSave} />
                <RadioGroupTag radioKey={radio.ip} group={radioGroups[radio.ip]} isAdmin={isAdmin} knownGroups={knownGroups} onSave={onGroupSave} />
                  <RadioTagCell ip={radio.ip} nickname={nickname} isAdmin={isAdmin} onSave={onTagSave} />
                  <RadioBlockButton ip={radio.ip} isBlocked={isBlocked} isAdmin={isAdmin} isSyntheticIp={isSyntheticIp}
                    deviceNoun={deviceNoun} deviceNounCap={deviceNounCap} blockedInterfaces={blockedInterfaces}
                    onRequestBlock={onRequestBlock} onUnblock={onUnblock} />
                </div>
                {radioUEs.length > 0 ? (
                  <div className="border border-nms-border/50 rounded overflow-hidden">
                    {UE_LIST_HEADER(is5G)}
                    {radioUEs.map((ue, ueIdx) => <UESubRow key={ueIdx} ue={ue} gen={generation} onNavigate={onNavigateToSubscriber} />)}
                  </div>
                ) : radio.numConnectedUes > 0 ? (
                  <p className="text-xs text-nms-text-dim italic">{radio.numConnectedUes} UE{radio.numConnectedUes > 1 ? 's' : ''} connected (session details pending)</p>
                ) : (
                  <p className="text-xs text-nms-text-dim italic">No UEs connected</p>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Layout D: List + Detail Panel (narrow radio list, selected radio's detail on the right) ─

function RadioListSplit({ radios, ues, generation, deviceLabel, radioTags, radioBands, isAdmin,
  onTagSave, onBandSave, onNavigateToSubscriber, hasActiveFilter, blockedIps, onRequestBlock, onUnblock,
  radioGroups, knownGroups, onGroupSave }: RadioListProps): JSX.Element {
  const is5G = generation === '5G';
  const blockedInterfaces = is5G ? 'N2 and N3' : 'S1-MME and S1-U';
  const deviceNoun = is5G ? 'gNodeB' : 'radio';
  const deviceNounCap = is5G ? 'gNodeB' : 'Radio';
  const rows = buildRadioRows(radios, ues, radioTags, radioBands, blockedIps);
  const [selectedIp, setSelectedIp] = useState<string | null>(null);
  if (rows.length === 0) return <EmptyRadioList deviceLabel={deviceLabel} hasActiveFilter={hasActiveFilter} />;
  const selected = rows.find(r => r.radio.ip === selectedIp) ?? rows[0];
  return (
    <div className="border border-nms-border rounded-md overflow-hidden flex" style={{ minHeight: '180px' }}>
      <div className="w-48 flex-shrink-0 border-r border-nms-border divide-y divide-nms-border overflow-y-auto max-h-96">
        {rows.map(({ radio, totalUeCount, isBlocked }, idx) => (
          <button aria-label={`Show details for radio ${radio.ip}`} key={radio.ip + idx} onClick={() => setSelectedIp(radio.ip)}
            className={clsx('w-full flex items-center gap-1.5 px-2.5 py-2 text-left transition-colors',
              (selected.radio.ip === radio.ip) ? 'bg-nms-accent/10' : 'hover:bg-nms-surface-2/50',
              isBlocked && 'animate-flash-red')}>
            <Circle className={clsx('w-1.5 h-1.5 flex-shrink-0', radio.setupSuccess ? 'fill-nms-green text-nms-green' : 'fill-nms-red text-nms-red')} />
            <span className="text-xs font-mono text-nms-text truncate flex-1">{radio.ip}</span>
            <span className="text-[10px] font-semibold text-nms-accent flex-shrink-0" title="Total UEs, idle + connected">{totalUeCount}</span>
          </button>
        ))}
      </div>
      <div className="flex-1 p-3 min-w-0">
        {(() => {
          const { radio, isSyntheticIp, radioUEs, totalUeCount, nickname, band, isBlocked } = selected;
          return (
            <>
              <div className="flex items-start justify-between gap-2 mb-2">
                <div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-base font-mono font-semibold text-nms-text">{radio.ip}</span>
                    <RadioBandTag ip={radio.ip} band={band} isAdmin={isAdmin} onSave={onBandSave} />
                <RadioGroupTag radioKey={radio.ip} group={radioGroups[radio.ip]} isAdmin={isAdmin} knownGroups={knownGroups} onSave={onGroupSave} />
                    {isBlocked && (
                      <span className="flex items-center gap-1 text-[10px] font-bold text-nms-red bg-nms-red/10 border border-nms-red/30 px-1.5 py-0.5 rounded">
                        <ShieldOff className="w-2.5 h-2.5" />{deviceNoun.toUpperCase()} BLOCKED
                      </span>
                    )}
                  </div>
                  <RadioTagCell ip={radio.ip} nickname={nickname} isAdmin={isAdmin} onSave={onTagSave} />
                </div>
                <RadioBlockButton ip={radio.ip} isBlocked={isBlocked} isAdmin={isAdmin} isSyntheticIp={isSyntheticIp}
                  deviceNoun={deviceNoun} deviceNounCap={deviceNounCap} blockedInterfaces={blockedInterfaces}
                  onRequestBlock={onRequestBlock} onUnblock={onUnblock} />
              </div>
              <div className="flex items-center gap-3 text-xs text-nms-text-dim mb-2">
                <span><span className="font-bold text-nms-accent">{totalUeCount}</span> UE{totalUeCount === 1 ? '' : 's'} total (idle + connected)</span>
                {radio.numConnectedUes !== totalUeCount && <span>({radio.numConnectedUes} connected)</span>}
                {radio.selfReportedUeCount != null && radio.selfReportedUeCount !== radio.numConnectedUes && (
                  <span>(radio self-reports: {radio.selfReportedUeCount})</span>
                )}
              </div>
              {radioUEs.length > 0 ? (
                <div className="border border-nms-border/50 rounded overflow-hidden">
                  {UE_LIST_HEADER(is5G)}
                  {radioUEs.map((ue, ueIdx) => <UESubRow key={ueIdx} ue={ue} gen={generation} onNavigate={onNavigateToSubscriber} />)}
                </div>
              ) : radio.numConnectedUes > 0 ? (
                <p className="text-xs text-nms-text-dim italic">Session details pending</p>
              ) : (
                <p className="text-xs text-nms-text-dim italic">No UEs connected</p>
              )}
            </>
          );
        })()}
      </div>
    </div>
  );
}

function RadioLayoutBody(props: RadioListProps): JSX.Element {
  switch (props.layout) {
    case 'accordion': return <RadioListAccordion {...props} />;
    case 'split':      return <RadioListSplit {...props} />;
    case 'table':
    default:           return <RadioListTable {...props} />;
  }
}

/** The status label used when grouping by status. Ranked by STATUS_ORDER. */
function radioStatusLabel(radio: ConnectedRadio, isBlocked: boolean): string {
  if (isBlocked) return 'Blocked';
  if (!radio.setupSuccess) return 'Setup failed';
  return radio.numConnectedUes > 0 ? 'Connected' : 'Idle';
}

// Groups at the `radios` level and renders the SELECTED layout once per group,
// deliberately rather than teaching each layout about groups: the three layouts
// each build their own rows from `radios`, so passing a subset gives grouping in
// all three with no change inside any of them.
function RadioList(props: RadioListProps): JSX.Element {
  const { collapsed, toggle } = useCollapsedGroups(props.groupScope, props.groupKind);

  const groups = useMemo(() => groupRadioRows(props.radios, props.groupKind, {
    group:  r => props.radioGroups[r.ip],
    band:   r => props.radioBands[r.ip],
    status: r => radioStatusLabel(r, props.blockedIps.has(r.ip)),
  }), [props.radios, props.groupKind, props.radioGroups, props.radioBands, props.blockedIps]);

  // Nothing to show a shell for: either there are no radios, or every radio is
  // in the catch-all. Render exactly what an ungrouped page rendered before, so
  // the container only ever appears once it is carrying real information.
  if (groups.length === 0 || (groups.length === 1 && groups[0].isUngrouped)) {
    return <RadioLayoutBody {...props} />;
  }

  return (
    <div className="space-y-2">
      {groups.map((group: RadioGroup<ConnectedRadio>) => {
        const ipsInGroup = new Set(group.rows.map(r => r.ip));
        const ueCount = props.ues.filter(u => u.radioIp && ipsInGroup.has(u.radioIp)).length;
        const blockedCount = group.rows.filter(r => props.blockedIps.has(r.ip)).length;
        return (
          <RadioGroupShell key={group.key} name={group.name} isUngrouped={group.isUngrouped}
            collapsed={collapsed.has(group.key)} onToggle={() => toggle(group.key)}
            count={group.rows.length} countNoun={props.deviceLabel}
            meta={
              <span className="flex items-center gap-2">
                {blockedCount > 0 && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-nms-red bg-nms-red/10 border border-nms-red/30 px-1.5 py-0.5 rounded"
                    title={`${blockedCount} of these ${props.deviceLabel}s ${blockedCount === 1 ? 'is' : 'are'} blocked`}>
                    <ShieldOff className="w-2.5 h-2.5" />{blockedCount}
                  </span>
                )}
                {ueCount > 0 && <span className="text-xs text-nms-accent font-semibold" title="UEs on radios in this group">{ueCount} UE{ueCount === 1 ? '' : 's'}</span>}
              </span>
            }>
            <RadioLayoutBody {...props} radios={group.rows} />
          </RadioGroupShell>
        );
      })}
    </div>
  );
}

// ── Interface card ────────────────────────────────────────────────────────────

function InterfaceCard({ icon, title, subtitle, active, radios, deviceLabel, generation, ues,
  radioTags, radioBands, isAdmin, onTagSave, onBandSave, onNavigateToSubscriber, hasActiveFilter,
  blockedIps, onRequestBlock, onUnblock, layout,
  radioGroups, knownGroups, groupKind, onGroupSave }: {
  icon: React.ReactNode; title: string; subtitle: string; active: boolean;
  radios: ConnectedRadio[]; deviceLabel: string; generation: '4G' | '5G';
  ues: ActiveUE[]; radioTags: Record<string, string>; radioBands: Record<string, string>; isAdmin: boolean;
  onTagSave: (ip: string, nickname: string) => Promise<void>;
  onBandSave: (ip: string, band: string) => Promise<void>;
  onNavigateToSubscriber?: (imsi: string) => void;
  hasActiveFilter: boolean;
  blockedIps: Set<string>;
  onRequestBlock: (ip: string) => void;
  onUnblock: (ip: string) => Promise<void>;
  layout: RadioLayoutKind;
  radioGroups: Record<string, string | null>;
  knownGroups: string[];
  groupKind: RadioGroupKind;
  onGroupSave: (ip: string, group: string) => Promise<void>;
}): JSX.Element {
  const is5G = generation === '5G';
  const accentColor = is5G ? 'text-nms-accent' : 'text-purple-400';
  const accentBg    = is5G ? 'bg-nms-accent/10' : 'bg-purple-500/10';
  return (
    <div className="nms-card">
      <div className="flex items-center gap-3 mb-4">
        <div className={clsx('p-2 rounded-lg', active ? 'bg-nms-green/10' : 'bg-nms-red/10')}>
          <div className={active ? 'text-nms-green' : 'text-nms-red'}>{icon}</div>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold font-display text-nms-text">{title}</h2>
            <span className={clsx('text-xs font-bold px-1.5 py-0.5 rounded', accentBg, accentColor)}>{generation}</span>
          </div>
          <p className="text-xs text-nms-text-dim">{subtitle}</p>
        </div>
      </div>
      <div className="flex items-center gap-2 mb-4">
        <Circle className={clsx('w-2 h-2', active ? 'fill-nms-green text-nms-green' : 'fill-nms-red text-nms-red')} />
        <span className={clsx('text-sm font-medium', active ? 'text-nms-green' : 'text-nms-red')}>{active ? 'Active' : 'Inactive'}</span>
        <span className="text-xs text-nms-text-dim ml-auto">{radios.length} {radios.length === 1 ? deviceLabel : `${deviceLabel}s`} connected</span>
      </div>
      <RadioList layout={layout} radios={radios} ues={ues} generation={generation} deviceLabel={deviceLabel}
        radioTags={radioTags} radioBands={radioBands} isAdmin={isAdmin} onTagSave={onTagSave} onBandSave={onBandSave}
        onNavigateToSubscriber={onNavigateToSubscriber} hasActiveFilter={hasActiveFilter}
        blockedIps={blockedIps} onRequestBlock={onRequestBlock} onUnblock={onUnblock}
        radioGroups={radioGroups} knownGroups={knownGroups} groupKind={groupKind} onGroupSave={onGroupSave}
        /* Derived from the card title so each of the four interface cards keeps
           its own collapse state without every call site passing a scope. */
        groupScope={title.replace(/[^\w]+/g, '-').toLowerCase()} />
    </div>
  );
}

// ── IP Plumbing types ─────────────────────────────────────────────────────────


// ── Connections tab ───────────────────────────────────────────────────────────

function ConnectionsTab({ rows }: { rows: IPRow[] }) {
  const pairs = useMemo(() => buildConnectionPairs(rows), [rows]);
  const groups: Array<{ key: '4G' | '5G' | 'Shared' | 'IMS'; label: string; color: string; bg: string }> = [
    { key: '4G',     label: '4G EPC',       color: 'text-purple-400', bg: 'bg-purple-500/10' },
    { key: '5G',     label: '5G NR Core',   color: 'text-nms-accent', bg: 'bg-nms-accent/10' },
    { key: 'Shared', label: 'Shared 4G+5G', color: 'text-teal-400',   bg: 'bg-teal-500/10'  },
    { key: 'IMS',    label: 'IMS (VoLTE)',  color: 'text-rose-400',   bg: 'bg-rose-500/10'  },
  ];
  return (
    <div className="space-y-6">
      {groups.map(group => {
        const groupPairs = pairs.filter(p => p.group === group.key);
        if (groupPairs.length === 0) return null;
        return (
          <div key={group.key}>
            <div className="flex items-center gap-2 mb-3">
              <span className={clsx('text-xs font-bold uppercase tracking-widest px-2.5 py-1 rounded', group.bg, group.color)}>{group.label}</span>
              <div className="flex-1 h-px bg-nms-border" />
            </div>
            <div className="border border-nms-border rounded-lg overflow-hidden">
              <div className="nms-table-scroll"><table className="w-full text-xs">
                <thead className="bg-nms-surface-2 border-b border-nms-border">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Interface</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Proto / Port</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Client (dials out)</th>
                    <th className="px-1 py-2.5 text-center w-8"></th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Server (listens)</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Description</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-nms-border">
                  {groupPairs.map((pair, idx) => (
                    <tr key={idx} className="hover:bg-nms-surface-2/40 transition-colors">
                      <td className="px-3 py-2.5 font-medium text-nms-text">{pair.interface}</td>
                      <td className="px-3 py-2.5 font-mono text-nms-text-dim">{pair.protocol}/{pair.port}</td>
                      <td className="px-3 py-2.5">
                        <span className="font-semibold text-amber-400">{pair.clientService}</span>
                        <span className="font-mono text-nms-text ml-1.5">{pair.clientIP}</span>
                        {pair.clientIP.startsWith('127.') && <span className="ml-1 text-[10px] text-nms-text-dim/60 bg-nms-surface-2 border border-nms-border rounded px-1">lo</span>}
                      </td>
                      <td className="px-1 py-2.5 text-center"><ArrowRight className="w-3.5 h-3.5 text-nms-text-dim mx-auto" /></td>
                      <td className="px-3 py-2.5">
                        <span className="font-semibold text-green-400">{pair.serverService}</span>
                        <span className="font-mono text-nms-text ml-1.5">{pair.serverIP}</span>
                        {pair.serverIP.startsWith('127.') && <span className="ml-1 text-[10px] text-nms-text-dim/60 bg-nms-surface-2 border border-nms-border rounded px-1">lo</span>}
                      </td>
                      <td className="px-3 py-2.5 text-nms-text-dim">{pair.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-6 pt-2 text-xs text-nms-text-dim">
        <div className="flex items-center gap-1.5"><span className="text-amber-400 font-semibold">Amber</span><span>= Client (dials out to the server)</span></div>
        <div className="flex items-center gap-1.5"><span className="text-green-400 font-semibold">Green</span><span>= Server (listens for incoming connections)</span></div>
        <div className="flex items-center gap-1.5"><span className="text-[10px] text-nms-text-dim/60 bg-nms-surface-2 border border-nms-border rounded px-1">lo</span><span>= loopback, same host only</span></div>
      </div>
    </div>
  );
}

// ── All IPs tab ───────────────────────────────────────────────────────────────

function AllIPsTab({ rows }: { rows: IPRow[] }) {
  const groups: Array<{ key: '4G' | '5G' | 'Shared' | 'IMS'; label: string; color: string; bg: string }> = [
    { key: '4G',     label: '4G EPC',       color: 'text-purple-400', bg: 'bg-purple-500/10' },
    { key: '5G',     label: '5G NR Core',   color: 'text-nms-accent', bg: 'bg-nms-accent/10' },
    { key: 'Shared', label: 'Shared 4G+5G', color: 'text-teal-400',   bg: 'bg-teal-500/10'  },
    { key: 'IMS',    label: 'IMS (VoLTE)',  color: 'text-rose-400',   bg: 'bg-rose-500/10'  },
  ];
  return (
    <div className="space-y-6">
      {groups.map(group => {
        const groupRows = rows.filter(r => r.group === group.key);
        if (groupRows.length === 0) return null;
        return (
          <div key={group.key}>
            <div className="flex items-center gap-2 mb-3">
              <span className={clsx('text-xs font-bold uppercase tracking-widest px-2.5 py-1 rounded', group.bg, group.color)}>{group.label}</span>
              <div className="flex-1 h-px bg-nms-border" />
            </div>
            <div className="border border-nms-border rounded-lg overflow-hidden">
              <div className="nms-table-scroll"><table className="w-full text-xs">
                <thead className="bg-nms-surface-2 border-b border-nms-border">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Service</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">IP Address</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Interface</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Proto / Port</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Role</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Connects to</th>
                    <th className="px-3 py-2.5 text-left font-semibold text-nms-text uppercase tracking-wider">Description</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-nms-border">
                  {groupRows.map((row, idx) => (
                    <tr key={idx} className="hover:bg-nms-surface-2/40 transition-colors">
                      <td className="px-3 py-2.5"><span className={clsx('font-semibold', group.color)}>{row.service}</span></td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-semibold text-nms-text">{row.ip}</span>
                          {row.loopback && <span className="text-[10px] text-nms-text-dim/60 bg-nms-surface-2 border border-nms-border rounded px-1">loopback</span>}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-medium text-nms-text">{row.interface}</td>
                      <td className="px-3 py-2.5 font-mono text-nms-text-dim">{row.protocol}/{row.port}</td>
                      <td className="px-3 py-2.5">
                        {row.direction === 'server'
                          ? <span className="inline-flex items-center gap-1 text-green-400"><ArrowRight className="w-3 h-3 rotate-180" /><span className="font-medium">Server</span></span>
                          : <span className="inline-flex items-center gap-1 text-amber-400"><ArrowRight className="w-3 h-3" /><span className="font-medium">Client</span></span>}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-nms-text-dim">{row.connects_to || '—'}</td>
                      <td className="px-3 py-2.5 text-nms-text-dim">{row.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-6 pt-2 text-xs text-nms-text-dim">
        <div className="flex items-center gap-1.5"><ArrowRight className="w-3 h-3 rotate-180 text-green-400" /><span><span className="text-green-400 font-medium">Server</span> — this IP listens, the remote end dials in</span></div>
        <div className="flex items-center gap-1.5"><ArrowRight className="w-3 h-3 text-amber-400" /><span><span className="text-amber-400 font-medium">Client</span> — this IP dials out to a remote server</span></div>
        <div className="flex items-center gap-1.5"><span className="text-[10px] text-nms-text-dim/60 bg-nms-surface-2 border border-nms-border rounded px-1">loopback</span><span>127.x.x.x — only reachable on this host</span></div>
      </div>
    </div>
  );
}

// ── IP Plumbing Modal ─────────────────────────────────────────────────────────

function IPPlumbingModal({ onClose, configs }: { onClose: () => void; configs: any }) {
  // Escape closes this dialog (its backdrop closes on click, which the
  // keyboard has no equivalent for).
  useEscapeKey(onClose);

  const [activeTab, setActiveTab] = useState<'all-ips' | 'connections'>('all-ips');
  const rows = useMemo(() => buildIPTable(configs), [configs]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      <div className="relative z-10 bg-nms-surface border border-nms-border rounded-2xl shadow-2xl w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}>

        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-nms-border shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-nms-accent/10"><Server className="w-5 h-5 text-nms-accent" /></div>
            <div>
              <h2 className="text-base font-semibold font-display text-nms-text">IP Address Plumbing</h2>
              <p className="text-xs text-nms-text-dim mt-0.5">Every IP used by Open5GS — what it does, and exactly what connects to what</p>
            </div>
          </div>
          <button aria-label="Close" onClick={onClose} className="text-nms-text-dim hover:text-nms-text transition-colors p-1 rounded"><X className="w-5 h-5" /></button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-nms-border px-6 shrink-0">
          {(['all-ips', 'connections'] as const).map(tab => (
            <button key={tab} onClick={() => setActiveTab(tab)}
              className={clsx('px-4 py-2.5 text-sm font-medium border-b-2 transition-colors -mb-px',
                activeTab === tab ? 'border-nms-accent text-nms-accent' : 'border-transparent text-nms-text-dim hover:text-nms-text')}>
              {tab === 'all-ips' ? 'All IPs' : 'Connections'}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="overflow-y-auto flex-1 px-6 py-5">
          {activeTab === 'connections'
            ? <ConnectionsTab rows={rows} />
            : <AllIPsTab rows={rows} />}
        </div>
      </div>
    </div>
  );
}

// ── Section header ────────────────────────────────────────────────────────────

// ── 2G / GSM ────────────────────────────────────────────────────────────────
// 2G has no S1-MME/N2-style split control/user-plane interface pair — the BSC
// talks one A-interface to the MSC — so this is a single section, not two
// InterfaceCards. Data comes from the GSM module's own API (BTS entries +
// osmo-bsc meas-feed signal samples), not Open5GS's active-session model, so
// InterfaceCard (heavily 4G/5G-session-coupled) is deliberately not reused —
// only its visual language is.
function useGsm2GData() {
  const [btsEntries, setBtsEntries] = useState<BtsEntry[]>([]);
  const [services, setServices] = useState<Record<string, boolean>>({});
  const [samples, setSamples] = useState<GsmSignalSample[]>([]);
  // Per-BTS live OML/RSL link state, keyed by BtsEntry.id — the A-interface
  // (osmo-bsc/mgw) can be up while a radio's Abis link is down, so the
  // section shows real per-radio state, not just "are the daemons running".
  const [linkStatus, setLinkStatus] = useState<Record<string, { omlConnected: boolean; rslConnected: boolean }>>({});
  // IMSI -> active GPRS/EDGE PDP context (straight from osmo-ggsn's own live
  // state) — a UE with no active data session just has no entry.
  const [pdpContexts, setPdpContexts] = useState<Record<string, PdpContext>>({});

  useEffect(() => {
    if (!FEATURES.gsm) return;
    let cancelled = false;
    const load = () => {
      gsmApi.getStatus().then(s => {
        if (cancelled) return;
        const entries = s.btsEntries || [];
        setBtsEntries(entries);
        setServices(s.services || {});
        Promise.all(entries.map(e =>
          gsmApi.getBtsLinkStatus(e.id).then(ls => [e.id, { omlConnected: ls.omlConnected, rslConnected: ls.rslConnected }] as const).catch(() => null),
        )).then(pairs => { if (!cancelled) setLinkStatus(Object.fromEntries(pairs.filter(Boolean) as [string, any][])); });
      }).catch(() => {});
      gsmApi.getSignalOverview().then(r => { if (!cancelled) setSamples(r.samples || []); }).catch(() => {});
      gsmApi.getPdpContexts().then(r => {
        if (cancelled) return;
        setPdpContexts(Object.fromEntries((r.contexts || []).map(c => [c.imsi, c])));
      }).catch(() => {});
    };
    load();
    const t = setInterval(load, 15000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  // Applied optimistically right after a successful block/unblock call so the
  // section reflects it immediately, rather than waiting up to 15s for the
  // next poll — the poll still reconciles with ground truth afterward.
  const setBtsBlocked = (id: string, blocked: boolean) =>
    setBtsEntries(prev => prev.map(e => (e.id === id ? { ...e, blocked } : e)));

  return { btsEntries, services, samples, linkStatus, pdpContexts, setBtsBlocked };
}

type Gsm2GUe = GsmSignalSample & { onChannel: boolean; pdpIp: string | null; pdpApn: string | null };
interface Gsm2GRow { bts: BtsEntry; index: number; ues: Gsm2GUe[]; omlUp: boolean | null }

// Attribute each measurement sample to a BTS. `s.bts` (from a live `show
// lchan`) is only set while the UE holds a dedicated channel right now — an
// idle-but-registered UE has `bts: null` and MUST still be shown (the old
// build regressed this by filtering on `s.bts === i`). With a single BTS,
// null-bts samples belong to it; with several, they go to an "unknown radio"
// bucket rather than vanishing.
function build2gRows(
  btsEntries: BtsEntry[], samples: GsmSignalSample[],
  linkStatus: Record<string, { omlConnected: boolean; rslConnected: boolean }>,
  pdpContexts: Record<string, PdpContext>,
): { rows: Gsm2GRow[]; unassigned: Gsm2GUe[] } {
  const rows: Gsm2GRow[] = btsEntries.map((bts, index) => {
    const ls = linkStatus[bts.id];
    return { bts, index, ues: [], omlUp: ls ? ls.omlConnected && ls.rslConnected : null };
  });
  const unassigned: Gsm2GUe[] = [];
  const single = btsEntries.length === 1;
  for (const s of samples) {
    const pdp = pdpContexts[s.imsi];
    const ue: Gsm2GUe = { ...s, onChannel: s.bts != null, pdpIp: pdp?.ipv4 ?? null, pdpApn: pdp?.apnInUse ?? null };
    if (s.bts != null && rows[s.bts]) rows[s.bts].ues.push(ue);
    else if (single) rows[0].ues.push(ue);
    else unassigned.push(ue);
  }
  return { rows, unassigned };
}

const GSM2G_UE_HEADER = (
  <div className="flex items-center gap-2 px-3 py-1.5 border-b border-nms-border bg-nms-surface-2/30 text-[10px] font-semibold text-nms-text-dim uppercase tracking-wider">
    <span className="w-3 flex-shrink-0" />
    <span className="flex-1">IMSI / Subscriber</span>
    <span className="w-24 text-center flex-shrink-0">MSISDN</span>
    <span className="w-28 text-center flex-shrink-0">Data IP</span>
    <span className="w-16 text-center flex-shrink-0">UL RxLev</span>
    <span className="w-14 text-center flex-shrink-0">RxQual</span>
    <span className="w-10 text-center flex-shrink-0">TA</span>
    <span className="w-16 text-right flex-shrink-0">State</span>
  </div>
);

function Gsm2GUeRow({ ue, onNavigate }: { ue: Gsm2GUe; onNavigate?: (imsi: string) => void }): JSX.Element {
  return (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-nms-border last:border-b-0 hover:bg-nms-surface-2/40 transition-colors">
      <ChevronRight className="w-3 h-3 text-nms-text-dim flex-shrink-0" />
      <div className="flex-1 min-w-0">
        <button onClick={() => onNavigate?.(ue.imsi)} className="text-xs font-mono text-nms-accent hover:underline text-left truncate block">{ue.imsi}</button>
        {ue.nickname && <span className="text-xs text-nms-text-dim block truncate">{ue.nickname}</span>}
      </div>
      <span className="w-24 text-center text-xs font-mono text-nms-text flex-shrink-0">{ue.msisdn || '—'}</span>
      <span className="w-28 text-center text-xs font-mono text-nms-text flex-shrink-0" title={ue.pdpIp ? `APN: ${ue.pdpApn || 'unknown'}` : 'No active GPRS/EDGE data session'}>{ue.pdpIp || '—'}</span>
      <span className="w-16 text-center text-xs font-mono text-nms-text flex-shrink-0">{ue.ulRxLevDbm !== null ? ue.ulRxLevDbm : '—'}</span>
      <span className="w-14 text-center text-xs font-mono text-nms-text-dim flex-shrink-0">{ue.ulRxQual !== null ? ue.ulRxQual : '—'}</span>
      <span className="w-10 text-center text-xs font-mono text-nms-text-dim flex-shrink-0">{ue.timingAdvance !== null ? ue.timingAdvance : '—'}</span>
      <span className="w-16 text-right flex-shrink-0">
        <span className={clsx('inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium',
          ue.onChannel ? 'bg-nms-green/10 text-nms-green' : 'bg-nms-text-dim/10 text-nms-text-dim')}>
          <Circle className="w-1.5 h-1.5 fill-current" />{ue.onChannel ? 'active' : 'idle'}
        </span>
      </span>
    </div>
  );
}

function Gsm2GBtsMeta({ b }: { b: BtsEntry }): JSX.Element {
  return (
    <span className="text-xs text-nms-text-dim">
      {b.remoteIp || 'local'} · LAC {b.locationAreaCode} · CI {b.cellIdentity}
      {b.gprsMode && b.gprsMode !== 'none' ? ` · ${b.gprsMode.toUpperCase()}` : ''}
    </span>
  );
}

function Gsm2GAbisDot({ omlUp, fallbackUp }: { omlUp: boolean | null; fallbackUp: boolean }): JSX.Element {
  const up = omlUp ?? fallbackUp;
  return (
    <span className="inline-flex items-center gap-1.5" title={omlUp === null ? 'Abis link state unknown — showing A-interface state' : up ? 'OML + RSL connected' : 'Abis link down'}>
      <Circle className={clsx('w-2 h-2', up ? 'fill-nms-green text-nms-green' : 'fill-nms-red text-nms-red')} />
      <span className={clsx('text-xs', up ? 'text-nms-green' : 'text-nms-red')}>{up ? 'Up' : 'Down'}</span>
    </span>
  );
}

// Deliberately distinct from RadioBlockButton above (Lock/Unlock icons, not
// Shield*) even though the label reuses "Block"/"Unblock" to match the
// user's own vocabulary for this page — the mechanism and blast radius are
// very different. RadioBlockButton fires an nftables rule on this host only
// ("the radio itself is not touched"); this fires a real osmo-bsc OML
// command AT the BTS itself, dropping every camped UE immediately. Reusing
// the exact same icon for both risked an operator assuming 2G Block is the
// same mild, fully-reversible-with-no-service-impact action 4G/5G's is.
function Gsm2GBlockButton({ bts, isAdmin, onRequestBlock, onUnblock }: {
  bts: BtsEntry; isAdmin: boolean;
  onRequestBlock: (bts: BtsEntry) => void; onUnblock: (id: string) => void;
}): JSX.Element | null {
  if (!isAdmin) return null;
  const blocked = !!bts.blocked;
  const cls = 'flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded transition-colors border flex-shrink-0';
  return blocked ? (
    <button onClick={(e) => { e.stopPropagation(); onUnblock(bts.id); }} title="Unlock this BTS at osmo-bsc — resumes broadcasting and accepting UEs"
      className={clsx(cls, 'animate-flash-red text-nms-red border-nms-red/40 hover:text-white hover:bg-nms-red-strong')}>
      <Unlock className="w-2.5 h-2.5" />Unblock
    </button>
  ) : (
    <button onClick={(e) => { e.stopPropagation(); onRequestBlock(bts); }} title="Administratively lock this BTS at osmo-bsc — drops camped UEs immediately and takes it off the air"
      className={clsx(cls, 'text-nms-red hover:text-white hover:bg-nms-red-strong border-nms-red/40 hover:border-nms-red')}>
      <Lock className="w-2.5 h-2.5" />Block
    </button>
  );
}

function Gsm2GBandTag({ b }: { b: BtsEntry }): JSX.Element {
  return <span className="text-[10px] font-mono text-teal-400 bg-teal-500/10 border border-teal-500/30 px-1.5 py-0.5 rounded">{b.band} · ARFCN {b.arfcn}</span>;
}

function Gsm2GBlockedBadge(): JSX.Element {
  return (
    <span className="flex items-center gap-1 text-[10px] font-bold text-nms-red bg-nms-red/10 border border-nms-red/30 px-1.5 py-0.5 rounded" title="Locked at osmo-bsc — off the air until Unblocked">
      <Lock className="w-2.5 h-2.5" />BTS BLOCKED
    </span>
  );
}

interface Gsm2GBlockProps {
  isAdmin: boolean;
  onRequestBlock: (bts: BtsEntry) => void;
  onUnblock: (id: string) => void;
}

// 2G BTS entries have no IP of their own (osmo-bsc addresses them by index), so
// their group assignment is keyed by a prefixed BTS id in the same store the
// 4G/5G radios use. Band and Status grouping need no assignment at all on 2G —
// BtsEntry already carries its own `band`, and status is derived from the live
// OML link plus the admin lock.
function btsGroupKey(id: string): string { return `bts:${id}`; }

interface Gsm2GGroupProps {
  radioGroups: Record<string, string | null>;
  knownGroups: string[];
  onGroupSave: (radioKey: string, group: string) => Promise<void>;
}

/** Status label for 2G grouping. Ranked by STATUS_ORDER in radio-grouping.ts. */
function btsStatusLabel(r: Gsm2GRow): string {
  if (r.bts.blocked) return 'Blocked';
  if (r.omlUp === false) return 'Setup failed';
  return r.ues.length > 0 ? 'Connected' : 'Idle';
}

// ── 2G Layout A: Table (dense rows + inline nested UE list) ───────────────────
function Gsm2GTable({ rows, unassigned, aIfaceUp, onNavigate, radioGroups, knownGroups, onGroupSave, ...block }: {
  rows: Gsm2GRow[]; unassigned: Gsm2GUe[]; aIfaceUp: boolean; onNavigate?: (imsi: string) => void;
} & Gsm2GBlockProps & Gsm2GGroupProps): JSX.Element {
  return (
    <div className="border border-nms-border rounded-md overflow-hidden">
      <div className="bg-nms-surface-2 px-3 py-2 border-b border-nms-border grid grid-cols-[minmax(0,1fr)_4rem_7rem] text-xs font-semibold text-nms-text uppercase tracking-wider">
        <span>BTS / Band</span><span className="text-center">UEs</span><span className="text-right">Abis</span>
      </div>
      {rows.map((r, i) => (
        <div key={r.bts.id}>
          <div className={clsx(
            'grid grid-cols-[minmax(0,1fr)_4rem_7rem] items-start px-3 py-2 border-b border-nms-border',
            r.bts.blocked ? 'animate-flash-red ring-1 ring-inset ring-nms-red/40' : 'bg-nms-surface-2/20',
          )}>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5"><span className="text-sm font-mono font-semibold text-nms-text shrink-0">{r.bts.name}</span><Gsm2GBandTag b={r.bts} /><RadioGroupTag radioKey={btsGroupKey(r.bts.id)} group={radioGroups[btsGroupKey(r.bts.id)]} isAdmin={block.isAdmin} knownGroups={knownGroups} onSave={onGroupSave} />{r.bts.blocked && <Gsm2GBlockedBadge />}</div>
              <Gsm2GBtsMeta b={r.bts} />
            </div>
            <div className="text-center self-center"><span className="text-sm font-bold text-teal-400" title="Registered UEs seen on this BTS">{r.ues.length}</span></div>
            <div className="flex items-center justify-end gap-2 self-center"><Gsm2GAbisDot omlUp={r.omlUp} fallbackUp={aIfaceUp} /><Gsm2GBlockButton bts={r.bts} {...block} /></div>
          </div>
          {r.ues.length > 0 ? (
            <div className="bg-nms-surface-2/10">{i === 0 && GSM2G_UE_HEADER}{r.ues.map(ue => <Gsm2GUeRow key={ue.imsi} ue={ue} onNavigate={onNavigate} />)}</div>
          ) : (
            <div className="px-6 py-1.5 border-b border-nms-border/50 last:border-b-0"><span className="text-xs text-nms-text-dim italic">No registered UEs</span></div>
          )}
        </div>
      ))}
      {unassigned.length > 0 && (
        <div>
          <div className="px-3 py-2 border-b border-nms-border bg-nms-surface-2/20"><span className="text-sm font-mono font-semibold text-nms-text-dim">Radio not identified</span></div>
          <div className="bg-nms-surface-2/10">{GSM2G_UE_HEADER}{unassigned.map(ue => <Gsm2GUeRow key={ue.imsi} ue={ue} onNavigate={onNavigate} />)}</div>
        </div>
      )}
    </div>
  );
}

// ── 2G Layout B: Collapsible list ────────────────────────────────────────────
function Gsm2GAccordion({ rows, unassigned, aIfaceUp, onNavigate, radioGroups, knownGroups, onGroupSave, ...block }: {
  rows: Gsm2GRow[]; unassigned: Gsm2GUe[]; aIfaceUp: boolean; onNavigate?: (imsi: string) => void;
} & Gsm2GBlockProps & Gsm2GGroupProps): JSX.Element {
  const [open, setOpen] = useState<Set<string>>(() => new Set(rows.filter(r => r.ues.length > 0).map(r => r.bts.id)));
  const toggle = (id: string) => setOpen(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <div className="border border-nms-border rounded-md overflow-hidden divide-y divide-nms-border">
      {rows.map(r => {
        const isOpen = open.has(r.bts.id);
        return (
          <div key={r.bts.id} className={r.bts.blocked ? 'animate-flash-red' : undefined}>
            <button onClick={() => toggle(r.bts.id)} className="w-full flex items-center gap-2 px-3 py-2 hover:bg-nms-surface-2/50 transition-colors text-left">
              <ChevronRight className={clsx('w-3.5 h-3.5 text-nms-text-dim flex-shrink-0 transition-transform', isOpen && 'rotate-90')} />
              <span className="text-sm font-mono font-semibold text-nms-text">{r.bts.name}</span>
              <Gsm2GBandTag b={r.bts} />
              <RadioGroupTag radioKey={btsGroupKey(r.bts.id)} group={radioGroups[btsGroupKey(r.bts.id)]} isAdmin={block.isAdmin} knownGroups={knownGroups} onSave={onGroupSave} />
              {r.bts.blocked && <Gsm2GBlockedBadge />}
              <span className="ml-auto flex items-center gap-2 flex-shrink-0">
                <span className="text-xs font-semibold text-teal-400 bg-teal-500/10 px-1.5 py-0.5 rounded-full">{r.ues.length} UE{r.ues.length === 1 ? '' : 's'}</span>
                <Gsm2GAbisDot omlUp={r.omlUp} fallbackUp={aIfaceUp} />
                <Gsm2GBlockButton bts={r.bts} {...block} />
              </span>
            </button>
            {isOpen && (
              <div className="px-3 pb-3 pl-9 bg-nms-surface-2/10 space-y-2">
                <Gsm2GBtsMeta b={r.bts} />
                {r.ues.length > 0 ? (
                  <div className="border border-nms-border/50 rounded overflow-hidden">{GSM2G_UE_HEADER}{r.ues.map(ue => <Gsm2GUeRow key={ue.imsi} ue={ue} onNavigate={onNavigate} />)}</div>
                ) : (
                  <p className="text-xs text-nms-text-dim italic">No registered UEs</p>
                )}
              </div>
            )}
          </div>
        );
      })}
      {unassigned.length > 0 && (
        <div className="px-3 py-2 bg-nms-surface-2/10">
          <p className="text-xs font-semibold text-nms-text-dim mb-1">Radio not identified ({unassigned.length})</p>
          <div className="border border-nms-border/50 rounded overflow-hidden">{GSM2G_UE_HEADER}{unassigned.map(ue => <Gsm2GUeRow key={ue.imsi} ue={ue} onNavigate={onNavigate} />)}</div>
        </div>
      )}
    </div>
  );
}

// ── 2G Layout C: List + detail panel ────────────────────────────────────────
function Gsm2GSplit({ rows, unassigned, aIfaceUp, onNavigate, radioGroups, knownGroups, onGroupSave, ...block }: {
  rows: Gsm2GRow[]; unassigned: Gsm2GUe[]; aIfaceUp: boolean; onNavigate?: (imsi: string) => void;
} & Gsm2GBlockProps & Gsm2GGroupProps): JSX.Element {
  const [sel, setSel] = useState<string | null>(null);
  const selected = rows.find(r => r.bts.id === sel) ?? rows[0];
  return (
    <div className="border border-nms-border rounded-md overflow-hidden flex" style={{ minHeight: '180px' }}>
      <div className="w-48 flex-shrink-0 border-r border-nms-border divide-y divide-nms-border overflow-y-auto max-h-96">
        {rows.map(r => (
          <button key={r.bts.id} onClick={() => setSel(r.bts.id)}
            className={clsx('w-full flex items-center gap-1.5 px-2.5 py-2 text-left transition-colors',
              selected?.bts.id === r.bts.id ? 'bg-teal-500/10' : 'hover:bg-nms-surface-2/50',
              r.bts.blocked && 'animate-flash-red')}>
            <Circle className={clsx('w-1.5 h-1.5 flex-shrink-0', (r.omlUp ?? aIfaceUp) ? 'fill-nms-green text-nms-green' : 'fill-nms-red text-nms-red')} />
            <span className="text-xs font-mono text-nms-text truncate flex-1">{r.bts.name}</span>
            {r.bts.blocked && <Lock className="w-2.5 h-2.5 text-nms-red flex-shrink-0" aria-label="Blocked" />}
            <span className="text-[10px] font-semibold text-teal-400 flex-shrink-0">{r.ues.length}</span>
          </button>
        ))}
        {unassigned.length > 0 && (
          <button onClick={() => setSel('__unassigned__')}
            className={clsx('w-full flex items-center gap-1.5 px-2.5 py-2 text-left transition-colors', sel === '__unassigned__' ? 'bg-teal-500/10' : 'hover:bg-nms-surface-2/50')}>
            <Circle className="w-1.5 h-1.5 flex-shrink-0 fill-nms-text-dim text-nms-text-dim" />
            <span className="text-xs text-nms-text-dim truncate flex-1 italic">Radio not identified</span>
            <span className="text-[10px] font-semibold text-nms-text-dim flex-shrink-0">{unassigned.length}</span>
          </button>
        )}
      </div>
      <div className="flex-1 p-3 min-w-0">
        {sel === '__unassigned__' ? (
          <>
            <div className="text-xs text-nms-text-dim mb-2"><span className="font-bold text-nms-text-dim">{unassigned.length}</span> registered UE{unassigned.length === 1 ? '' : 's'} — not currently matched to a BTS</div>
            <div className="border border-nms-border/50 rounded overflow-hidden">{GSM2G_UE_HEADER}{unassigned.map(ue => <Gsm2GUeRow key={ue.imsi} ue={ue} onNavigate={onNavigate} />)}</div>
          </>
        ) : selected && (
          <>
            <div className="flex items-start justify-between gap-2 mb-2">
              <div>
                <div className="flex items-center gap-1.5 flex-wrap"><span className="text-base font-mono font-semibold text-nms-text">{selected.bts.name}</span><Gsm2GBandTag b={selected.bts} /><RadioGroupTag radioKey={btsGroupKey(selected.bts.id)} group={radioGroups[btsGroupKey(selected.bts.id)]} isAdmin={block.isAdmin} knownGroups={knownGroups} onSave={onGroupSave} />{selected.bts.blocked && <Gsm2GBlockedBadge />}</div>
                <Gsm2GBtsMeta b={selected.bts} />
              </div>
              <div className="flex items-center gap-2 flex-shrink-0"><Gsm2GAbisDot omlUp={selected.omlUp} fallbackUp={aIfaceUp} /><Gsm2GBlockButton bts={selected.bts} {...block} /></div>
            </div>
            <div className="text-xs text-nms-text-dim mb-2"><span className="font-bold text-teal-400">{selected.ues.length}</span> registered UE{selected.ues.length === 1 ? '' : 's'}</div>
            {selected.ues.length > 0 ? (
              <div className="border border-nms-border/50 rounded overflow-hidden">{GSM2G_UE_HEADER}{selected.ues.map(ue => <Gsm2GUeRow key={ue.imsi} ue={ue} onNavigate={onNavigate} />)}</div>
            ) : (
              <p className="text-xs text-nms-text-dim italic">No registered UEs</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Gsm2GSection({ btsEntries, services, samples, linkStatus, pdpContexts, layout, onNavigateToSubscriber, isAdmin, onRequestBlock, onUnblock,
  radioGroups, knownGroups, onGroupSave, groupKind }: {
  btsEntries: BtsEntry[]; services: Record<string, boolean>; samples: GsmSignalSample[];
  linkStatus: Record<string, { omlConnected: boolean; rslConnected: boolean }>;
  pdpContexts: Record<string, PdpContext>;
  layout: RadioLayoutKind;
  groupKind: RadioGroupKind;
  onNavigateToSubscriber?: (imsi: string) => void;
} & Gsm2GBlockProps & Gsm2GGroupProps): JSX.Element {
  const aIfaceUp = services['osmo-bsc'] === true && services['osmo-mgw'] === true;
  const { rows, unassigned } = build2gRows(btsEntries, samples, linkStatus, pdpContexts);
  const blockProps = { isAdmin, onRequestBlock, onUnblock };
  const groupProps = { radioGroups, knownGroups, onGroupSave };
  const { collapsed, toggle } = useCollapsedGroups('gsm-2g', groupKind);

  const renderLayout = (rs: Gsm2GRow[], un: Gsm2GUe[]) =>
    layout === 'accordion' ? <Gsm2GAccordion rows={rs} unassigned={un} aIfaceUp={aIfaceUp} onNavigate={onNavigateToSubscriber} {...blockProps} {...groupProps} />
    : layout === 'split'   ? <Gsm2GSplit     rows={rs} unassigned={un} aIfaceUp={aIfaceUp} onNavigate={onNavigateToSubscriber} {...blockProps} {...groupProps} />
    :                        <Gsm2GTable     rows={rs} unassigned={un} aIfaceUp={aIfaceUp} onNavigate={onNavigateToSubscriber} {...blockProps} {...groupProps} />;

  const groups = groupRadioRows(rows, groupKind, {
    group:  r => radioGroups[btsGroupKey(r.bts.id)],
    band:   r => r.bts.band,
    status: r => btsStatusLabel(r),
  });

  const grouped = groups.length > 1 || (groups.length === 1 && !groups[0].isUngrouped);

  const body = btsEntries.length === 0
    ? <p className="text-sm text-nms-text-dim py-6 text-center">No BTS configured — add one on the 2G GSM page.</p>
    : !grouped
      ? renderLayout(rows, unassigned)
      : (
        <div className="space-y-2">
          {groups.map((g, i) => (
            <RadioGroupShell key={g.key} name={g.name} isUngrouped={g.isUngrouped}
              collapsed={collapsed.has(g.key)} onToggle={() => toggle(g.key)}
              count={g.rows.length} countNoun="BTS"
              meta={(() => {
                const ueCount = g.rows.reduce((n, r) => n + r.ues.length, 0);
                return ueCount > 0
                  ? <span className="text-xs text-nms-accent font-semibold" title="UEs on this group's BTS">{ueCount} UE{ueCount === 1 ? '' : 's'}</span>
                  : null;
              })()}>
              {/* Unattributed UEs go to the LAST group only, so they appear
                  exactly once and in their usual place at the bottom. Each 2G
                  layout renders that block differently (a pseudo-row, a labelled
                  panel, a selectable list entry), so it cannot be hoisted out
                  without redesigning all three — and the last group is the
                  catch-all whenever one exists, which is where UEs that could
                  not be attributed to a BTS belong anyway. */}
              {renderLayout(g.rows, i === groups.length - 1 ? unassigned : [])}
            </RadioGroupShell>
          ))}
        </div>
      );
  return (
    <div>
      <SectionHeader label="2G GSM" color="2G" />
      <div className="nms-card">
        <div className="flex items-center gap-3 mb-4">
          <div className={clsx('p-2 rounded-lg', aIfaceUp ? 'bg-teal-500/10' : 'bg-nms-surface-2')}>
            <Signal className={clsx('w-5 h-5', aIfaceUp ? 'text-teal-400' : 'text-nms-text-dim')} />
          </div>
          <div>
            <h2 className="text-lg font-semibold font-display text-nms-text">A-interface</h2>
            <p className="text-xs text-nms-text-dim">Control + User Plane (osmo-bsc ↔ osmo-msc / osmo-mgw)</p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <span className={clsx('text-xs font-mono px-2 py-0.5 rounded-full border flex items-center gap-1',
              aIfaceUp ? 'text-green-400 bg-green-500/10 border-green-500/30' : 'text-red-400 bg-red-500/10 border-red-500/30')}>
              <span className={clsx('w-1.5 h-1.5 rounded-full', aIfaceUp ? 'bg-green-400 animate-pulse' : 'bg-red-500')} />
              {aIfaceUp ? 'Up' : 'Down'}
            </span>
          </div>
        </div>
        {body}
      </div>
    </div>
  );
}

function SectionHeader({ label, color }: { label: string; color: '4G' | '5G' | '2G' | '3G' }): JSX.Element {
  const cls = color === '5G' ? 'bg-nms-accent/15 text-nms-accent'
    : color === '2G' ? 'bg-teal-500/15 text-teal-400'
    : color === '3G' ? 'bg-indigo-500/15 text-indigo-400'
    : 'bg-purple-500/15 text-purple-400';
  return (
    <div className="flex items-center gap-3 mb-3">
      <span className={clsx('text-xs font-bold uppercase tracking-widest px-2.5 py-1 rounded', cls)}>{label}</span>
      <div className="flex-1 h-px bg-nms-border" />
    </div>
  );
}

// ── 3G / UMTS (OsmoHNBGW) ───────────────────────────────────────────────────
// Deliberately lighter-weight than the 2G section above: OsmoHNBGW doesn't
// (yet) expose any per-subscriber/per-CN-link RF or session data the way
// osmo-bsc's meas-feed does for 2G, so there's no per-UE sub-list to show —
// just what's actually there: which HNBs are registered (from HNBGW's own
// `show hnb all`) and the Iu-CS/Iu-PS link's up/down state. Real UE-level
// visibility here is future work once RANAP-level CN-link tracking exists
// on the backend, not something to fake now.
function useUmts3GData() {
  const [hnbs, setHnbs] = useState<RegisteredHnb[]>([]);
  const [servicesUp, setServicesUp] = useState(false);
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    if (!FEATURES.hnbgw) return;
    let cancelled = false;
    const load = () => {
      hnbgwApi.getStatus().then(s => {
        if (cancelled) return;
        setInstalled(s.installedOnDisk);
        setServicesUp(!!s.services?.['osmo-hnbgw']);
        setHnbs(parseHnbList(s.hnbListRaw || ''));
      }).catch(() => {});
    };
    load();
    const t = setInterval(load, 15000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  return { hnbs, servicesUp, installed };
}

function Umts3GSection({ hnbs, servicesUp, installed }: { hnbs: RegisteredHnb[]; servicesUp: boolean; installed: boolean }): JSX.Element {
  return (
    <div>
      <SectionHeader label="3G UMTS" color="3G" />
      <div className="nms-card">
        <div className="flex items-center gap-3 mb-4">
          <div className={clsx('p-2 rounded-lg', servicesUp ? 'bg-indigo-500/10' : 'bg-nms-surface-2')}>
            <Radio className={clsx('w-5 h-5', servicesUp ? 'text-indigo-400' : 'text-nms-text-dim')} />
          </div>
          <div>
            <h2 className="text-lg font-semibold font-display text-nms-text">Iu interface</h2>
            <p className="text-xs text-nms-text-dim">Iu-CS/Iu-PS (OsmoHNBGW ↔ osmo-msc/osmo-sgsn via osmo-stp)</p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <span className={clsx('text-xs font-mono px-2 py-0.5 rounded-full border flex items-center gap-1',
              servicesUp ? 'text-green-400 bg-green-500/10 border-green-500/30' : 'text-red-400 bg-red-500/10 border-red-500/30')}>
              <span className={clsx('w-1.5 h-1.5 rounded-full', servicesUp ? 'bg-green-400 animate-pulse' : 'bg-red-500')} />
              {servicesUp ? 'Up' : 'Down'}
            </span>
          </div>
        </div>
        {!installed ? (
          <p className="text-sm text-nms-text-dim py-6 text-center">Not installed — set it up on the 3G UMTS page.</p>
        ) : hnbs.length === 0 ? (
          <p className="text-sm text-nms-text-dim py-6 text-center">No HNB registered yet.</p>
        ) : (
          <div className="border border-nms-border rounded-md overflow-hidden divide-y divide-nms-border">
            {hnbs.map(h => (
              <div key={h.identity + h.remoteAddr} className="flex items-center justify-between px-3 py-2 bg-nms-surface-2/20">
                <div>
                  <span className="text-sm font-mono font-semibold text-nms-text">{h.identity}</span>
                  <span className="text-xs text-nms-text-dim ml-2">{h.remoteAddr}</span>
                </div>
                <span className="text-xs font-mono text-nms-text-dim">MCC {h.mcc} MNC {h.mnc} LAC {h.lac} CID {h.cid}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export const RANPage: React.FC<RANPageProps> = ({ onNavigateToSubscriber }) => {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const interfaceStatus      = useTopologyStore(s => s.interfaceStatus);
  const fetchInterfaceStatus = useTopologyStore(s => s.fetchInterfaceStatus);

  const [showIPTable, setShowIPTable] = useState(false);
  const [allConfigs, setAllConfigs]   = useState<any>(null);
  const loadConfigs = useCallback(async () => {
    try {
      const [configs, imsStatus, pstnStatus, asterisk2gStatus, gsmStatus, hnbgwStatus, vowifiStatus, secgwStatus, ocsStatus, smsStatus, mmsStatus] = await Promise.all([
        configApi.getAll(),
        imsApi.getStatus().catch(() => null),
        pstnApi.getStatus().catch(() => null),
        asterisk2gApi.getStatus().catch(() => null),
        gsmApi.getStatus().catch(() => null),
        hnbgwApi.getStatus().catch(() => null),
        vowifiApi.getStatus().catch(() => null),
        secgwApi.getStatus().catch(() => null),
        ocsApi.getStatus().catch(() => null),
        smsApi.getStatus().catch(() => null),
        mmsApi.getStatus().catch(() => null),
      ]);
      setAllConfigs({
        ...configs,
        _ims: imsStatus?.currentConfig ?? null,
        _pstn: pstnStatus ?? null,
        _asterisk2g: asterisk2gStatus ?? null,
        _gsm: gsmStatus ?? null,
        _hnbgw: hnbgwStatus ?? null,
        _vowifi: vowifiStatus ?? null,
        _secgw: secgwStatus ?? null,
        _ocs: ocsStatus ?? null,
        _sms: smsStatus ?? null,
        _mms: mmsStatus ?? null,
      });
    } catch { /* silent */ }
  }, []);

  const [radioTagsFull, setRadioTagsFull] = useState<Record<string, RadioTagFull>>({});
  const loadTags = useCallback(async () => {
    try { setRadioTagsFull(await radioTagsApi.getAllFull()); } catch { /* silent */ }
  }, []);

  const [blockedIps, setBlockedIps] = useState<Set<string>>(new Set());
  const loadBlocked = useCallback(async () => {
    try { setBlockedIps(new Set((await radioBlockApi.getAll()).map(b => b.ip))); } catch { /* silent */ }
  }, []);

  const [blockedGnbIps, setBlockedGnbIps] = useState<Set<string>>(new Set());
  const loadBlockedGnbs = useCallback(async () => {
    try { setBlockedGnbIps(new Set((await gnbBlockApi.getAll()).map(b => b.ip))); } catch { /* silent */ }
  }, []);

  const [blockedUeImsis, setBlockedUeImsis] = useState<Set<string>>(new Set());
  const loadBlockedUes = useCallback(async () => {
    try { setBlockedUeImsis(new Set((await getBlockedUes()).map(b => b.imsi))); } catch { /* silent */ }
  }, []);

  useEffect(() => {
    fetchInterfaceStatus(); loadTags(); loadConfigs(); loadBlocked(); loadBlockedGnbs(); loadBlockedUes();
    const interval = setInterval(fetchInterfaceStatus, 30000);
    return () => clearInterval(interval);
  }, [fetchInterfaceStatus, loadTags, loadConfigs, loadBlocked, loadBlockedGnbs, loadBlockedUes]);

  // Blocking severs S1-MME/S1-U (4G) or N2/N3 (5G) to the core from the NMS side (nftables),
  // without touching the radio itself — a real, live-impact action, so it's gated behind an
  // in-app confirmation modal (pendingBlockIp/pendingBlockGnbIp + <ConfirmModal> below) rather
  // than window.confirm(), which is a native browser popup that can't be styled to match this app.
  const [pendingBlockIp, setPendingBlockIp] = useState<string | null>(null);
  const [pendingBlockGnbIp, setPendingBlockGnbIp] = useState<string | null>(null);

  const handleBlock = useCallback(async (ip: string) => {
    try {
      await radioBlockApi.block(ip);
      setBlockedIps(prev => new Set(prev).add(ip));
      toast.success(`${ip} blocked`);
    } catch { toast.error('Failed to block radio'); }
  }, []);

  const handleUnblock = useCallback(async (ip: string) => {
    try {
      await radioBlockApi.unblock(ip);
      setBlockedIps(prev => { const next = new Set(prev); next.delete(ip); return next; });
      toast.success(`${ip} unblocked`);
    } catch { toast.error('Failed to unblock radio'); }
  }, []);

  const handleBlockGnb = useCallback(async (ip: string) => {
    try {
      await gnbBlockApi.block(ip);
      setBlockedGnbIps(prev => new Set(prev).add(ip));
      toast.success(`${ip} blocked`);
    } catch { toast.error('Failed to block gNodeB'); }
  }, []);

  const handleUnblockGnb = useCallback(async (ip: string) => {
    try {
      await gnbBlockApi.unblock(ip);
      setBlockedGnbIps(prev => { const next = new Set(prev); next.delete(ip); return next; });
      toast.success(`${ip} unblocked`);
    } catch { toast.error('Failed to unblock gNodeB'); }
  }, []);

  // Same confirm-modal gating as radio blocking — this fires a real Cancel-Location-Request
  // (immediate detach) plus a persistent nftables block, not a reversible-by-accident action.
  const [pendingBlockUeImsi, setPendingBlockUeImsi] = useState<string | null>(null);

  const handleBlockUe = useCallback(async (imsi: string) => {
    try {
      const result = await blockUe(imsi);
      setBlockedUeImsis(prev => new Set(prev).add(imsi));
      if (result.detach.attempted && result.detach.status === 'success') {
        toast.success(`${imsi} detached and blocked`);
      } else if (result.detach.attempted) {
        // The block itself DID apply — the detach is best-effort — but a
        // detach that failed is not a success, and reporting it with
        // toast.success made "blocked but still connected until it next
        // re-attaches" look identical to a clean kick.
        toast.error(`${imsi} blocked, but the detach failed (${result.detach.status ?? 'no response'}) — it stays connected until it re-attaches`);
      } else {
        toast.success(`${imsi} blocked`);
      }
    } catch { toast.error('Failed to block UE'); }
  }, []);

  const handleUnblockUe = useCallback(async (imsi: string) => {
    try {
      await unblockUe(imsi);
      setBlockedUeImsis(prev => { const next = new Set(prev); next.delete(imsi); return next; });
      toast.success(`${imsi} unblocked`);
    } catch { toast.error('Failed to unblock UE'); }
  }, []);

  // Bounce: force the UE off with the re-attach flag set so it comes straight
  // back — the operator-side equivalent of toggling airplane mode. Confirmed
  // first like blocking is, because it really does drop a live subscriber's
  // session; unlike blocking, nothing persists afterwards.
  const [pendingBounceUe, setPendingBounceUe] = useState<{ imsi: string; gen: string; cmState?: string } | null>(null);
  const [bouncingUe, setBouncingUe] = useState<string | null>(null);

  const handleBounceUe = useCallback(async (imsi: string) => {
    setBouncingUe(imsi);
    try {
      const r = await deregisterUe(imsi);
      // Every one of these is a real, reportable outcome rather than a
      // failure, so each gets its own wording. Reporting "bounced" for a UE
      // that was never notified is the specific thing this avoids.
      if (r.status === 'detached-sent' && r.reattachRequested) {
        toast.success(`${imsi} bounced — it should re-attach on its own shortly`);
      } else if (r.status === 'detached-sent') {
        toast.error(r.message);
      } else if (r.status === 'not-attached') {
        toast(`${imsi} is not currently attached — nothing to bounce`);
      } else {
        toast.error(r.message, { duration: 8000 });
      }
      // The UE drops out of the live list on a real detach, so refresh rather
      // than leaving a row that no longer exists.
      fetchInterfaceStatus();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to bounce UE');
    } finally {
      setBouncingUe(null);
    }
  }, [fetchInterfaceStatus]);

  // Derived, nickname-only view — matches every existing `radioTags[ip]` call
  // site's expectations unchanged.
  const radioTags = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [ip, t] of Object.entries(radioTagsFull)) if (t.nickname) out[ip] = t.nickname;
    return out;
  }, [radioTagsFull]);
  const radioBands = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [ip, t] of Object.entries(radioTagsFull)) if (t.band) out[ip] = t.band;
    return out;
  }, [radioTagsFull]);
  const radioGroups = useMemo(() => {
    const out: Record<string, string | null> = {};
    for (const [ip, t] of Object.entries(radioTagsFull)) if (t.group) out[ip] = t.group;
    return out;
  }, [radioTagsFull]);
  // Distinct tagged bands, for the filter dropdown's option list.
  const bandOptions = useMemo(
    () => [...new Set(Object.values(radioBands))].sort(),
    [radioBands],
  );
  // Distinct group names, for the inline assignment editor's datalist. Sorted
  // numeric-aware to match how groupRadioRows() orders the group headers, so the
  // pick list and the page read in the same order.
  const knownGroups = useMemo(
    () => [...new Set(Object.values(radioGroups).filter((g): g is string => !!g))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })),
    [radioGroups],
  );

  const handleTagSave = useCallback(async (ip: string, nickname: string) => {
    try {
      await radioTagsApi.set(ip, nickname);
      setRadioTagsFull(prev => ({ ...prev, [ip]: { ...prev[ip], nickname, band: prev[ip]?.band ?? null, group: prev[ip]?.group ?? null } }));
      toast.success(nickname ? `Tag saved: ${nickname}` : 'Tag removed', { duration: 2000 });
    } catch { toast.error('Failed to save tag'); }
  }, []);

  const handleBandSave = useCallback(async (ip: string, band: string) => {
    try {
      await radioTagsApi.setBand(ip, band);
      setRadioTagsFull(prev => ({ ...prev, [ip]: { ...prev[ip], nickname: prev[ip]?.nickname ?? '', band: band || null, group: prev[ip]?.group ?? null } }));
      toast.success(band ? `Band tagged: ${band}` : 'Band tag removed', { duration: 2000 });
    } catch { toast.error('Failed to save band'); }
  }, []);

  const handleGroupSave = useCallback(async (ip: string, group: string) => {
    try {
      await radioTagsApi.setGroup(ip, group);
      setRadioTagsFull(prev => ({
        ...prev,
        [ip]: { ...prev[ip], nickname: prev[ip]?.nickname ?? '', band: prev[ip]?.band ?? null, group: group || null },
      }));
      toast.success(group ? `Added to group: ${group}` : 'Removed from group', { duration: 2000 });
    } catch { toast.error('Failed to save group'); }
  }, []);

  // ── Filters (band + partial IP) ─────────────────────────────────────────
  const [bandFilter, setBandFilter] = useState('');
  const [ipFilter, setIpFilter]     = useState('');
  const hasActiveFilter = !!bandFilter || !!ipFilter.trim();
  const matchesFilter = useCallback((ip: string) => {
    if (bandFilter && radioBands[ip] !== bandFilter) return false;
    if (ipFilter.trim() && !ip.toLowerCase().includes(ipFilter.trim().toLowerCase())) return false;
    return true;
  }, [bandFilter, ipFilter, radioBands]);

  const s1mmeActive = interfaceStatus?.s1mme?.active            || false;
  const s1mmeRadios = withBlockedRadios((interfaceStatus?.s1mme?.connectedEnodebs || []) as ConnectedRadio[], blockedIps).filter(r => matchesFilter(r.ip));
  const s1uActive   = interfaceStatus?.s1u?.active               || false;
  const s1uRadios   = withBlockedRadios((interfaceStatus?.s1u?.connectedEnodebs   || []) as ConnectedRadio[], blockedIps).filter(r => matchesFilter(r.ip));
  const n2Active    = interfaceStatus?.n2?.active                || false;
  const n2Radios    = withBlockedRadios((interfaceStatus?.n2?.connectedGnodebs || []) as ConnectedRadio[], blockedGnbIps).filter(r => matchesFilter(r.ip));
  const n3Active    = interfaceStatus?.n3?.active                || false;
  const n3Radios    = withBlockedRadios((interfaceStatus?.n3?.connectedGnodebs || []) as ConnectedRadio[], blockedGnbIps).filter(r => matchesFilter(r.ip));
  // Memoised only to keep their identity stable: the `|| []` builds a fresh
  // array on every render whenever the field is absent, which made the
  // allSessions memo below recompute on every render while no UEs were
  // attached — the exact case where there is nothing to recompute.
  const activeUEs4G = useMemo(
    () => (interfaceStatus?.activeUEs4G || []) as ActiveUE[],
    [interfaceStatus?.activeUEs4G],
  );
  const activeUEs5G = useMemo(
    () => (interfaceStatus?.activeUEs5G || []) as ActiveUE[],
    [interfaceStatus?.activeUEs5G],
  );
  const gsm2g = useGsm2GData();
  const umts3g = useUmts3GData();

  // 2G BTS admin-lock — a real osmo-bsc OML command to the radio itself (see
  // Gsm2GBlockButton's comment), so it gets the same confirm-modal gating as
  // the nftables blocks above even though the underlying mechanism differs.
  const [pendingBlockBts, setPendingBlockBts] = useState<BtsEntry | null>(null);

  const handleBlockBts = useCallback(async (id: string) => {
    try {
      await gsmApi.blockBts(id);
      gsm2g.setBtsBlocked(id, true);
      toast.success('BTS locked');
    } catch { toast.error('Failed to lock BTS'); }
  }, [gsm2g]);

  const handleUnblockBts = useCallback(async (id: string) => {
    try {
      await gsmApi.unblockBts(id);
      gsm2g.setBtsBlocked(id, false);
      toast.success('BTS unlocked');
    } catch { toast.error('Failed to unlock BTS'); }
  }, [gsm2g]);

  const [sortCol, setSortCol] = useState<'imsi' | 'ip' | 'apn'>('imsi');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const handleSort = (col: 'imsi' | 'ip' | 'apn') => {
    if (sortCol === col) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
  };
  const SortIcon = ({ col }: { col: 'imsi' | 'ip' | 'apn' }) => {
    if (sortCol !== col) return <span className="opacity-30">⇅</span>;
    return sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-nms-accent inline" /> : <ArrowDown className="w-3 h-3 text-nms-accent inline" />;
  };

  const allSessions = useMemo(() => {
    const combined = [
      ...activeUEs4G.map(ue => ({ ...ue, gen: '4G' as const })),
      ...activeUEs5G.map(ue => ({ ...ue, gen: '5G' as const })),
      // 2G CS has no PDP-context IP — ip is '—'. "Active" here means a
      // subscriber with a recent dedicated-channel measurement report;
      // radioIp carries the BTS name (not an IP — 2G radios are named, not
      // IP-keyed here) so the shared Radio column populates.
      ...gsm2g.samples.map(s => ({
        ip: '—', imsi: s.imsi, nickname: s.nickname ?? undefined,
        cmState: s.bts != null ? 'connected' : 'idle',
        radioIp: s.bts != null ? (gsm2g.btsEntries[s.bts]?.name ?? undefined) : undefined,
        gen: '2G' as const,
      })),
    ] as Array<ActiveUE & { gen: '4G' | '5G' | '2G' }>;
    // Same band/partial-IP filter as the radio cards, applied via each
    // session's own radioIp — a UE whose radio isn't in the filtered set
    // shouldn't show up here either. A UE with no known radioIp (metrics
    // fallback) always passes through, since there's nothing to filter on.
    // 2G rows carry a BTS name (not an IP) in radioIp and aren't part of the
    // IP/band tagging system the filter works against — always pass them.
    const filtered = combined.filter(ue => ue.gen === '2G' || !ue.radioIp || matchesFilter(ue.radioIp));
    return filtered.sort((a, b) => {
      let av = '', bv = '';
      if (sortCol === 'imsi')      { av = a.imsi || '';        bv = b.imsi || ''; }
      else if (sortCol === 'ip')   { av = a.ip || '';          bv = b.ip || ''; }
      else if (sortCol === 'apn')  { av = a.dnn || a.apn || ''; bv = b.dnn || b.apn || ''; }
      const cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
      return sortDir === 'asc' ? cmp : -cmp;
    });
    // gsm2g.btsEntries is read above (it resolves a sample's numeric bts to a
    // name) and must be listed: btsEntries and samples arrive from two
    // separate fetches, so a btsEntries-only change left every 2G row's
    // radioIp at undefined — a blank Radio column, and rows that bypass the
    // band/IP filter as "no known radio" — until the next samples poll
    // happened to recompute this.
  }, [activeUEs4G, activeUEs5G, gsm2g.samples, gsm2g.btsEntries, sortCol, sortDir, matchesFilter]);

  const isMetricsFallback = allSessions.some(s => s.metricsOnly);

  // Radio list layout — user-selectable, persisted to localStorage as this operator's own
  // default (per-browser, not backend-persisted — this is a display preference, not shared
  // operational data). radioLayout is the live selection for this view; defaultRadioLayout
  // tracks what's actually saved, so "Set as Default" can show whether they already match.
  const [radioLayout, setRadioLayout] = useState<RadioLayoutKind>(loadDefaultRadioLayout);
  const [defaultRadioLayout, setDefaultRadioLayout] = useState<RadioLayoutKind>(loadDefaultRadioLayout);
  // How the radio lists are grouped. Persisted immediately rather than behind a
  // "set as default" pin like the layout above: there is only one sensible
  // answer per operator, and a grouping that resets on reload is just annoying.
  const [groupKind, setGroupKindState] = useState<RadioGroupKind>(loadRadioGroupKind);
  const setGroupKind = useCallback((kind: RadioGroupKind) => {
    setGroupKindState(kind);
    try { localStorage.setItem(RADIO_GROUP_KIND_STORAGE_KEY, kind); } catch { /* unavailable */ }
  }, []);
  const handleSetDefaultLayout = useCallback(() => {
    try { localStorage.setItem(RADIO_LAYOUT_STORAGE_KEY, radioLayout); } catch { /* localStorage unavailable */ }
    setDefaultRadioLayout(radioLayout);
    toast.success(`${RADIO_LAYOUTS.find(l => l.key === radioLayout)?.label} set as your default layout`, { duration: 2500 });
  }, [radioLayout]);

  const sharedCardProps = { radioTags, radioBands, isAdmin, onTagSave: handleTagSave, onBandSave: handleBandSave, onNavigateToSubscriber, hasActiveFilter, layout: radioLayout,
    radioGroups, knownGroups, groupKind, onGroupSave: handleGroupSave };
  const radioBlockProps = { blockedIps, onRequestBlock: setPendingBlockIp, onUnblock: handleUnblock };
  const gnbBlockProps = { blockedIps: blockedGnbIps, onRequestBlock: setPendingBlockGnbIp, onUnblock: handleUnblockGnb };

  return (
    <div className="px-4 pt-6 max-w-[1600px] mx-auto space-y-8">

      {showIPTable && allConfigs && (
        <IPPlumbingModal configs={allConfigs} onClose={() => setShowIPTable(false)} />
      )}

      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold font-display text-nms-text">RAN Network</h1>
          <p className="text-sm text-nms-text-dim mt-1">Radio Access Network — interface status, connected radios, and active UE sessions</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {/* Grouping — applies to every radio list below, 2G included. */}
          <select aria-label="Group radios by" value={groupKind}
            onChange={e => setGroupKind(e.target.value as RadioGroupKind)}
            className="nms-input text-sm py-2 px-2.5 w-auto" title="Group the radio lists by">
            {RADIO_GROUP_KINDS.map(g => <option key={g.key} value={g.key}>Group by: {g.label}</option>)}
          </select>
          {/* Radio list layout — applies to every S1-MME/S1-U/N2/N3 radio list below. */}
          <select aria-label="Radio list layout" value={radioLayout} onChange={e => setRadioLayout(e.target.value as RadioLayoutKind)}
            className="nms-input text-sm py-2 px-2.5 w-auto" title="Radio list layout">
            {RADIO_LAYOUTS.map(l => <option key={l.key} value={l.key}>{l.label}</option>)}
          </select>
          <button onClick={handleSetDefaultLayout} disabled={radioLayout === defaultRadioLayout}
            className="p-2 rounded-md border border-nms-border text-nms-text-dim hover:text-nms-accent hover:border-nms-accent/50 disabled:opacity-40 disabled:cursor-default disabled:hover:text-nms-text-dim disabled:hover:border-nms-border transition-colors"
            title={radioLayout === defaultRadioLayout ? 'This is already your default layout' : 'Remember this layout as your default for next time you open this page'}>
            <Pin className="w-4 h-4" />
          </button>
          <button onClick={() => { loadConfigs(); setShowIPTable(true); }}
            className="nms-btn border border-nms-border text-nms-text-dim hover:text-nms-text hover:border-nms-accent/50 flex items-center gap-2 text-sm shrink-0"
            title="Show all IPs used by Open5GS and what they are for">
            <Map className="w-4 h-4" /> IP Plumbing
          </button>
        </div>
      </div>

      {/* Filter bar — applies to every radio card below and the All Sessions
          table (via each session's own radioIp). */}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex items-center gap-1.5 text-xs text-nms-text-dim shrink-0">
          <Filter className="w-3.5 h-3.5" /> Filter
        </div>
        <select aria-label="Filter by band" value={bandFilter} onChange={e => setBandFilter(e.target.value)}
          className="nms-input text-sm py-1.5 px-2.5 w-auto">
          <option value="">All bands</option>
          {bandOptions.map(b => <option key={b} value={b}>{b}</option>)}
        </select>
        <input aria-label="Filter by IP" value={ipFilter} onChange={e => setIpFilter(e.target.value)}
          placeholder="Filter by IP (e.g. 10.0.2)" className="nms-input text-sm py-1.5 px-2.5 w-48 font-mono" />
        {hasActiveFilter && (
          <button onClick={() => { setBandFilter(''); setIpFilter(''); }}
            className="text-xs text-nms-text-dim hover:text-nms-text flex items-center gap-1">
            <X className="w-3 h-3" /> Clear
          </button>
        )}
        {bandOptions.length === 0 && (
          <span className="text-xs text-nms-text-dim/60 italic">No radios tagged with a band yet — click the pencil next to a radio's IP below to add one.</span>
        )}
      </div>

      {/* 4G EPC */}
      <div>
        <SectionHeader label="4G EPC" color="4G" />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <InterfaceCard icon={<Radio className="w-5 h-5" />} title="S1-MME Interface" subtitle="Control Plane (MME ↔ eNodeB)" active={s1mmeActive} radios={s1mmeRadios} deviceLabel="eNodeB" generation="4G" ues={activeUEs4G} {...sharedCardProps} {...radioBlockProps} />
          <InterfaceCard icon={<Activity className="w-5 h-5" />} title="S1-U Interface" subtitle="User Plane (SGW-U ↔ eNodeB)" active={s1uActive} radios={s1uRadios} deviceLabel="eNodeB" generation="4G" ues={activeUEs4G} {...sharedCardProps} {...radioBlockProps} />
        </div>
      </div>

      {/* 5G NR */}
      <div>
        <SectionHeader label="5G NR" color="5G" />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <InterfaceCard icon={<Wifi className="w-5 h-5" />} title="N2 Interface" subtitle="Control Plane (AMF ↔ gNodeB)" active={n2Active} radios={n2Radios} deviceLabel="gNodeB" generation="5G" ues={activeUEs5G} {...sharedCardProps} {...gnbBlockProps} />
          <InterfaceCard icon={<Network className="w-5 h-5" />} title="N3 Interface" subtitle="User Plane (UPF ↔ gNodeB)" active={n3Active} radios={n3Radios} deviceLabel="gNodeB" generation="5G" ues={activeUEs5G} {...sharedCardProps} {...gnbBlockProps} />
        </div>
      </div>

      {FEATURES.gsm && (
        <Gsm2GSection btsEntries={gsm2g.btsEntries} services={gsm2g.services} samples={gsm2g.samples} linkStatus={gsm2g.linkStatus} pdpContexts={gsm2g.pdpContexts} layout={radioLayout} onNavigateToSubscriber={onNavigateToSubscriber}
          isAdmin={isAdmin} onRequestBlock={setPendingBlockBts} onUnblock={handleUnblockBts}
          radioGroups={radioGroups} knownGroups={knownGroups} groupKind={groupKind} onGroupSave={handleGroupSave} />
      )}

      {FEATURES.hnbgw && (
        <Umts3GSection hnbs={umts3g.hnbs} servicesUp={umts3g.servicesUp} installed={umts3g.installed} />
      )}

      {/* All Sessions */}
      <div className="nms-card">
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-lg bg-nms-accent/10"><Users className="w-5 h-5 text-nms-accent" /></div>
          <div>
            <h2 className="text-lg font-semibold font-display text-nms-text">All Active UE Sessions</h2>
            <p className="text-xs text-nms-text-dim">Combined 4G + 5G{FEATURES.gsm ? ' + 2G' : ''} session summary</p>
          </div>
          <div className="ml-auto flex items-center gap-3">
            {isMetricsFallback && (
              <span className="text-xs font-medium text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded flex items-center gap-1">⚠ Metrics fallback</span>
            )}
            {activeUEs4G.length > 0 && <span className="text-xs font-medium text-purple-400 bg-purple-500/10 px-2 py-0.5 rounded">{activeUEs4G.length} 4G</span>}
            {activeUEs5G.length > 0 && <span className="text-xs font-medium text-nms-accent bg-nms-accent/10 px-2 py-0.5 rounded">{activeUEs5G.length} 5G</span>}
            {gsm2g.samples.length > 0 && <span className="text-xs font-medium text-teal-400 bg-teal-500/10 px-2 py-0.5 rounded">{gsm2g.samples.length} 2G</span>}
            <span className="text-sm font-semibold text-nms-accent">{allSessions.length} {allSessions.length === 1 ? 'session' : 'sessions'}</span>
          </div>
        </div>

        {allSessions.length > 0 ? (
          <div className="border border-nms-border rounded-md overflow-hidden">
            <div className="nms-table-scroll"><table className="w-full text-sm">
              <thead className="bg-nms-surface-2 border-b border-nms-border">
                <tr>
                  <th className="px-3 py-2.5 text-left text-xs font-semibold text-nms-text uppercase tracking-wider min-w-[180px]">
                    <button onClick={() => handleSort('imsi')} className="flex items-center gap-1 hover:text-nms-accent transition-colors">IMSI <SortIcon col="imsi" /></button>
                  </th>
                  <th className="px-3 py-2.5 text-left text-xs font-semibold text-nms-text uppercase tracking-wider">
                    <button onClick={() => handleSort('ip')} className="flex items-center gap-1 hover:text-nms-accent transition-colors">UE IP <SortIcon col="ip" /></button>
                  </th>
                  <th className="px-3 py-2.5 text-left text-xs font-semibold text-nms-text uppercase tracking-wider min-w-[140px]">Radio</th>
                  <th className="px-3 py-2.5 text-center text-xs font-semibold text-nms-text uppercase tracking-wider">Gen</th>
                  <th className="px-3 py-2.5 text-center text-xs font-semibold text-nms-text uppercase tracking-wider">CM State</th>
                  <th className="px-3 py-2.5 text-left text-xs font-semibold text-nms-text uppercase tracking-wider">
                    <button onClick={() => handleSort('apn')} className="flex items-center gap-1 hover:text-nms-accent transition-colors">DNN / APN <SortIcon col="apn" /></button>
                  </th>
                  <th className="px-3 py-2.5 text-center text-xs font-semibold text-nms-text uppercase tracking-wider">Security</th>
                  <th className="px-3 py-2.5 text-right text-xs font-semibold text-nms-text uppercase tracking-wider">AMBR ↓ / ↑</th>
                  {isAdmin && <th className="px-3 py-2.5 text-right text-xs font-semibold text-nms-text uppercase tracking-wider">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-nms-border">
                {allSessions.map((ue, idx) => {
                  const isUeBlocked = blockedUeImsis.has(ue.imsi);
                  return (
                  <tr key={idx} className={clsx('hover:bg-nms-surface-2/50 transition-colors', isUeBlocked && 'animate-flash-red')}>
                    <td className="px-3 py-2.5 font-mono">
                      {ue.metricsOnly ? <span className="text-xs text-nms-text-dim italic">metrics only</span> : (
                        <div>
                          <div className="flex items-center gap-1.5">
                            <button onClick={() => onNavigateToSubscriber?.(ue.imsi)} className="text-nms-accent hover:underline transition-colors">{ue.imsi}</button>
                            <UeBounceButton imsi={ue.imsi} gen={ue.gen} cmState={ue.cmState}
                              isBlocked={isUeBlocked} isAdmin={isAdmin}
                              pending={bouncingUe === ue.imsi} onRequest={setPendingBounceUe} />
                            {isUeBlocked && (
                              <span className="flex items-center gap-1 text-[10px] font-bold text-nms-red bg-nms-red/10 border border-nms-red/30 px-1.5 py-0.5 rounded flex-shrink-0" title="Detached and blocked from this NMS — persists until unblocked">
                                <UserX className="w-2.5 h-2.5" />UE BLOCKED
                              </span>
                            )}
                          </div>
                          {ue.nickname && <span className="text-xs text-nms-text-dim">{ue.nickname}</span>}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-nms-text text-xs">
                      {ue.metricsOnly ? <span className="text-nms-text-dim italic">—</span> : (
                        <div className="flex flex-col gap-0.5">
                          {ueSessions(ue).map((s, i) => <span key={i}>{s.ip || <span className="text-nms-text-dim">—</span>}</span>)}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs">
                      {ue.radioIp ? (
                        <div>
                          <span className={ue.gen === '5G' ? 'text-nms-accent' : 'text-purple-400'}>{ue.radioIp}</span>
                          {radioTags[ue.radioIp] && <span className="block text-xs text-nms-text-dim">{radioTags[ue.radioIp]}</span>}
                        </div>
                      ) : <span className="text-nms-text-dim">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      <span className={clsx('inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold',
                        ue.gen === '5G' ? 'bg-nms-accent/10 text-nms-accent' : ue.gen === '2G' ? 'bg-teal-500/10 text-teal-400' : 'bg-purple-500/10 text-purple-400')}>{ue.gen}</span>
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      {ue.cmState ? (
                        <span className={clsx('inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium', ue.cmState === 'connected' ? 'bg-nms-green/10 text-nms-green' : 'bg-nms-text-dim/10 text-nms-text-dim')}>
                          <Circle className="w-1.5 h-1.5 fill-current" />{ue.cmState}
                        </span>
                      ) : <span className="text-nms-text-dim">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-nms-text font-mono text-xs">
                      <div className="flex flex-col gap-0.5">
                        {ueSessions(ue).map((s, i) => <span key={i}>{s.apn || <span className="text-nms-text-dim">—</span>}</span>)}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      {ue.securityEnc || ue.securityInt ? (
                        <span className="inline-flex items-center gap-1 text-xs text-nms-text-dim">
                          <Shield className="w-3 h-3 text-nms-accent" />
                          <span className="font-mono">{ue.securityEnc?.toUpperCase()}</span>
                          {ue.securityInt && <span className="font-mono">/{ue.securityInt?.toUpperCase()}</span>}
                        </span>
                      ) : <span className="text-nms-text-dim">—</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-xs text-nms-text-dim font-mono">
                      {ue.ambrDownlink || ue.ambrUplink ? `${formatAmbr(ue.ambrDownlink)} / ${formatAmbr(ue.ambrUplink)}` : '—'}
                    </td>
                    {isAdmin && (
                      <td className="px-3 py-2.5 text-right">
                        {!ue.metricsOnly && (
                          <div className="flex items-center justify-end gap-1.5">
                            {/* Bounce sits beside Block because they share one
                                mechanism and differ by one CLR-Flags bit, but it
                                is deliberately NOT red: nothing persists and the
                                UE is meant to come straight back. */}
                            <UeBounceButton imsi={ue.imsi} gen={ue.gen} cmState={ue.cmState}
                              isBlocked={isUeBlocked} isAdmin={isAdmin}
                              pending={bouncingUe === ue.imsi} onRequest={setPendingBounceUe} />
                            {isUeBlocked ? (
                              <button
                                onClick={() => handleUnblockUe(ue.imsi)}
                                className="inline-flex items-center gap-1 text-[10px] font-semibold text-nms-text-dim hover:text-nms-text border border-nms-border hover:border-nms-text-dim px-1.5 py-0.5 rounded transition-colors"
                                title="Restore this UE"
                              >
                                <UserCheck className="w-2.5 h-2.5" />Unblock UE
                              </button>
                            ) : (
                              <button
                                onClick={() => setPendingBlockUeImsi(ue.imsi)}
                                className="inline-flex items-center gap-1 text-[10px] font-semibold text-nms-red hover:text-white hover:bg-nms-red-strong border border-nms-red/40 hover:border-nms-red px-1.5 py-0.5 rounded transition-colors"
                                title="Detach this UE now and block it from reconnecting until unblocked"
                              >
                                <UserX className="w-2.5 h-2.5" />Block UE
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                  );
                })}
              </tbody>
            </table></div>
          </div>
        ) : (
          <div className="text-center py-12 text-nms-text-dim">
            <Users className="w-12 h-12 mx-auto mb-3 opacity-50" />
            <p className="text-sm">No active UE sessions</p>
            <p className="text-xs mt-1">Sessions appear here when UEs connect and establish PDN/PDU bearers</p>
            <p className="text-xs mt-2 text-nms-text-dim/60">If UEs are connected, this feature requires Open5GS ≥ v2.7.7.</p>
          </div>
        )}
      </div>

      <ConfirmModal
        open={pendingBlockIp !== null}
        title={`Block ${pendingBlockIp}?`}
        message="This immediately severs its S1-MME and S1-U paths to the core (nftables, this host only) — the radio itself is not touched, and this can be undone with Unblock at any time."
        confirmLabel="Block"
        danger
        onConfirm={() => { const ip = pendingBlockIp!; setPendingBlockIp(null); handleBlock(ip); }}
        onCancel={() => setPendingBlockIp(null)}
      />

      <ConfirmModal
        open={pendingBlockGnbIp !== null}
        title={`Block ${pendingBlockGnbIp}?`}
        message="This immediately severs its N2 and N3 paths to the core (nftables, this host only) — the gNodeB itself is not touched, and this can be undone with Unblock at any time."
        confirmLabel="Block"
        danger
        onConfirm={() => { const ip = pendingBlockGnbIp!; setPendingBlockGnbIp(null); handleBlockGnb(ip); }}
        onCancel={() => setPendingBlockGnbIp(null)}
      />

      <ConfirmModal
        open={pendingBlockUeImsi !== null}
        title={`Block UE ${pendingBlockUeImsi}?`}
        message="This immediately detaches the UE from the network (a real Cancel-Location-Request to MME) and blocks its traffic from this NMS side if it reconnects — this can be undone with Unblock at any time."
        confirmLabel="Block"
        danger
        onConfirm={() => { const imsi = pendingBlockUeImsi!; setPendingBlockUeImsi(null); handleBlockUe(imsi); }}
        onCancel={() => setPendingBlockUeImsi(null)}
      />

      <ConfirmModal
        open={pendingBounceUe !== null}
        title={`Bounce UE ${pendingBounceUe?.imsi}?`}
        message={
          `This forces the UE off the network and tells it to re-attach immediately — the network-side equivalent of toggling airplane mode on the handset. It is NOT a block: nothing persists, and the UE should be back within a few seconds.\n\n`
          + `Its data session drops in the process, so anything in progress on the device is interrupted.`
          + (pendingBounceUe?.gen === '5G'
            ? `\n\nThis is a 5G UE. Bouncing is only supported on 4G — the request will be refused rather than half-applied, and will explain why.`
            : pendingBounceUe?.cmState === 'idle'
              ? `\n\nThis UE is idle, so the MME will page it first and then detach it. That is expected and adds a moment's delay.`
              : '')
        }
        confirmLabel="Bounce"
        danger={false}
        onConfirm={() => { const imsi = pendingBounceUe!.imsi; setPendingBounceUe(null); handleBounceUe(imsi); }}
        onCancel={() => setPendingBounceUe(null)}
      />

      <ConfirmModal
        open={pendingBlockBts !== null}
        title={`Block ${pendingBlockBts?.name}?`}
        message="This administratively locks the BTS at osmo-bsc — a real command to the radio itself, not just a host-side traffic filter. Every camped UE is dropped immediately and it stops broadcasting/accepting new ones until Unblocked."
        confirmLabel="Block"
        danger
        onConfirm={() => { const id = pendingBlockBts!.id; setPendingBlockBts(null); handleBlockBts(id); }}
        onCancel={() => setPendingBlockBts(null)}
      />
    </div>
  );
};
