import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Radio, RefreshCw, Send, ChevronDown, ChevronUp,
  AlertCircle, Clock, ExternalLink, RotateCw, Wifi, WifiOff,
  Satellite, Users, Signal, Copy, Check, Network, Plus, Trash2, Save, AlertTriangle,
} from 'lucide-react';
import { genieacsApi, radioTagsApi, BaicellsRadio, ProvisionInput, NbiTask, NeighborFreqEntry, NeighborCellEntry, MmePoolEntry, MmePoolConfig } from '../../api';
import { sasApi, type SasGrant } from '../../api/sas';
import { useTopologyStore } from '../../stores';
import { ProvisionConfirmModal } from './ProvisionConfirmModal';
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard';
import toast from 'react-hot-toast';
import { clsx } from 'clsx';

const POLL_INTERVAL_MS = 30_000;

// ─── Helpers ─────────────────────────────────────────────────────────────────
export function formatLastInform(ts: string | null): string {
  if (!ts) return 'Never';
  const d    = new Date(ts);
  const diff = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diff < 60)    return `${diff}s ago`;
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
}

// ─── Copy button ──────────────────────────────────────────────────────────────
function CopyBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copyToClipboard = useCopyToClipboard();
  return (
    <button aria-label={copied ? 'Copied to clipboard' : 'Copy to clipboard'}
      onClick={async () => {
        const ok = await copyToClipboard(text);
        if (ok) { setCopied(true); setTimeout(() => setCopied(false), 2000); }
        else toast.error('Copy failed — please copy manually');
      }}
      className="p-1 rounded hover:bg-nms-surface text-nms-text-dim hover:text-nms-accent transition-colors flex-shrink-0"
    >
      {copied ? <Check className="w-3.5 h-3.5 text-green-400" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
}

// ─── SAS grant cross-check ───────────────────────────────────────────────────
// GenieACS's cached sasEnableMode is only as reliable as the radio's own
// self-report — Baicells firmware has been observed to keep operating on a
// previously-granted channel even after enableMode is toggled off (no
// relinquish/reboot forces re-sync). Cross-checking against our own SAS
// server's grant records catches that kind of drift independently of what
// the radio itself claims.
interface GrantCrossCheck {
  status: 'ok' | 'mismatch';
  message: string;
}

// Grants come from SASBench, which denormalises the owning CBSD's serial and
// FCC ID onto each grant — so the radio is matched on the grant itself and
// there is no CBSD lookup to do first. `low`/`high` are Hz and
// `grantExpireTime` is epoch milliseconds (SASBench stores every timestamp
// that way), unlike the ISO string the NMS's own former SAS returned.
export function crossCheckGrant(radio: BaicellsRadio, grants: SasGrant[]): GrantCrossCheck {
  const activeGrants = grants.filter(
    g => g.serial === radio.serial
      && (!radio.sasFccId || g.fccId === radio.sasFccId)
      && (g.state === 'GRANTED' || g.state === 'AUTHORIZED'),
  );
  // No record at all for this radio: the cross-check has nothing to say.
  // Distinct from "registered with no live grant", which IS reportable below.
  if (!grants.some(g => g.serial === radio.serial)) return { status: 'ok', message: '' };

  const isSasMode = radio.sasEnableMode === '2';

  if (isSasMode && activeGrants.length === 0) {
    return {
      status: 'mismatch',
      message: 'Radio reports SAS mode 2, but no active grant is on file for this CBSD in the SAS server.',
    };
  }

  if (!isSasMode && activeGrants.length > 0) {
    const g       = activeGrants[0];
    const lowMhz  = g.low / 1e6;
    const highMhz = g.high / 1e6;
    const expiry  = new Date(g.grantExpireTime).toLocaleString();
    return {
      status: 'mismatch',
      message: `Radio reports SAS enableMode ${radio.sasEnableMode} (not mode 2), but the SAS server has an active grant on ${lowMhz}–${highMhz} MHz (expires ${expiry}). The radio is likely still operating on that grant — the enableMode flag is stale. Push Config with SAS mode 2 to resync it.`,
    };
  }

  if (isSasMode && activeGrants.length > 0) {
    const g          = activeGrants[0];
    const lowMhz     = g.low / 1e6;
    const highMhz    = g.high / 1e6;
    const grantCenter = (lowMhz + highMhz) / 2;
    const liveEarfcn  = parseFloat(radio.earfcn || '0');
    if (liveEarfcn > 0) {
      const liveFreq = 3550 + 0.1 * (liveEarfcn - 55240);
      if (Math.abs(liveFreq - grantCenter) > 0.5) {
        return {
          status: 'mismatch',
          message: `Live EARFCN ${radio.earfcn} (${liveFreq.toFixed(1)} MHz) doesn't match the active grant's channel (${lowMhz}–${highMhz} MHz, center ${grantCenter.toFixed(1)} MHz).`,
        };
      }
    }
  }

  return { status: 'ok', message: '' };
}

function RfDot({ status }: { status: BaicellsRadio['rfStatus'] }) {
  return (
    <span
      title={status === 'on' ? 'RF On' : status === 'off' ? 'RF Off (radio up)' : 'Offline'}
      className={clsx(
        'inline-block w-2.5 h-2.5 rounded-full flex-shrink-0',
        status === 'on'      && 'bg-green-400 shadow-[0_0_6px_rgba(74,222,128,0.8)]',
        status === 'off'     && 'bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.6)]',
        status === 'offline' && 'bg-red-500',
      )}
    />
  );
}

// ─── Editable form state ──────────────────────────────────────────────────────
interface RadioForm {
  mcc: string; mnc: string; tac: string; mmeIp: string;
  bandwidthMhz: string; earfcn: string; cellId: string; pci: string; band: string;
  txPower: string;
  // SAS fields
  sasEnableMode: string;        // '0'=off '1'=OMC DP '2'=direct SAS
  sasServerUrl: string;
  sasUserId: string;
  sasFccId: string;
  sasCallSign: string;
  sasGroupType: string;
  sasGroupId: string;
  sasLegacyMode: boolean;
  sasRegistrationType: string;
  sasReqLowFrequency: string;   // MHz 3550-3700
  sasReqHighFrequency: string;  // MHz 3550-3700
  sasPreferredFrequency: string; // MHz
  sasPreferredBandwidth: string; // n25/n50/n75/n100
  sasPreferredPower: string;     // 17-43 dBm
  sasFrequencySelectionLogic: string;
  sasMaxEIRP: string;            // 0-37 dBm/MHz
  sasEirpCapability: string;     // dBm/10MHz
}

function radioToForm(r: BaicellsRadio): RadioForm {
  return {
    mcc: r.mcc, mnc: r.mnc, tac: r.tac, mmeIp: r.mmeIp,
    bandwidthMhz: r.bandwidthMhz, earfcn: r.earfcn, cellId: r.cellId, pci: r.pci, band: r.band,
    txPower: r.txPower,
    sasEnableMode:              r.sasEnableMode || '2',
    sasServerUrl:               r.sasServerUrl  || `http://${window.location.hostname}:8888/sas/v1.2/`,
    sasUserId:                  r.sasUserId     || '256000',
    sasFccId:                   r.sasFccId      || '2AG32PBS3101S',
    sasCallSign:                r.sasCallSign   || '',
    sasGroupType:               r.sasGroupType  || 'INTERFERENCE_COORDINATION',
    sasGroupId:                 r.sasGroupId    || 'baicells',
    sasLegacyMode:              r.sasLegacyMode === 'true' || r.sasLegacyMode === '1',
    sasRegistrationType:        r.sasRegistrationType        || 'Single-step',
    // Normalize reqLow/HighFrequency — radio may have old bad Hz values (3550000000)
    // Data model says MHz range 3550-3700, so if value > 10000 it's been set incorrectly in Hz
    sasReqLowFrequency:  (() => { const v = parseFloat(r.sasReqLowFrequency || '3560'); return String(v > 10000 ? Math.round(v / 1e6) : v); })(),
    sasReqHighFrequency: (() => { const v = parseFloat(r.sasReqHighFrequency || '3580'); return String(v > 10000 ? Math.round(v / 1e6) : v); })(),
    // PreferredFrequency format is 'pvalue:svalue' e.g. '3590:3590' (primary:secondary cell)
    sasPreferredFrequency: r.sasPreferredFrequency || '3570:3570',
    sasPreferredBandwidth:      r.sasPreferredBandwidth      || 'n100',
    sasPreferredPower:          r.sasPreferredPower          || '20',
    sasFrequencySelectionLogic: r.sasFrequencySelectionLogic || 'Frequency,Bandwidth,Power',
    sasMaxEIRP:                 r.sasMaxEIRP                 || '20',
    sasEirpCapability:          r.sasEirpCapability          || '23',
  };
}

function formToInput(f: RadioForm): ProvisionInput {
  return {
    mcc: f.mcc.trim(), mnc: f.mnc.trim(), mmeIp: f.mmeIp.trim(),
    tac: parseInt(f.tac), bandwidthMhz: parseInt(f.bandwidthMhz),
    earfcn: parseInt(f.earfcn), cellId: parseInt(f.cellId),
    pci: parseInt(f.pci), band: parseInt(f.band),
    txPower: parseInt(f.txPower),
    sasEnableMode:              f.sasEnableMode,
    sasServerUrl:               f.sasServerUrl.trim(),
    sasUserId:                  f.sasUserId.trim(),
    sasFccId:                   f.sasFccId.trim(),
    sasCallSign:                f.sasCallSign.trim(),
    sasGroupType:               f.sasGroupType.trim(),
    sasGroupId:                 f.sasGroupId.trim(),
    sasLegacyMode:              f.sasLegacyMode,
    sasRegistrationType:        f.sasRegistrationType,
    sasReqLowFrequency:         f.sasReqLowFrequency.trim(),
    sasReqHighFrequency:        f.sasReqHighFrequency.trim(),
    sasPreferredFrequency:      f.sasPreferredFrequency.trim(),
    sasPreferredBandwidth:      f.sasPreferredBandwidth,
    sasPreferredPower:          f.sasPreferredPower.trim(),
    sasFrequencySelectionLogic: f.sasFrequencySelectionLogic,
    sasMaxEIRP:                 f.sasMaxEIRP.trim(),
    sasEirpCapability:          f.sasEirpCapability.trim(),
  };
}

// ─── Band 48 EARFCN table (3GPP TS 36.101) ──────────────────────────────────
// F_MHz = 3550 + 0.1 × (EARFCN - 55240)
// Baicells valid range: EARFCN 55340 (3560 MHz) to 56640 (3690 MHz)
// PreferredFrequency field takes the center frequency in MHz
const BAND48_EARFCN_OPTIONS: { earfcn: number; freqMhz: number }[] = (() => {
  const opts = [];
  for (let earfcn = 55340; earfcn <= 56640; earfcn += 50) {
    const freqMhz = parseFloat((3550 + 0.1 * (earfcn - 55240)).toFixed(1));
    opts.push({ earfcn, freqMhz });
  }
  return opts;
})();

const BAND42_EARFCN_OPTIONS: { earfcn: number; freqMhz: number }[] = (() => {
  const opts = [];
  // Band 42: F = 3400 + 0.1*(EARFCN - 41590), range 41590-43589
  for (let earfcn = 41590; earfcn <= 43589; earfcn += 50) {
    const freqMhz = parseFloat((3400 + 0.1 * (earfcn - 41590)).toFixed(1));
    opts.push({ earfcn, freqMhz });
  }
  return opts;
})();

const BAND43_EARFCN_OPTIONS: { earfcn: number; freqMhz: number }[] = (() => {
  const opts = [];
  // Band 43: F = 3600 + 0.1*(EARFCN - 43590), range 43590-45589
  for (let earfcn = 43590; earfcn <= 45589; earfcn += 50) {
    const freqMhz = parseFloat((3600 + 0.1 * (earfcn - 43590)).toFixed(1));
    opts.push({ earfcn, freqMhz });
  }
  return opts;
})();

// ─── Band preset defaults ─────────────────────────────────────────────────────
// CRITICAL RULES (learned from BaiBLQ_3.0.12):
// 1. SAS grant band must NOT overlap other bands or radio picks the wrong band
// 2. Band 48 safe zone: 3550-3600 MHz (below Band 43 start at 3600 MHz)
// 3. reqLow/reqHigh must match SAS grant band exactly
// 4. LegacyMode: true = Band 42/43, false = Band 48
// 5. FreqBandIndicator must match the band you intend to operate on
const BAND_PRESETS: Record<string, {
  label: string;
  band: string;
  legacyMode: boolean;
  reqLow: string;    // MHz
  reqHigh: string;   // MHz
  prefFreq: string;  // pvalue:svalue MHz
  earfcn: string;    // center EARFCN
  earfcnOptions: { earfcn: number; freqMhz: number }[];
}> = {
  '42': {
    label: 'Band 42 (3400–3600 MHz)',
    band: '42',
    legacyMode: true,
    reqLow:  '3400',   // Full Band 42 low — pure Band 42, no overlap with B43/B48
    reqHigh: '3420',   // 20 MHz channel
    prefFreq: '3410:3410',
    earfcn:  '41790',  // F = 3400 + 0.1*(41790-41590) = 3420 MHz center
    earfcnOptions: BAND42_EARFCN_OPTIONS,
  },
  '43': {
    label: 'Band 43 (3600–3800 MHz)',
    band: '43',
    legacyMode: true,
    reqLow:  '3600',   // Pure Band 43, no overlap with B48 (B48 tops at 3700 MHz)
    reqHigh: '3620',   // 20 MHz channel
    prefFreq: '3610:3610',
    earfcn:  '43790',  // F = 3600 + 0.1*(43790-43590) = 3620 MHz center
    earfcnOptions: BAND43_EARFCN_OPTIONS,
  },
  '48': {
    label: 'Band 48 / CBRS (3550–3700 MHz)',
    band: '48',
    legacyMode: false,
    reqLow:  '3560',   // SAFE ZONE: below Band 43 start (3600 MHz)
    reqHigh: '3580',   // 20 MHz channel — stays below 3600 so radio uses B48 not B43
    prefFreq: '3570:3570',
    earfcn:  '55440',  // F = 3550 + 0.1*(55440-55240) = 3570 MHz center
    earfcnOptions: BAND48_EARFCN_OPTIONS,
  },
};

// ─── S1 status chips from Open5GS interface-status API ───────────────────────
function S1Chips({ ip }: { ip: string }) {
  const ifStatus = useTopologyStore(s => s.interfaceStatus);
  if (!ifStatus || !ip) return null;
  const s1cRadio = ifStatus.s1mme.connectedEnodebs.find(r => r.ip === ip);
  const s1uRadio = ifStatus.s1u.connectedEnodebs.find(r => r.ip === ip);
  const s1cUp = s1cRadio?.setupSuccess ?? false;
  const s1uUp = s1uRadio?.setupSuccess ?? false;
  return (
    <>
      <span title={s1cUp ? 'S1-C (MME) connected' : 'S1-C not connected'} className={clsx('text-xs font-mono', s1cUp ? 'text-green-400' : 'text-red-400')}>
        S1-C{s1cUp ? '✓' : '✗'}
      </span>
      <span title={s1uUp ? 'S1-U (SGW-U) active' : 'S1-U not active'} className={clsx('text-xs font-mono', s1uUp ? 'text-green-400' : 'text-red-400')}>
        S1-U{s1uUp ? '✓' : '✗'}
      </span>
    </>
  );
}

// ─── LTE Freq/Cell neighbor tables — READ-ONLY. Every write attempt against
// this device's Carrier/LTECell object model hit GenieACS-internal session
// limits (`too_many_commits`, then `too_many_rpcs` once that was fixed)
// regardless of field count — the same object tree where `deleteObject` and
// `getParameterNames` also failed outright. Deliberately no edit/save UI
// here; see PROJECT_STATE.md (2026-08-17/19) before reintroducing one.
const NeighborFreqTable: React.FC<{ rows: NeighborFreqEntry[] }> = ({ rows }) => (
  <div>
    <p className="text-xs font-semibold text-nms-text flex items-center gap-2 mb-2">
      <Network className="w-3.5 h-3.5 text-nms-accent" />
      Cell Neighbor Freq Table
      <span className="text-nms-text-dim font-normal">({rows.length}/8)</span>
    </p>
    {rows.length === 0 ? (
      <p className="text-xs text-nms-text-dim italic">No neighbor frequencies configured.</p>
    ) : (
      <div className="overflow-x-auto border border-nms-border rounded-lg">
        <table className="text-xs">
          <thead className="bg-nms-surface text-nms-text-dim">
            <tr>
              {['#', 'EARFCN', 'Q-RxLevMin', 'Q-OffsetRange', 'Resel. Timer', 'Resel. Prior', 'Thresh High', 'Thresh Low', 'P-Max'].map(h => (
                <th key={h} className="text-left px-2 py-1.5 font-medium whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.index} className="border-t border-nms-border font-mono">
                <td className="px-2 py-1 text-nms-text-dim">{r.index}</td>
                <td className="px-2 py-1">{r.earfcn}</td>
                <td className="px-2 py-1">{r.qRxLevMin}</td>
                <td className="px-2 py-1">{r.qOffsetRange}</td>
                <td className="px-2 py-1">{r.reselectionTimer}</td>
                <td className="px-2 py-1">{r.reselectionPrior}</td>
                <td className="px-2 py-1">{r.reselectionThreshHigh}</td>
                <td className="px-2 py-1">{r.reselectionThreshLow}</td>
                <td className="px-2 py-1">{r.pMax}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </div>
);

const NeighborCellTable: React.FC<{ rows: NeighborCellEntry[] }> = ({ rows }) => (
  <div>
    <p className="text-xs font-semibold text-nms-text flex items-center gap-2 mb-2">
      <Network className="w-3.5 h-3.5 text-nms-accent" />
      Cell Neighbor Cell Table
      <span className="text-nms-text-dim font-normal">({rows.length}/8)</span>
    </p>
    {rows.length === 0 ? (
      <p className="text-xs text-nms-text-dim italic">No neighbor cells configured.</p>
    ) : (
      <div className="overflow-x-auto border border-nms-border rounded-lg">
        <table className="text-xs">
          <thead className="bg-nms-surface text-nms-text-dim">
            <tr>
              {['#', 'PLMN', 'Cell ID', 'EARFCN', 'PCI', 'QOffset', 'CIO', 'TAC', 'eNB Type', 'X2 Flag'].map(h => (
                <th key={h} className="text-left px-2 py-1.5 font-medium whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.index} className="border-t border-nms-border font-mono">
                <td className="px-2 py-1 text-nms-text-dim">{r.index}</td>
                <td className="px-2 py-1">{r.plmn}</td>
                <td className="px-2 py-1">{r.cellId}</td>
                <td className="px-2 py-1">{r.earfcn}</td>
                <td className="px-2 py-1">{r.pci}</td>
                <td className="px-2 py-1">{r.qOffset}</td>
                <td className="px-2 py-1">{r.cio}</td>
                <td className="px-2 py-1">{r.tac}</td>
                <td className="px-2 py-1">{r.enbType === '1' ? 'Home' : r.enbType === '0' ? 'Macro' : r.enbType}</td>
                <td className="px-2 py-1">{r.x2Flag === '0' ? 'SON' : r.x2Flag === '1' ? 'Manual' : r.x2Flag}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </div>
);

// ─── MME Pool table — editable. Unlike the neighbor tables, live writes to
// this object are confirmed working (2026-08-19, zero faults on real
// hardware), so this one supports Add/Remove/Save. The one hard rule (user's
// explicit requirement, 2026-08-19): the SAME PLMN + MME IP pair can never
// appear in two rows — the same PLMN with a DIFFERENT MME IP is a legitimate
// multi-MME pool and stays allowed. Enforced here for fast feedback and
// again server-side as the real gate (never trust client-side validation
// alone for a write that reaches real hardware).
export function nextFreeMmePoolIndex(rows: MmePoolEntry[]): number | null {
  for (let i = 1; i <= 16; i++) if (!rows.some(r => r.index === i)) return i;
  return null;
}

export function validateMmePoolTable(rows: MmePoolEntry[]): string[] {
  const errors: string[] = [];
  const seen = new Map<string, number>();
  for (const r of rows) {
    const label = `Row #${r.index}`;
    if (!/^\d{5,6}$/.test(r.plmn)) errors.push(`${label}: PLMN must be 5-6 digits`);
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(r.mmeIp) || !r.mmeIp.split('.').every(o => Number(o) <= 255)) {
      errors.push(`${label}: MME IP must be a valid IPv4 address`);
    }
    const combo = `${r.plmn}|${r.mmeIp}`;
    const first = seen.get(combo);
    if (first !== undefined) {
      errors.push(`${label}: PLMN ${r.plmn} + MME IP ${r.mmeIp} already used in row #${first} — the same PLMN+MME-IP combination cannot be added twice`);
    } else {
      seen.set(combo, r.index);
    }
  }
  return errors;
}

const MmePoolTable: React.FC<{ rows: MmePoolEntry[]; onChange: (rows: MmePoolEntry[]) => void }> = ({ rows, onChange }) => {
  const update = (index: number, field: 'plmn' | 'mmeIp', value: string) =>
    onChange(rows.map(r => (r.index === index ? { ...r, [field]: value } : r)));
  const remove = (index: number) => onChange(rows.filter(r => r.index !== index));
  const add = () => {
    const idx = nextFreeMmePoolIndex(rows);
    if (idx == null) return;
    onChange([...rows, { index: idx, plmn: '', mmeIp: '', mmeStatus: '' }].sort((a, b) => a.index - b.index));
  };
  const duplicateCombos = new Set(
    validateMmePoolTable(rows)
      .filter(e => e.includes('already used'))
      .map(e => e.match(/Row #(\d+)/)?.[1])
      .filter(Boolean),
  );

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-semibold text-nms-text flex items-center gap-2">
          <Network className="w-3.5 h-3.5 text-nms-accent" />
          MME Pool Table
          <span className="text-nms-text-dim font-normal">({rows.length}/16)</span>
        </p>
        <button type="button" onClick={add} disabled={rows.length >= 16}
          className="text-xs px-2 py-1 rounded border border-nms-accent/40 text-nms-accent hover:bg-nms-accent/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1">
          <Plus className="w-3 h-3" /> Add Row
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-nms-text-dim italic">No MME pool entries configured.</p>
      ) : (
        <div className="overflow-x-auto border border-nms-border rounded-lg">
          <table className="text-xs">
            <thead className="bg-nms-surface text-nms-text-dim">
              <tr>
                {['#', 'PLMN', 'MME IP', 'Status', ''].map(h => (
                  <th key={h} className="text-left px-2 py-1.5 font-medium whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const isDup = duplicateCombos.has(String(r.index));
                return (
                  <tr key={r.index} className="border-t border-nms-border">
                    <td className="px-2 py-1 text-nms-text-dim font-mono">{r.index}</td>
                    <td className="px-1 py-1">
                      <input aria-label="PLMN"
                        className={clsx('nms-input font-mono text-xs px-1.5 py-1 w-24', isDup && 'border-red-500/60 text-red-400')}
                        value={r.plmn}
                        placeholder="00101"
                        onChange={e => update(r.index, 'plmn', e.target.value)}
                      />
                    </td>
                    <td className="px-1 py-1">
                      <input aria-label="MME IP"
                        className={clsx('nms-input font-mono text-xs px-1.5 py-1 w-32', isDup && 'border-red-500/60 text-red-400')}
                        value={r.mmeIp}
                        placeholder="10.0.1.175"
                        onChange={e => update(r.index, 'mmeIp', e.target.value)}
                      />
                    </td>
                    <td className="px-2 py-1 text-nms-text-dim">{r.mmeStatus === '1' ? 'Connected' : r.mmeStatus === '0' ? 'Not connected' : '—'}</td>
                    <td className="px-1 py-1">
                      <button type="button" onClick={() => remove(r.index)} className="p-1 rounded hover:bg-red-500/10 text-nms-text-dim hover:text-red-400 transition-colors" title="Clear this entry on save">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {duplicateCombos.size > 0 && (
            <p className="text-xs text-red-400 px-2 py-1.5 border-t border-nms-border bg-nms-surface">
              ⚠ The same PLMN+MME-IP combination cannot appear in more than one row — fix or remove the duplicate before saving.
            </p>
          )}
        </div>
      )}
    </div>
  );
};

// ─── Single radio row ─────────────────────────────────────────────────────────
const RadioRow: React.FC<{ radio: BaicellsRadio; onRefresh: () => void; nickname?: string; grants: SasGrant[] }> = ({ radio, onRefresh, nickname, grants }) => {
  const [expanded, setExpanded]   = useState(false);
  const [form, setForm]           = useState<RadioForm>(radioToForm(radio));
  const [refreshing, setRefreshing] = useState(false);
  const [rebooting, setRebooting]   = useState(false);
  const [rfBusy, setRfBusy]         = useState(false);
  const [previewTasks, setPreviewTasks] = useState<NbiTask[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [mmePoolTable, setMmePoolTable] = useState<MmePoolEntry[]>(radio.mmePoolTable);
  const [savingMmePool, setSavingMmePool] = useState(false);
  const [mmePoolConfig, setMmePoolConfig] = useState<MmePoolConfig>(radio.mmePoolConfig);
  const [savingMmePoolConfig, setSavingMmePoolConfig] = useState(false);

  // Only resync from the radio's ACS-reported state while the card is collapsed.
  // While expanded, the user may be mid-edit — a background poll landing every
  // 30s must not stomp on unsaved changes. Collapsing (or the initial expand,
  // which reads whatever was last synced while collapsed) still picks up
  // fresh data, and an explicit Refresh always re-syncs regardless (see
  // handleRefresh below), so the data is never more than one poll cycle stale.
  // Same rule applies to the MME pool table/config below.
  useEffect(() => {
    if (!expanded) {
      setForm(radioToForm(radio));
      setMmePoolTable(radio.mmePoolTable);
      setMmePoolConfig(radio.mmePoolConfig);
    }
  }, [radio, expanded]);

  const handleSaveMmePool = async () => {
    const validationErrors = validateMmePoolTable(mmePoolTable);
    if (validationErrors.length > 0) {
      toast.error(`${validationErrors.length} field(s) invalid:\n${validationErrors.slice(0, 4).join('\n')}${validationErrors.length > 4 ? `\n…and ${validationErrors.length - 4} more` : ''}`, { duration: 6000 });
      return;
    }
    setSavingMmePool(true);
    try {
      const result = await genieacsApi.saveMmePool(radio.id, mmePoolTable, radio.mmePoolTable);
      const failedCount = result.results.filter(r => !r.ok).length;
      const writtenCount = result.results.filter(r => !r.skipped).length;
      if (result.success) {
        toast.success(`MME pool table saved — ${writtenCount} slot(s) written, ${result.results.length - writtenCount} unchanged.`);
      } else {
        toast.error(`MME pool partially saved — ${failedCount} row write(s) failed. Check and retry.`);
      }
      setTimeout(onRefresh, 10000);
    } catch (err: any) {
      toast.error(`Save failed: ${err?.response?.data?.error ?? err?.message ?? 'Unknown error'}`);
    } finally {
      setSavingMmePool(false);
    }
  };

  const handleSaveMmePoolConfig = async () => {
    if (mmePoolConfig.ipsecTunnelMap && !/^\w+:LTE_POOL_MME_LIST\d+(,\w+:LTE_POOL_MME_LIST\d+)*$/.test(mmePoolConfig.ipsecTunnelMap)) {
      toast.error('IPsec tunnel map must look like "tunnel1:LTE_POOL_MME_LIST1" (comma-separated if binding more than one pool)');
      return;
    }
    setSavingMmePoolConfig(true);
    try {
      const result = await genieacsApi.saveMmePoolConfig(radio.id, mmePoolConfig);
      if (result.success) toast.success('MME Pool Config saved.');
      else toast.error(`Save failed: ${result.error ?? 'unknown error'}`);
      setTimeout(onRefresh, 10000);
    } catch (err: any) {
      toast.error(`Save failed: ${err?.response?.data?.error ?? err?.message ?? 'Unknown error'}`);
    } finally {
      setSavingMmePoolConfig(false);
    }
  };

  const set = (key: keyof RadioForm) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setForm(f => ({ ...f, [key]: e.target.value }));

  // ── Preferred Frequency backfills Req Low/High so users don't have to
  // hand-compute the spectrumInquiry range that matches their channel pick ──
  const handlePreferredFrequencyChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;
    setForm(f => {
      if (!value) return { ...f, sasPreferredFrequency: value };
      const center = parseFloat(value.split(':')[0]);
      const bw     = parseFloat(f.bandwidthMhz) || 20;
      if (isNaN(center)) return { ...f, sasPreferredFrequency: value };
      const low  = Math.max(3550, +(center - bw / 2).toFixed(1));
      const high = Math.min(3700, +(center + bw / 2).toFixed(1));
      return {
        ...f,
        sasPreferredFrequency: value,
        sasReqLowFrequency:  String(low),
        sasReqHighFrequency: String(high),
      };
    });
  };

  // ── Band preset auto-fill ────────────────────────────────────────────────
  const applyBandPreset = (bandNum: string) => {
    const preset = BAND_PRESETS[bandNum];
    if (!preset) return;
    setForm(f => ({
      ...f,
      band:                 preset.band,
      sasLegacyMode:        preset.legacyMode,
      sasReqLowFrequency:   preset.reqLow,
      sasReqHighFrequency:  preset.reqHigh,
      sasPreferredFrequency: preset.prefFreq,
      // Only update EARFCN if SAS mode 2 is not active
      ...(f.sasEnableMode !== '2' ? { earfcn: preset.earfcn } : {}),
    }));
    toast.success(`Band ${bandNum} preset applied — review and push config`);
  };

  // Derive current EARFCN options based on selected band
  const currentBandPreset = BAND_PRESETS[form.band];
  const earfcnOptions = currentBandPreset?.earfcnOptions ?? BAND48_EARFCN_OPTIONS;

  // Warn if EARFCN doesn’t match the selected band
  const earfcnMismatch = (() => {
    const e = parseInt(form.earfcn);
    if (!e || !form.band) return false;
    if (form.band === '42') return e < 41590 || e > 43589;
    if (form.band === '43') return e < 43590 || e > 45589;
    if (form.band === '48') return e < 55240 || e > 56739;
    return false;
  })();

  // Cross-check GenieACS's reported SAS state against our own SAS server's
  // actual grant records — catches a stale enableMode flag (see B0669 case:
  // radio kept operating on a valid grant after enableMode reverted to 0).
  const grantCheck = crossCheckGrant(radio, grants);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await genieacsApi.forceRefresh(radio.id);
      toast.success(`${radio.serial}: connection request sent, refreshing in 10s…`);
      setTimeout(onRefresh, 10000);
    } catch (err: any) {
      toast.error(`Refresh failed: ${err?.response?.data?.error ?? err?.message ?? 'Unknown error'}`);
    } finally { setRefreshing(false); }
  };

  const handleReboot = async () => {
    if (!confirm(`Reboot ${radio.serial}?\n\nThe radio will be unreachable for ~2 minutes.`)) return;
    setRebooting(true);
    try {
      await genieacsApi.reboot(radio.id);
      toast.success(`${radio.serial}: reboot queued.`);
    } catch (err: any) {
      toast.error(`Reboot failed: ${err?.response?.data?.error ?? err?.message}`);
    } finally { setRebooting(false); }
  };

  const handleRf = async (enable: boolean) => {
    if (!enable && !confirm(`Disable RF on ${radio.serial}?`)) return;
    setRfBusy(true);
    try {
      await genieacsApi.setRf(radio.id, enable);
      toast.success(`${radio.serial}: RF ${enable ? 'enabled' : 'disabled'}.`);
      // Verify, don't trust success: X_COM_RadioEnable writes have been
      // confirmed unreliable on some Baicells firmware (see
      // genieacs-controller.ts's buildProvisionTasks() comment) — a plain
      // re-read of the (possibly stale) cache isn't enough to know the
      // toggle actually took effect. Force a real connection-request +
      // getParameterValues (same as the Refresh button) so the displayed
      // status reflects what the radio actually reports, not just what we
      // asked it to do.
      await genieacsApi.forceRefresh(radio.id).catch(() => {});
      setTimeout(onRefresh, 10000);
    } catch (err: any) {
      toast.error(`RF set failed: ${err?.response?.data?.error ?? err?.message}`);
    } finally { setRfBusy(false); }
  };

  const handlePushConfig = async () => {
    const input = formToInput(form);
    if (Object.values(input).some(v => v === '' || (typeof v === 'number' && isNaN(v)))) {
      toast.error('All fields are required');
      return;
    }
    setPreviewLoading(true);
    try {
      const preview = await genieacsApi.preview(radio.id, input);
      setPreviewTasks(preview.tasks);
    } catch (err: any) {
      toast.error(`Preview failed: ${err?.response?.data?.error ?? err?.message}`);
    } finally { setPreviewLoading(false); }
  };

  return (
    <>
      {previewTasks && (
        <ProvisionConfirmModal
          deviceId={radio.id}
          serial={radio.serial}
          tasks={previewTasks}
          onClose={() => setPreviewTasks(null)}
          onSuccess={() => { setPreviewTasks(null); setExpanded(false); onRefresh(); }}
        />
      )}

      <div className="border border-nms-border rounded-lg overflow-hidden">
        {/* ── Summary row ── */}
        <button
          className="w-full flex items-center gap-3 px-4 py-3 bg-nms-surface hover:bg-nms-surface-2 transition-colors text-left"
          onClick={() => setExpanded(e => !e)}
        >
          <RfDot status={radio.rfStatus} />
          <Radio className="w-4 h-4 text-nms-accent flex-shrink-0" />
          <span className="font-mono text-sm text-nms-text truncate">{radio.serial}</span>
          {radio.plmnMismatch && (
            <span
              className="text-xs px-2 py-0.5 rounded-full bg-red-500/15 text-red-400 border border-red-500/30 flex items-center gap-1 flex-shrink-0"
              title={`This radio broadcasts PLMN ${radio.mcc}-${radio.mnc}, which does not match the core network's configured PLMN. Phones will not attach here unless this is corrected.`}
            >
              <AlertCircle className="w-3 h-3" />
              PLMN {radio.mcc}-{radio.mnc} ≠ core
            </span>
          )}
          {radio.duplicatePlmnEntries.length > 0 && (
            <span
              className="text-xs px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30 flex items-center gap-1 flex-shrink-0"
              title={radio.duplicatePlmnEntries.join('\n')}
            >
              <AlertCircle className="w-3 h-3" />
              Duplicate PLMN entry
            </span>
          )}
          <span className="flex-1" />
          {nickname && <span className="text-xs text-nms-text-dim font-mono">{nickname}</span>}
          {radio.ip && (
            <span className="flex items-center gap-0.5" onClick={e => e.stopPropagation()}>
              <span className="text-xs text-nms-text-dim font-mono"
                title={radio.ipStaleAlternative
                  ? `Live address, from the device's own ConnectionRequestURL. GenieACS's cached ${radio.ipStaleAlternative.source === 'device-ip' ? 'Device.IP.Interface' : 'ConnectionRequestURL'} still reads ${radio.ipStaleAlternative.ip}, last read ${Math.round(radio.ipStaleAlternative.ageSeconds / 60)} min earlier — it only updates when that parameter is refreshed.`
                  : undefined}>
                {radio.ip}
              </span>
              {radio.ipStaleAlternative && (
                <span aria-label={`GenieACS also holds an older address, ${radio.ipStaleAlternative.ip}`}
                  title={`GenieACS also holds an older address: ${radio.ipStaleAlternative.ip}`}>
                  <AlertTriangle className="w-3 h-3 text-nms-amber" aria-hidden="true" />
                </span>
              )}
              <CopyBtn text={radio.ip} />
            </span>
          )}
          <span className={clsx(
            'text-xs font-mono flex items-center gap-1',
            (radio.mmeUeCount ?? parseInt(radio.ueCount || '0')) > 0 ? 'text-green-400' : 'text-nms-text-dim',
          )} title={`Radio-reported RRC-connected UEs: ${radio.ueCount || '0'} · Core (MME)-reported UEs, incl. idle: ${radio.mmeUeCount ?? 'not associated with MME'}`}>
            <Users className="w-3 h-3" />{radio.ueCount || '0'}/{radio.mmeUeCount ?? '—'}
          </span>
          <S1Chips ip={radio.ip} />
          <span className={clsx(
            'text-xs px-2 py-0.5 rounded-full flex items-center gap-1',
            radio.lastInform ? 'bg-green-500/15 text-green-400' : 'bg-nms-surface-2 text-nms-text-dim',
          )}>
            <Clock className="w-3 h-3" />
            {formatLastInform(radio.lastInform)}
          </span>
          <span className="text-xs font-mono"
            title={grantCheck.status === 'mismatch'
              ? `⚠ SAS cross-check mismatch: ${grantCheck.message}`
              : radio.sasEnableMode === '2'
                ? `SAS-granted EARFCN calculated from req ${radio.sasReqLowFrequency}–${radio.sasReqHighFrequency} MHz`
                : 'EARFCN from TR-069'}>
            {(() => {
              const mismatchClass = grantCheck.status === 'mismatch' ? 'text-amber-400' : undefined;
              if (radio.sasEnableMode === '2') {
                // Calculate EARFCN from center of SAS req frequency range
                const low  = parseFloat(radio.sasReqLowFrequency  || '0');
                const high = parseFloat(radio.sasReqHighFrequency || '0');
                if (low > 0 && high > 0) {
                  // Values from radio are in MHz (3550-3700 range)
                  const centerMhz = (low + high) / 2;
                  const earfcn = Math.round(55240 + (centerMhz - 3550) * 10);
                  return (
                    <span className={mismatchClass ?? 'text-nms-accent'}>
                      EARFCN {earfcn}
                      <span className="text-nms-text-dim ml-1">{mismatchClass ? '(SAS ⚠)' : '(SAS)'}</span>
                    </span>
                  );
                }
              }
              return (
                <span className={mismatchClass ?? 'text-nms-text-dim'}>
                  EARFCN {radio.earfcn || '—'}
                  {mismatchClass && <span className="ml-1">⚠</span>}
                </span>
              );
            })()}
          </span>
          <span className="text-xs text-nms-text-dim font-mono">PCI {radio.pci || '—'}</span>
          {/* Per-row action buttons — stop propagation so they don't expand the row */}
          <button
            onClick={e => { e.stopPropagation(); handleRefresh(); }}
            disabled={refreshing}
            className="p-1 rounded hover:bg-nms-surface text-nms-text-dim hover:text-nms-accent transition-colors"
            title="Force inform — refresh values from device"
          >
            <RefreshCw className={clsx('w-3.5 h-3.5', refreshing && 'animate-spin')} />
          </button>
          {expanded
            ? <ChevronUp className="w-4 h-4 text-nms-text-dim flex-shrink-0" />
            : <ChevronDown className="w-4 h-4 text-nms-text-dim flex-shrink-0" />
          }
        </button>

        {/* ── Edit form ── */}
        {expanded && (
          <div className="px-4 pb-4 pt-3 bg-nms-surface-2 border-t border-nms-border space-y-4">

            {/* Live Status — only shown when the radio has full parameter tree */}
            {(radio.mmeStatus || radio.uptime || radio.gpsStatus || radio.latitude) && (
              <div className="bg-nms-surface rounded-lg border border-nms-border p-3">
                <p className="text-xs font-semibold text-nms-text mb-2 flex items-center gap-2">
                  <Signal className="w-3.5 h-3.5 text-nms-accent" />
                  Live Status
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-6 gap-y-1.5 text-xs font-mono">
                  {radio.mmeStatus !== '' && (
                    <div className="flex items-center gap-1.5">
                      <span className={clsx('w-2 h-2 rounded-full flex-shrink-0', radio.mmeStatus === '1' ? 'bg-green-400' : 'bg-red-400')} />
                      <span className="text-nms-text-dim">S1 (MME)</span>
                      <span className={radio.mmeStatus === '1' ? 'text-green-400' : 'text-red-400'}>
                        {radio.mmeStatus === '1' ? 'Connected' : 'Down'}
                      </span>
                    </div>
                  )}
                  {radio.ueCount !== '' && (
                    <div className="flex items-center gap-1.5" title="From the radio's own TR-069 status — RRC-connected UEs only, does not include UEs that are RRC-idle">
                      <Users className="w-3 h-3 text-nms-text-dim flex-shrink-0" />
                      <span className="text-nms-text-dim">UEs (Radio)</span>
                      <span className={parseInt(radio.ueCount) > 0 ? 'text-green-400' : 'text-nms-text'}>
                        {radio.ueCount}
                      </span>
                    </div>
                  )}
                  {radio.mmeUeCount !== null && (
                    <div className="flex items-center gap-1.5" title="From MME's own /enb-info — includes UEs MME still holds an S1/EPS context for while RRC-idle">
                      <Users className="w-3 h-3 text-nms-text-dim flex-shrink-0" />
                      <span className="text-nms-text-dim">UEs (Core)</span>
                      <span className={radio.mmeUeCount > 0 ? 'text-green-400' : 'text-nms-text'}>
                        {radio.mmeUeCount}
                      </span>
                    </div>
                  )}
                  {radio.gpsStatus !== '' && (
                    <div className="flex items-center gap-1.5">
                      <Satellite className="w-3 h-3 text-nms-text-dim flex-shrink-0" />
                      <span className="text-nms-text-dim">GPS</span>
                      <span className={radio.gpsStatus === '1' ? 'text-green-400' : 'text-amber-400'}>
                        {radio.gpsStatus === '1' ? `Locked` : 'Searching'}
                        {radio.gpsSatCount ? ` (${radio.gpsSatCount} sv)` : ''}
                      </span>
                    </div>
                  )}
                  {radio.uptime !== '' && (
                    <div className="flex items-center gap-1.5">
                      <Clock className="w-3 h-3 text-nms-text-dim flex-shrink-0" />
                      <span className="text-nms-text-dim">Uptime</span>
                      <span className="text-nms-text">{radio.uptime}</span>
                    </div>
                  )}
                  {radio.latitude !== '' && radio.longitude !== '' && (
                    <div className="flex items-center gap-1.5 col-span-2">
                      <span className="text-nms-text-dim">GPS Coords</span>
                      <span className="text-nms-text">
                        {parseFloat(radio.latitude).toFixed(6)}, {parseFloat(radio.longitude).toFixed(6)}
                      </span>
                    </div>
                  )}
                  {radio.swVersion !== '' && (
                    <div className="flex items-center gap-1.5 col-span-2">
                      <span className="text-nms-text-dim">SW</span>
                      <span className="text-nms-text">{radio.swVersion}</span>
                      {radio.hwVersion !== '' && (
                        <><span className="text-nms-text-dim ml-2">HW</span><span className="text-nms-text">{radio.hwVersion}</span></>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
              <div><label className="nms-label">MCC</label>
                <input aria-label="MCC" className="nms-input font-mono" placeholder="999" value={form.mcc} onChange={set('mcc')} maxLength={3} /></div>
              <div><label className="nms-label">MNC</label>
                <input aria-label="MNC" className="nms-input font-mono" placeholder="70" value={form.mnc} onChange={set('mnc')} maxLength={3} /></div>
              <div><label className="nms-label">TAC</label>
                <input aria-label="TAC" className="nms-input font-mono" placeholder="1" type="number" min={1} value={form.tac} onChange={set('tac')} /></div>
              <div><label className="nms-label">MME IP</label>
                <input aria-label="MME IP" className="nms-input font-mono" placeholder="10.0.1.2" value={form.mmeIp} onChange={set('mmeIp')} /></div>
              <div><label className="nms-label">Band</label>
                <select aria-label="Band" className="nms-input font-mono" value={form.band} onChange={e => {
                  set('band')(e);
                  // Don't auto-apply preset on manual band change alone
                }}>
                  <option value="">Select…</option>
                  <option value="42">Band 42 (3.5 GHz)</option>
                  <option value="43">Band 43 (3.7 GHz)</option>
                  <option value="48">Band 48 (CBRS)</option>
                </select>
                <button
                  type="button"
                  onClick={() => applyBandPreset(form.band)}
                  disabled={!form.band || !BAND_PRESETS[form.band]}
                  className="mt-1 w-full text-xs px-2 py-1 rounded border border-nms-accent/40 text-nms-accent hover:bg-nms-accent/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Auto-fill Band {form.band || '?'} defaults
                </button>
              </div>
              <div><label className="nms-label">Bandwidth</label>
                <select aria-label="Bandwidth" className="nms-input font-mono" value={form.bandwidthMhz} onChange={set('bandwidthMhz')}>
                  <option value="">Select…</option>
                  <option value="5">5 MHz</option>
                  <option value="10">10 MHz</option>
                  <option value="15">15 MHz</option>
                  <option value="20">20 MHz</option>
                </select></div>
              <div><label className="nms-label">EARFCN (DL = UL)</label>
                <input aria-label="EARFCN (DL = UL)" className="nms-input font-mono" placeholder="56060" type="number" min={0} value={form.earfcn} onChange={set('earfcn')}
                  disabled={form.sasEnableMode === '2'}
                  title={form.sasEnableMode === '2' ? 'EARFCN is managed by SAS in mode 2 — set via Preferred Frequency below' : undefined}
                />
                {form.sasEnableMode === '2' && (
                  <p className="text-xs text-amber-400 mt-1">⚠ SAS mode 2 — EARFCN controlled by SAS grant, not ACS</p>
                )}
                {earfcnMismatch && form.sasEnableMode !== '2' && (
                  <p className="text-xs text-red-400 mt-1">⚠ EARFCN {form.earfcn} is not in Band {form.band} range — use Auto-fill to fix</p>
                )}
              </div>
              <div><label className="nms-label">Cell ID</label>
                <input aria-label="Cell ID" className="nms-input font-mono" placeholder="256002" type="number" min={0} value={form.cellId} onChange={set('cellId')} /></div>
              <div><label className="nms-label">PCI</label>
                <input aria-label="PCI" className="nms-input font-mono" placeholder="462" type="number" min={0} max={503} value={form.pci} onChange={set('pci')} /></div>
              <div><label className="nms-label">TX Power (dBm)</label>
                <select aria-label="TX Power (dBm)" className="nms-input font-mono" value={form.txPower} onChange={set('txPower')}>
                  <option value="">Select…</option>
                  {[17,18,19,20,21,22,23,24].map(v => (
                    <option key={v} value={String(v)}>{v} dBm</option>
                  ))}
                </select></div>
            </div>

            <div className="text-xs text-nms-text-dim bg-nms-surface rounded px-3 py-2 border border-nms-border">
              <span className="font-semibold text-nms-text">Auto-set on push: </span>
              S1 port 36412 · TDD SubFrame 2 · SpecialSubframe 5 · GPS sync enabled ·
              Self-config EARFCN/PCI disabled · Periodic inform 5s
            </div>

            {/* SAS Configuration */}
            <div>
              <p className="text-xs font-semibold text-nms-text mb-3 flex items-center gap-2">
                <Wifi className="w-3.5 h-3.5 text-nms-accent" />
                SAS (CBRS Spectrum Access)
              </p>

              {/* Enable Mode */}
              <div className="mb-4">
                <label className="nms-label">SAS Mode (enableMode)</label>
                <select aria-label="SAS Mode (enableMode)" className="nms-input max-w-xs" value={form.sasEnableMode} onChange={set('sasEnableMode')}>
                  <option value="0">0 — Disabled</option>
                  <option value="1">1 — Baicells OMC as Domain Proxy</option>
                  <option value="2">2 — Direct SAS Protocol (recommended)</option>
                </select>
                <p className="text-xs text-nms-text-dim mt-1">Use mode 2 for direct connection to this NMS SAS server</p>
              </div>

              {form.sasEnableMode !== '0' && (
                <div className="space-y-4">

                  {/* Identity */}
                  <div>
                    <p className="text-xs font-medium text-nms-text-dim mb-2 uppercase tracking-wide">Identity</p>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                      <div>
                        <label className="nms-label">SAS Server URL</label>
                        <input aria-label="SAS Server URL" className="nms-input font-mono text-xs" value={form.sasServerUrl} onChange={set('sasServerUrl')} />
                      </div>
                      <div>
                        <label className="nms-label">User ID</label>
                        <input aria-label="User ID" className="nms-input font-mono" placeholder="256000" value={form.sasUserId} onChange={set('sasUserId')} />
                      </div>
                      <div>
                        <label className="nms-label">FCC ID</label>
                        <input aria-label="FCC ID" className="nms-input font-mono" placeholder="2AG32PBS3101S" value={form.sasFccId} onChange={set('sasFccId')} />
                      </div>
                      <div>
                        <label className="nms-label">Call Sign <span className="text-nms-text-dim">(optional)</span></label>
                        <input aria-label="Call Sign (optional)" className="nms-input font-mono" placeholder="256000" value={form.sasCallSign} onChange={set('sasCallSign')} />
                      </div>
                      <div>
                        <label className="nms-label">Group Type</label>
                        <select aria-label="Group Type" className="nms-input font-mono" value={form.sasGroupType} onChange={set('sasGroupType')}>
                          <option value="">— None —</option>
                          <option value="INTERFERENCE_COORDINATION">INTERFERENCE_COORDINATION</option>
                        </select>
                      </div>
                      <div>
                        <label className="nms-label">Group ID</label>
                        <input aria-label="Group ID" className="nms-input font-mono" placeholder="baicells" value={form.sasGroupId} onChange={set('sasGroupId')} />
                      </div>
                    </div>
                  </div>

                  {/* Registration */}
                  <div>
                    <p className="text-xs font-medium text-nms-text-dim mb-2 uppercase tracking-wide">Registration</p>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="nms-label">Registration Type</label>
                        <select aria-label="Registration Type" className="nms-input" value={form.sasRegistrationType} onChange={set('sasRegistrationType')}>
                          <option value="Single-step">Single-step</option>
                          <option value="Multi-step">Multi-step (CPI required)</option>
                        </select>
                      </div>
                      <div>
                        <label className="nms-label">EIRP Capability (dBm/10MHz)</label>
                        <input aria-label="EIRP Capability (dBm/10MHz)" className="nms-input font-mono" placeholder="23" type="number" min={-127} max={47}
                          value={form.sasEirpCapability} onChange={set('sasEirpCapability')} />
                        <p className="text-xs text-nms-text-dim mt-1">Reported to SAS at registration</p>
                      </div>
                      <div>
                        <label className="nms-label">Max EIRP (dBm/MHz)</label>
                        <input aria-label="Max EIRP (dBm/MHz)" className="nms-input font-mono" placeholder="20" type="number" min={0} max={37}
                          value={form.sasMaxEIRP} onChange={set('sasMaxEIRP')} />
                        <p className="text-xs text-nms-text-dim mt-1">Cat A: 0-20, Cat B: 0-37</p>
                      </div>
                    </div>
                  </div>

                  {/* Frequency */}
                  <div>
                    <p className="text-xs font-medium text-nms-text-dim mb-2 uppercase tracking-wide">Frequency (MHz)</p>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                      <div>
                        <label className="nms-label">Req Low Frequency (MHz)</label>
                        <input aria-label="Req Low Frequency (MHz)" className="nms-input font-mono" placeholder="3550" type="number" min={3550} max={3700}
                          value={form.sasReqLowFrequency} onChange={set('sasReqLowFrequency')} />
                        <p className="text-xs text-nms-text-dim mt-1">Lower bound for spectrumInquiry</p>
                      </div>
                      <div>
                        <label className="nms-label">Req High Frequency (MHz)</label>
                        <input aria-label="Req High Frequency (MHz)" className="nms-input font-mono" placeholder="3700" type="number" min={3550} max={3700}
                          value={form.sasReqHighFrequency} onChange={set('sasReqHighFrequency')} />
                        <p className="text-xs text-nms-text-dim mt-1">Upper bound for spectrumInquiry</p>
                      </div>
                      <div>
                        <label className="nms-label">Preferred Frequency (Primary:Secondary)</label>
                        <select aria-label="Preferred Frequency (Primary:Secondary)" className="nms-input font-mono" value={form.sasPreferredFrequency} onChange={handlePreferredFrequencyChange}>
                          <option value="">— None —</option>
                          {earfcnOptions.map(({ earfcn, freqMhz }) => (
                            <option key={earfcn} value={`${freqMhz}:${freqMhz}`}>EARFCN {earfcn} — {freqMhz} MHz</option>
                          ))}
                        </select>
                        <p className="text-xs text-nms-text-dim mt-1">Format: primary:secondary — options shown for Band {form.band || '48'}. Selecting a value auto-fills Req Low/High Frequency below to match.</p>
                      </div>
                      <div>
                        <label className="nms-label">Preferred Bandwidth</label>
                        <select aria-label="Preferred Bandwidth" className="nms-input" value={form.sasPreferredBandwidth} onChange={set('sasPreferredBandwidth')}>
                          <option value="n25">n25 — 5 MHz</option>
                          <option value="n50">n50 — 10 MHz</option>
                          <option value="n75">n75 — 15 MHz</option>
                          <option value="n100">n100 — 20 MHz</option>
                        </select>
                      </div>
                      <div>
                        <label className="nms-label">Preferred Power (dBm)</label>
                        <input aria-label="Preferred Power (dBm)" className="nms-input font-mono" placeholder="20" type="number" min={17} max={43}
                          value={form.sasPreferredPower} onChange={set('sasPreferredPower')} />
                      </div>
                      <div>
                        <label className="nms-label">Frequency Selection Logic</label>
                        <select aria-label="Frequency Selection Logic" className="nms-input text-xs" value={form.sasFrequencySelectionLogic} onChange={set('sasFrequencySelectionLogic')}>
                          <option value="Frequency,Bandwidth,Power">Freq → BW → Power</option>
                          <option value="Frequency,Power,Bandwidth">Freq → Power → BW</option>
                          <option value="Bandwidth,Frequency,Power">BW → Freq → Power</option>
                          <option value="Bandwidth,Power,Frequency">BW → Power → Freq</option>
                          <option value="Power,Bandwidth,Frequency">Power → BW → Freq</option>
                          <option value="Power,Frequency,Bandwidth">Power → Freq → BW</option>
                        </select>
                        <p className="text-xs text-nms-text-dim mt-1">Priority order for grant negotiation</p>
                      </div>
                    </div>
                  </div>

                  {/* Flags */}
                  <div className="flex flex-wrap gap-5">
                    <label className="flex items-center gap-2 cursor-pointer group">
                      <input type="checkbox" checked={form.sasLegacyMode}
                        onChange={e => setForm(f => ({ ...f, sasLegacyMode: e.target.checked }))}
                        className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                      <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">
                        Legacy Mode <span className="text-nms-text-dim">(true = Band 42/43, false = Band 48)</span>
                      </span>
                    </label>
                  </div>

                </div>
              )}
            </div>

            {/* LTE Freq/Cell neighbor tables — read-only, see component comment for why */}
            <div className="bg-nms-surface rounded-lg border border-nms-border p-3 space-y-4">
              <NeighborFreqTable rows={radio.neighborFreqTable} />
              <NeighborCellTable rows={radio.neighborCellTable} />
              <p className="text-xs text-nms-text-dim">
                Read-only — writes to these tables aren't supported on this radio/firmware (GenieACS
                session limits block every commit regardless of size). Edit on the radio's own web UI,
                then hit Refresh here to pick up the change.
              </p>
            </div>

            {/* MME Pool table — editable, unlike the neighbor tables above */}
            <div className="bg-nms-surface rounded-lg border border-nms-border p-3 space-y-4">
              <MmePoolTable rows={mmePoolTable} onChange={setMmePoolTable} />
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-nms-text-dim max-w-md">
                  The same PLMN + MME IP combination can't be used in two rows — the same PLMN with a
                  different MME IP (multi-MME redundancy) is fine. Removing a row clears that slot back
                  to the device's own blank state.
                </p>
                <button
                  onClick={handleSaveMmePool}
                  disabled={savingMmePool}
                  className="nms-btn-primary flex items-center gap-2 text-sm shrink-0"
                >
                  {savingMmePool
                    ? <><RefreshCw className="w-4 h-4 animate-spin" />Saving…</>
                    : <><Save className="w-4 h-4" />Save MME Pool Table</>
                  }
                </button>
              </div>
            </div>

            {/* MME Pool Config — a DIFFERENT, singleton object: binds an MME
                pool list to a named IPsec tunnel. Not the same feature as the
                MME Pool table above despite the similar name. */}
            <div className="bg-nms-surface rounded-lg border border-nms-border p-3 space-y-3">
              <p className="text-xs font-semibold text-nms-text flex items-center gap-2">
                <Network className="w-3.5 h-3.5 text-nms-accent" />
                MME Pool Config (IPsec Tunnel Binding)
              </p>
              <label className="flex items-center gap-2 text-xs text-nms-text">
                <input
                  type="checkbox"
                  checked={mmePoolConfig.enable === 'true'}
                  onChange={e => setMmePoolConfig(c => ({ ...c, enable: e.target.checked ? 'true' : 'false' }))}
                />
                Enable
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-nms-text-dim block mb-1">
                    MME Pool 1 List {mmePoolConfig.pool1Status && <span className="text-nms-text-dim">({mmePoolConfig.pool1Status === '1' ? 'Connected' : 'Not connected'})</span>}
                  </label>
                  <input aria-label="MME Pool 1 List ( )"
                    className="nms-input font-mono text-xs px-1.5 py-1 w-full"
                    value={mmePoolConfig.pool1List}
                    placeholder="10.0.1.175"
                    onChange={e => setMmePoolConfig(c => ({ ...c, pool1List: e.target.value }))}
                  />
                </div>
                <div>
                  <label className="text-xs text-nms-text-dim block mb-1">
                    MME Pool 2 List {mmePoolConfig.pool2Status && <span className="text-nms-text-dim">({mmePoolConfig.pool2Status === '1' ? 'Connected' : 'Not connected'})</span>}
                  </label>
                  <input aria-label="MME Pool 2 List ( )"
                    className="nms-input font-mono text-xs px-1.5 py-1 w-full"
                    value={mmePoolConfig.pool2List}
                    placeholder="(unset)"
                    onChange={e => setMmePoolConfig(c => ({ ...c, pool2List: e.target.value }))}
                  />
                </div>
              </div>
              <div>
                <label className="text-xs text-nms-text-dim block mb-1">IPsec Tunnel Map</label>
                <input aria-label="IPsec Tunnel Map"
                  className="nms-input font-mono text-xs px-1.5 py-1 w-full"
                  value={mmePoolConfig.ipsecTunnelMap}
                  placeholder="tunnel1:LTE_POOL_MME_LIST1"
                  onChange={e => setMmePoolConfig(c => ({ ...c, ipsecTunnelMap: e.target.value }))}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-nms-text-dim max-w-md">
                  Binds MME Pool 1/2 List to a named IPsec tunnel, e.g. "tunnel1:LTE_POOL_MME_LIST1"
                  — comma-separate to bind more than one pool. Leave a pool list blank to unset it.
                </p>
                <button
                  onClick={handleSaveMmePoolConfig}
                  disabled={savingMmePoolConfig}
                  className="nms-btn-primary flex items-center gap-2 text-sm shrink-0"
                >
                  {savingMmePoolConfig
                    ? <><RefreshCw className="w-4 h-4 animate-spin" />Saving…</>
                    : <><Save className="w-4 h-4" />Save MME Pool Config</>
                  }
                </button>
              </div>
            </div>

            {/* Action buttons */}
            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={() => handleRf(false)}
                disabled={rfBusy || radio.rfStatus === 'offline'}
                className="nms-btn border border-red-500/40 text-red-400 hover:bg-red-500/10 flex items-center gap-2 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <WifiOff className="w-4 h-4" />
                RF Off
              </button>
              <button
                onClick={() => handleRf(true)}
                disabled={rfBusy || radio.rfStatus === 'on'}
                className="nms-btn border border-green-500/40 text-green-400 hover:bg-green-500/10 flex items-center gap-2 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Wifi className="w-4 h-4" />
                RF On
              </button>

              <button
                onClick={handleReboot}
                disabled={rebooting}
                className="nms-btn border border-amber-500/40 text-amber-400 hover:bg-amber-500/10 flex items-center gap-2 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <RotateCw className={clsx('w-4 h-4', rebooting && 'animate-spin')} />
                {rebooting ? 'Rebooting…' : 'Reboot'}
              </button>

              <div className="flex-1" />

              <button
                onClick={handlePushConfig}
                disabled={previewLoading}
                className="nms-btn-primary flex items-center gap-2"
              >
                {previewLoading
                  ? <><RefreshCw className="w-4 h-4 animate-spin" />Building preview…</>
                  : <><Send className="w-4 h-4" />Push Config &amp; Reboot</>
                }
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
};

// ─── Main tab ────────────────────────────────────────────────────────────────
export const BaicellsAcsTab: React.FC = () => {
  const [radios, setRadios]   = useState<BaicellsRadio[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);
  const [globalBusy, setGlobalBusy] = useState(false);
  const [radioTags, setRadioTags]   = useState<Record<string, string>>({});
  const [sasGrants, setSasGrants] = useState<SasGrant[]>([]);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const fetchInterfaceStatus = useTopologyStore(s => s.fetchInterfaceStatus);

  const fetchDevices = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const devices = await genieacsApi.getDevices();
      setRadios(devices);
    } catch (err: any) {
      if (!silent) setError(err?.response?.data?.error ?? err?.message ?? 'Failed to reach GenieACS NBI');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const fetchSasGrants = useCallback(async () => {
    try {
      const data = await sasApi.getGrants();
      if (data?.reachable) setSasGrants(data.grants ?? []);
    } catch {
      // Cross-check is a nice-to-have — if the SAS admin API is unreachable,
      // just skip it silently rather than surfacing an error banner for it.
    }
  }, []);

  useEffect(() => { radioTagsApi.getAll().then(setRadioTags).catch(() => {}); }, []);

  // Initial load + 30s polling
  useEffect(() => {
    fetchDevices();
    fetchInterfaceStatus();
    fetchSasGrants();
    pollRef.current = setInterval(() => { fetchDevices(true); fetchInterfaceStatus(); fetchSasGrants(); }, POLL_INTERVAL_MS);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [fetchDevices, fetchInterfaceStatus, fetchSasGrants]);

  const handleRebootAll = async () => {
    if (!confirm(`Reboot ALL ${radios.length} radio(s)?\n\nAll radios will be unreachable for ~2 minutes.`)) return;
    setGlobalBusy(true);
    try {
      const r = await genieacsApi.rebootAll();
      if (r.success) toast.success(`All ${r.rebooted} radios queued for reboot.`);
      else toast.error(`Reboot all: ${r.failures.length} failure(s). Check audit log.`);
    } catch (err: any) {
      toast.error(`Reboot all failed: ${err?.response?.data?.error ?? err?.message}`);
    } finally { setGlobalBusy(false); }
  };

  const handleRfAll = async (enable: boolean) => {
    const verb = enable ? 'Enable RF on' : 'Disable RF on';
    const warn = enable ? '' : '\n\n⚠️ This will kill all active cells immediately.';
    if (!confirm(`${verb} ALL ${radios.length} radio(s)?${warn}`)) return;
    setGlobalBusy(true);
    try {
      const r = await genieacsApi.setRfAll(enable);
      if (r.success) toast.success(`RF ${enable ? 'enabled' : 'disabled'} on ${r.affected} radio(s).`);
      else toast.error(`RF all: ${r.failures.length} failure(s). Check audit log.`);
      setTimeout(() => fetchDevices(true), 5000);
    } catch (err: any) {
      toast.error(`RF all failed: ${err?.response?.data?.error ?? err?.message}`);
    } finally { setGlobalBusy(false); }
  };

  return (
    <div className="space-y-4">
      {/* Beta warning */}
      <div className="flex items-start gap-3 px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/40">
        <AlertCircle className="w-5 h-5 text-red-400 mt-0.5 flex-shrink-0" />
        <div>
          <p className="text-sm font-semibold text-red-400">⚠️ Beta / Under Construction</p>
          <p className="text-xs text-red-300/80 mt-0.5">
            Tested on Baicells Nova 430i running BaiBLQ_3.0.12 firmware only —
            other models or firmware versions may not work correctly.
          </p>
        </div>
      </div>

      {/* Description */}
      <div className="nms-card border-nms-accent/30 bg-nms-accent/5">
        <div className="flex items-start gap-3">
          <Radio className="w-5 h-5 text-nms-accent mt-0.5 flex-shrink-0" />
          <div>
            <h3 className="text-sm font-semibold text-nms-text mb-1">Baicells eNodeB Provisioning via GenieACS</h3>
            <p className="text-xs text-nms-text-dim leading-relaxed mb-3">
              Provision Baicells LTE eNodeBs via the GenieACS TR-069 ACS. Tested on the{' '}
              <span className="text-nms-text font-medium">Baicells Nova 430i</span> running{' '}
              <span className="text-nms-text font-medium">BaiBLQ_3.0.12</span> firmware.
              Once connected, select a radio below, fill in the parameters, and click Push Config &amp; Reboot.
              A preview modal shows the exact NBI API calls before anything is sent.
            </p>
            <div className="bg-nms-bg border border-nms-border rounded-md px-3 py-2.5 space-y-1.5">
              <p className="text-xs font-medium text-nms-text">ACS URL — enter this on the radio:</p>
              <p className="font-mono text-sm text-nms-accent select-all">
                {`http://${window.location.hostname}:7547`}
              </p>
              <p className="text-xs text-nms-text-dim">
                On the radio WebUI:{' '}
                <span className="text-nms-text">BTS Settings</span>
                {' → '}
                <span className="text-nms-text">Management Server</span>
                {' → paste the URL above into the '}
                <span className="text-nms-text">Management Server URL</span>
                {' box.'}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Header — buttons */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-base font-semibold text-nms-text flex items-center gap-2">
            <Radio className="w-4 h-4 text-nms-accent" />
            Connected Radios
            {radios.length > 0 && (
              <span className="text-xs text-nms-text-dim font-normal">({radios.length})</span>
            )}
          </h2>
          <p className="text-xs text-nms-text-dim mt-0.5">Status refreshes every 30s · click a row to edit</p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <a
            href={`http://${window.location.hostname}:7000`}
            target="_blank"
            rel="noopener noreferrer"
            className="nms-btn border border-nms-border text-nms-text-dim hover:text-nms-text hover:bg-nms-surface-2 flex items-center gap-2 text-sm"
          >
            <ExternalLink className="w-4 h-4" />
            GenieACS UI
          </a>

          <button
            onClick={() => fetchDevices()}
            disabled={loading}
            className="nms-btn border border-nms-border text-nms-text-dim hover:text-nms-text hover:bg-nms-surface-2 flex items-center gap-2 text-sm"
          >
            <RefreshCw className={clsx('w-4 h-4', loading && 'animate-spin')} />
            Refresh
          </button>

          <button
            onClick={() => handleRfAll(false)}
            disabled={globalBusy || radios.length === 0}
            className="nms-btn border border-red-500/40 text-red-400 hover:bg-red-500/10 flex items-center gap-2 text-sm"
          >
            <WifiOff className="w-4 h-4" />
            RF Off — All
          </button>

          <button
            onClick={() => handleRfAll(true)}
            disabled={globalBusy || radios.length === 0}
            className="nms-btn border border-green-500/40 text-green-400 hover:bg-green-500/10 flex items-center gap-2 text-sm"
          >
            <Wifi className="w-4 h-4" />
            RF On — All
          </button>

          <button
            onClick={handleRebootAll}
            disabled={globalBusy || radios.length === 0}
            className="nms-btn border border-amber-500/40 text-amber-400 hover:bg-amber-500/10 flex items-center gap-2 text-sm"
          >
            <RotateCw className={clsx('w-4 h-4', globalBusy && 'animate-spin')} />
            Reboot All
          </button>
        </div>
      </div>

      {/* Status dot legend */}
      <div className="flex items-center gap-4 text-xs text-nms-text-dim flex-wrap">
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-green-400 inline-block" /> RF On</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-amber-400 inline-block" /> RF Off (radio up)</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-red-500 inline-block" /> Offline</span>
        <span className="flex items-center gap-1.5 text-amber-400">EARFCN ⚠ SAS cross-check mismatch — hover for details</span>
      </div>

      {/* Error */}
      {error && (
        <div className="flex items-start gap-3 p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-400">
          <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-semibold">Could not reach GenieACS NBI</p>
            <p className="text-xs mt-0.5 text-red-400/80">{error}</p>
          </div>
        </div>
      )}

      {/* Loading */}
      {loading && !error && (
        <div className="flex items-center justify-center h-32 text-nms-text-dim">
          <RefreshCw className="w-5 h-5 animate-spin mr-2" />
          <span className="text-sm">Loading devices from GenieACS…</span>
        </div>
      )}

      {/* Empty */}
      {!loading && !error && radios.length === 0 && (
        <div className="flex flex-col items-center justify-center h-40 text-nms-text-dim border border-dashed border-nms-border rounded-lg">
          <Radio className="w-8 h-8 mb-2 opacity-30" />
          <p className="text-sm">No radios found in GenieACS</p>
          <p className="text-xs mt-1 opacity-60">Point a Baicells radio at ACS port 7547 to get started</p>
        </div>
      )}

      {/* Radio list */}
      {!loading && !error && radios.length > 0 && (
        <div className="space-y-2">
          {radios.map(radio => (
            <RadioRow key={radio.id} radio={radio} onRefresh={() => fetchDevices(true)} nickname={radio.ip ? radioTags[radio.ip] : undefined} grants={sasGrants} />
          ))}
        </div>
      )}

      {/* Info box */}
      <div className="nms-card bg-amber-500/5 border-amber-500/20">
        <div className="flex items-start gap-3">
          <AlertCircle className="w-4 h-4 text-amber-400 mt-0.5 flex-shrink-0" />
          <div className="text-xs text-nms-text-dim space-y-1">
            <p><span className="font-semibold text-nms-text">Push Config &amp; Reboot</span> shows a preview of the exact GenieACS NBI API calls — you can edit the JSON before confirming.</p>
            <p>Sequence: setParameterValues (all params) → reboot → setParameterValues (RF enable). RF re-enables automatically after boot.</p>
            <p>EARFCN applies to both DL and UL. Bandwidth converts to LTE resource blocks automatically (20 MHz = 100 RBs).</p>
          </div>
        </div>
      </div>
    </div>
  );
};
