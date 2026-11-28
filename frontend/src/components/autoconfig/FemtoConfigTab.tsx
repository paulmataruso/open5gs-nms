import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Radio, MapPin, Wifi, Server, Locate, AlertCircle, Terminal, Monitor,
  Eye, EyeOff, HelpCircle, Send, RefreshCw, ChevronDown, ChevronUp,
  Clock, ExternalLink, Copy, Check, RotateCw, WifiOff, Users, AlertTriangle,
} from 'lucide-react';
import { LabelWithTooltip } from '../common/UniversalTooltipWrappers';
import { configApi, genieacsApi, radioTagsApi, SercommRadio, SercommProvisionInput, NbiTask } from '../../api';
import { useTopologyStore } from '../../stores';
import { ProvisionConfirmModal } from './ProvisionConfirmModal';
import { SercommWebUIModal } from './SercommWebUIModal';
import { CwmpScreenshotsModal } from './CwmpScreenshotsModal';
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard';
import toast from 'react-hot-toast';
import { clsx } from 'clsx';
import { firstAddress } from '../config/editors/address-field';

const POLL_INTERVAL_MS = 30_000;

// ─── Helpers ──────────────────────────────────────────────────────────────────
export function formatLastInform(ts: string | null): string {
  if (!ts) return 'Never';
  const d    = new Date(ts);
  const diff = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diff < 60)    return `${diff}s ago`;
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
}

function RfDot({ status }: { status: SercommRadio['rfStatus'] }) {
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

// ─── Credential derivation ─────────────────────────────────────────────────────
async function fetchDerivedCredentials(mac: string): Promise<{ rootPass: string; webuiPass: string } | null> {
  try {
    const clean = mac.replace(/[^0-9a-fA-F]/g, '');
    if (clean.length !== 12) return null;
    const formatted = clean.match(/.{2}/g)!.join(':').toUpperCase();
    const res = await fetch(`/api/femto/derive-credentials?mac=${encodeURIComponent(formatted)}`, { credentials: 'include' });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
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

// ─── Form state ────────────────────────────────────────────────────────────────
interface SercommForm {
  mcc: string; mnc: string; tac: string; mmeIp: string; mmeCfgIdList: string;
  carrierNumber: string; bandwidth: string;
  freqBand1: string; freqBand2: string;
  earfcn: string; earfcn2: string;
  cellIdentity: string; cellIdentity2: string;
  pci1: string; pci2: string;
  txPower: string;
  syncSource: string;
  caEnable: boolean;
  sasEnable: boolean;
  sasMethod: string;           // '0'=Direct SAS, '1'=Domain Proxy
  sasManufacturerPrefix: boolean; // prepend 'Sercomm-' to serial
  sasInstallMethod: string;    // '0'=Single-Step, '1'=Multi-Step (CPIInstallParamSuppliedEnable)
  sasCpiEnable: boolean;       // CPI required (Cat B outdoor)
  sasCategory: string;         // 'A' or 'B'
  sasChannelType: string;      // 'GAA' or 'PAL'
  sasLocation: string;         // 'indoor' or 'outdoor'
  sasLocationSource: string;   // '0'=Manual, '1'=GPS (HighAccuracyLocationEnable)
  sasHeightType: string;       // 'AGL' or 'AMSL'
  sasServerUrl: string;
  sasUserId: string;
  sasIcgGroupId: string;
  sasPeerCertVerify: boolean;
  sasGrantMethod: string;       // 'FREQ_GRANT_BY_CARRIER' | 'FREQ_GRANT_BY_BLOCKS'
  latitude: string; longitude: string;
  enable256QAM: boolean;
}

export function radioToForm(r: SercommRadio, mmeIpFallback = ''): SercommForm {
  // Convert microdegrees (×10⁶) back to decimal degrees for display
  const latRaw = r.latitude  ? parseFloat(r.latitude)  : null;
  const lonRaw = r.longitude ? parseFloat(r.longitude) : null;
  const latDecimal = latRaw !== null
    ? (Math.abs(latRaw) > 900 ? (latRaw / 1_000_000).toFixed(6) : latRaw.toFixed(6))
    : '';
  const lonDecimal = lonRaw !== null
    ? (Math.abs(lonRaw) > 1800 ? (lonRaw / 1_000_000).toFixed(6) : lonRaw.toFixed(6))
    : '';

  const cellId1 = r.cellIdentity || '138777000';

  const isCA = r.caEnable === '1' || r.caEnable?.toLowerCase() === 'true';

  return {
    mcc:           r.mcc  || '',
    mnc:           r.mnc  || '',
    tac:           r.tac  || '1',
    mmeIp:         r.mmeIp || mmeIpFallback,
    mmeCfgIdList:  r.mmeCfgIdList || '{1}',
    carrierNumber: isCA ? (r.cellNumber || '2') : '1',
    bandwidth:     r.bandwidth ? String(parseInt(r.bandwidth) / 5) : '20',
    freqBand1:     r.band || '48',
    freqBand2:     isCA ? (r.band || '48') : '',
    earfcn:        r.earfcn   || '56000',
    earfcn2:       isCA ? (r.earfcn2 || '56198') : '',
    cellIdentity:  cellId1,
    cellIdentity2: isCA ? (r.cellIdentity2 || '138777001') : '',
    pci1:          r.pci ? r.pci.split(',')[0].trim() : '361',
    pci2:          isCA ? (r.pci ? (r.pci.split(',')[1]?.trim() || String(parseInt(r.pci.split(',')[0].trim()) + 1)) : '362') : '',
    txPower:       r.txPower  || '13',
    syncSource:    r.syncSource || 'FREE_RUNNING',
    caEnable:      isCA,
    sasEnable:             r.sasEnable === '1' || r.sasEnable?.toLowerCase() === 'true',
    sasMethod:             '0',      // Direct SAS
    sasManufacturerPrefix: true,     // prepend 'Sercomm-' to serial
    sasInstallMethod:      '0',      // Single-Step
    sasCpiEnable:          false,    // no CPI (Cat A indoor)
    sasCategory:           'A',
    sasChannelType:        'GAA',
    sasLocation:           r.sasLocation || 'indoor',
    sasLocationSource:     '0',      // Manual
    sasHeightType:         'AGL',
    sasServerUrl:          DEFAULT_SERCOMM_SAS_URL,
    sasUserId:             r.sasUserId || cellId1,
    sasIcgGroupId:         r.icgGroupId || '',
    sasPeerCertVerify:     false,
    sasGrantMethod:        'FREQ_GRANT_BY_CARRIER',
    latitude:              latDecimal,
    longitude:             lonDecimal,
    enable256QAM: r.enable256QAM === '1' || r.enable256QAM?.toLowerCase() === 'true',
  };
}

// Default SAS URL for Sercomm — HTTPS on port 8443
const DEFAULT_SERCOMM_SAS_URL = `https://${window.location.hostname}:8443/sas/v1.2`;

export function formToInput(f: SercommForm): SercommProvisionInput {
  return {
    mcc: f.mcc.trim(), mnc: f.mnc.trim(), tac: f.tac.trim(), mmeIp: f.mmeIp.trim(), mmeCfgIdList: f.mmeCfgIdList.trim(),
    earfcn: f.earfcn.trim(), earfcn2: f.earfcn2.trim(),
    pci: f.pci2.trim() ? `${f.pci1.trim()},${f.pci2.trim()}` : f.pci1.trim(),
    cellIdentity: f.cellIdentity.trim(), cellIdentity2: f.cellIdentity2.trim(),
    txPower: f.txPower.trim(), bandwidth: f.bandwidth.trim(),
    freqBand: f.freqBand2.trim() ? `${f.freqBand1.trim()},${f.freqBand2.trim()}` : f.freqBand1.trim(), syncSource: f.syncSource,
    carrierNumber: f.carrierNumber, caEnable: f.caEnable, contiguousCC: false,
    sasEnable: f.sasEnable,
    sasMethod: f.sasMethod,
    sasManufacturerPrefix: f.sasManufacturerPrefix,
    sasInstallMethod: f.sasInstallMethod,
    sasCpiEnable: f.sasCpiEnable,
    sasCategory: f.sasCategory,
    sasChannelType: f.sasChannelType,
    sasLocation: f.sasLocation,
    sasLocationSource: f.sasLocationSource,
    sasHeightType: f.sasHeightType,
    sasUserId: f.sasUserId.trim(),
    sasIcgGroupId: f.sasIcgGroupId.trim(),
    sasPeerCertVerify: f.sasPeerCertVerify,
    sasGrantMethod: f.sasGrantMethod,
    latitude:  f.latitude.trim()  ? String(Math.round(parseFloat(f.latitude)  * 1_000_000)) : '',
    longitude: f.longitude.trim() ? String(Math.round(parseFloat(f.longitude) * 1_000_000)) : '',
    enable256QAM: f.enable256QAM,
  };
}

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

// ─── Single radio row ──────────────────────────────────────────────────────────
const SercommRadioRow: React.FC<{
  radio: SercommRadio;
  mmeIpDefault: string;
  onRefresh: () => void;
  nickname?: string;
}> = ({ radio, mmeIpDefault, onRefresh, nickname }) => {
  const [expanded, setExpanded]             = useState(false);
  const [form, setForm]                     = useState<SercommForm>(() => radioToForm(radio, mmeIpDefault));
  const [locating, setLocating]             = useState(false);
  const [rebooting, setRebooting]           = useState(false);
  const [rfBusy, setRfBusy]                 = useState(false);
  const [summoning, setSummoning]           = useState(false);
  const [previewTasks, setPreviewTasks]     = useState<NbiTask[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // After a push, freeze form for 90s to prevent the poll from re-loading stale GenieACS cache values.
  const pushFreezeUntil  = useRef<number>(0);
  // Set to true after a summon so the next radio update syncs the form even while expanded.
  const syncOnNextUpdate = useRef(false);
  // Set to true the moment the user touches any field — blocks all auto-resets until card closes.
  const userEdited = useRef(false);

  useEffect(() => {
    if (!userEdited.current && (!expanded || syncOnNextUpdate.current) && Date.now() > pushFreezeUntil.current) {
      setForm(radioToForm(radio, mmeIpDefault));
      syncOnNextUpdate.current = false;
    }
  }, [radio, mmeIpDefault, expanded]);

  const handleExpand = async () => {
    const opening = !expanded;
    if (!opening) userEdited.current = false; // card closing — clear dirty flag so next open can sync
    setExpanded(e => !e);
    if (!opening) return;
    // Summon the radio so GenieACS gets fresh param values immediately.
    setSummoning(true);
    try {
      await genieacsApi.refreshSercomm(radio.id);
      syncOnNextUpdate.current = true;
      setTimeout(onRefresh, 6000);
    } catch { /* non-critical — form still shows cached values */ }
    finally { setSummoning(false); }
  };

  const set = (patch: Partial<SercommForm>) => {
    userEdited.current = true;
    setForm(f => ({ ...f, ...patch }));
  };

  // ─── EARFCN validation ────────────────────────────────────────────────────
  const EARFCN_MIN = 55340;
  const EARFCN_MAX = 56640;
  const CA_SPACING = 198;

  const earfcn1Num  = parseInt(form.earfcn,  10);
  const earfcn2Num  = parseInt(form.earfcn2, 10);
  const earfcn1Valid = !isNaN(earfcn1Num) && earfcn1Num >= EARFCN_MIN && earfcn1Num <= EARFCN_MAX;
  const earfcn2Valid = !isNaN(earfcn2Num) && earfcn2Num >= EARFCN_MIN && earfcn2Num <= EARFCN_MAX;
  const caSpacingValid = !form.caEnable || (earfcn1Valid && earfcn2Valid && Math.abs(earfcn2Num - earfcn1Num) === CA_SPACING);
  const earfcnError = form.caEnable && earfcn1Valid && earfcn2Valid && !caSpacingValid
    ? `CA requires EARFCN spacing of exactly ${CA_SPACING} (got ${Math.abs(earfcn2Num - earfcn1Num)})`
    : (!earfcn1Valid && form.earfcn)
    ? `EARFCN C1 must be ${EARFCN_MIN}–${EARFCN_MAX} (Band 48)`
    : (form.caEnable && !earfcn2Valid && form.earfcn2)
    ? `EARFCN C2 must be ${EARFCN_MIN}–${EARFCN_MAX} (Band 48)`
    : null;

  // Auto-suggest EARFCN2 when CA is enabled and EARFCN1 is valid
  const handleEarfcn1Change = (val: string) => {
    const n = parseInt(val, 10);
    if (form.caEnable && !isNaN(n) && n >= EARFCN_MIN && n + CA_SPACING <= EARFCN_MAX) {
      set({ earfcn: val, earfcn2: String(n + CA_SPACING) });
    } else {
      set({ earfcn: val });
    }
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
      const r = await genieacsApi.setRfSercomm(radio.id, enable);
      // The write landing is not the cell coming up. A radio with SAS enabled
      // and no grant accepts AdminState=1 and reverts it on its own a few
      // minutes later, so reporting plain success here is how an operator ends
      // up waiting on a radio that was never going to transmit.
      if (r.precondition?.blocked) {
        toast.error(
          `${radio.serial}: AdminState set, but the cell cannot come up. ${r.precondition.reasons[0]}`,
          { duration: 12000 },
        );
      } else {
        toast.success(`${radio.serial}: RF ${enable ? 'enabled' : 'disabled'}.`);
      }
      setTimeout(onRefresh, 5000);
    } catch (err: any) {
      toast.error(`RF set failed: ${err?.response?.data?.error ?? err?.message}`);
    } finally { setRfBusy(false); }
  };

  const useMyLocation = async () => {
    setLocating(true);

    // Browsers block navigator.geolocation on HTTP (non-secure context) without
    // ever showing a prompt — fall back to IP geolocation in that case.
    if (window.isSecureContext && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        pos => {
          set({
            latitude:  pos.coords.latitude.toFixed(6),
            longitude: pos.coords.longitude.toFixed(6),
          });
          toast.success(`Location set: ${pos.coords.latitude.toFixed(5)}°, ${pos.coords.longitude.toFixed(5)}°`);
          setLocating(false);
        },
        () => ipFallback(),
        { enableHighAccuracy: true, timeout: 10000 },
      );
    } else {
      await ipFallback();
    }
  };

  const ipFallback = async () => {
    try {
      const res  = await fetch('https://ipapi.co/json/');
      const data = await res.json();
      if (!data.latitude || !data.longitude) throw new Error('No coordinates in response');
      set({
        latitude:  String(data.latitude),
        longitude: String(data.longitude),
      });
      toast.success(
        `Location set via IP: ${Number(data.latitude).toFixed(5)}°, ${Number(data.longitude).toFixed(5)}° (${data.city ?? 'approximate'})`,
        { duration: 5000 },
      );
    } catch {
      toast.error('Could not determine location. Enter coordinates manually.');
    } finally {
      setLocating(false);
    }
  };

  const handlePushConfig = async () => {
    const input = formToInput(form);
    if (!input.mmeIp || !input.mcc || !input.mnc || !input.tac) {
      toast.error('MCC, MNC, TAC and MME IP are required');
      return;
    }
    if (earfcnError) {
      toast.error(earfcnError);
      return;
    }
    setPreviewLoading(true);
    try {
      const preview = await genieacsApi.previewSercomm(radio.id, { ...input, sasServerUrl: form.sasServerUrl });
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
          onSuccess={() => {
            // Freeze form for 90s so the poll doesn't reload stale GenieACS cache
            // values before the radio has rebooted and reported back its new state.
            pushFreezeUntil.current = Date.now() + 120_000;
            setPreviewTasks(null);
            setExpanded(false);
            setTimeout(() => onRefresh(), 15_000);
          }}
        />
      )}

      <div className="border border-nms-border rounded-lg overflow-hidden">
        {/* Summary row */}
        <button
          className="w-full flex items-center gap-3 px-4 py-3 bg-nms-surface hover:bg-nms-surface-2 transition-colors text-left"
          onClick={handleExpand}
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
          {radio.ueCount !== '' && (
            <span className={clsx(
              'text-xs font-mono flex items-center gap-1',
              parseInt(radio.ueCount) > 0 ? 'text-green-400' : 'text-nms-text-dim',
            )} title="Active UEs">
              <Users className="w-3 h-3" />{radio.ueCount}
            </span>
          )}
          <S1Chips ip={radio.ip} />
          <span className={clsx(
            'text-xs px-2 py-0.5 rounded-full flex items-center gap-1',
            radio.lastInform ? 'bg-green-500/15 text-green-400' : 'bg-nms-surface-2 text-nms-text-dim',
          )}>
            <Clock className="w-3 h-3" />
            {formatLastInform(radio.lastInform)}
          </span>
          {summoning && (
            <span className="text-xs px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-400 border border-blue-500/20 flex items-center gap-1">
              <RefreshCw className="w-3 h-3 animate-spin" />
              syncing
            </span>
          )}
          {expanded && !summoning && (
            <span className="text-xs px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/20 flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
              editing
            </span>
          )}
          <span className="text-xs text-nms-text-dim font-mono hidden md:inline">
            EARFCN {radio.earfcn || '—'}/{radio.earfcn2 || '—'}
          </span>
          <span className="text-xs text-nms-text-dim font-mono hidden md:inline">
            PCI {radio.pci || '—'}
          </span>
          <button
            onClick={e => { e.stopPropagation(); handleReboot(); }}
            disabled={rebooting}
            className="p-1 rounded hover:bg-nms-surface text-nms-text-dim hover:text-amber-400 transition-colors"
            title="Reboot"
          >
            <RotateCw className={clsx('w-3.5 h-3.5', rebooting && 'animate-spin')} />
          </button>
          {expanded
            ? <ChevronUp className="w-4 h-4 text-nms-text-dim flex-shrink-0" />
            : <ChevronDown className="w-4 h-4 text-nms-text-dim flex-shrink-0" />
          }
        </button>

        {/* Expanded config */}
        {expanded && (
          <div className="px-4 pb-4 pt-3 bg-nms-surface-2 border-t border-nms-border space-y-5">

            {/* Core Network */}
            <div>
              <p className="text-xs font-semibold text-nms-text mb-2 flex items-center gap-2">
                <Server className="w-3.5 h-3.5 text-nms-accent" />
                Core Network (S1)
              </p>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div>
                  <LabelWithTooltip tooltip="Mobile Country Code — the first part of the PLMN this cell broadcasts in its System Information Block (SIB1). Must exactly match the mcc configured in Open5GS's own mme.yaml (Config → MME → PLMN) or phones will see this cell as belonging to a foreign, non-forbidden-list network and refuse to camp on it. This deployment's current PLMN is MCC 001.">
                    <span className="nms-label">MCC</span>
                  </LabelWithTooltip>
                  <input aria-label="MCC" className="nms-input font-mono" placeholder="001" value={form.mcc} onChange={e => set({ mcc: e.target.value })} maxLength={3} /></div>
                <div>
                  <LabelWithTooltip tooltip="Mobile Network Code — the second part of the PLMN broadcast alongside MCC. Combined with MCC this forms the full PLMN ID phones match against their SIM's home/roaming list. Must exactly match the mnc in Open5GS's mme.yaml. This deployment's current PLMN is MNC 01.">
                    <span className="nms-label">MNC</span>
                  </LabelWithTooltip>
                  <input aria-label="MNC" className="nms-input font-mono" placeholder="01" value={form.mnc} onChange={e => set({ mnc: e.target.value })} maxLength={3} /></div>
                <div>
                  <LabelWithTooltip tooltip="Tracking Area Code — groups this cell with others for paging and mobility. Must match one of the TACs Open5GS's MME is configured to serve (mme.yaml's tai list) — a TAC the MME doesn't recognize causes the S1 Setup to be rejected outright (the cell will never leave TRYING). Using the same TAC across all cells minimizes Tracking Area Update signaling; splitting into multiple TACs only matters at a scale this deployment isn't at yet.">
                    <span className="nms-label">TAC</span>
                  </LabelWithTooltip>
                  <input aria-label="TAC" className="nms-input font-mono" placeholder="1" value={form.tac} onChange={e => set({ tac: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="IP address of Open5GS's MME, reached over the S1-MME (SCTP) interface for this cell's control-plane signaling (attach, handover, paging). Must be reachable from the radio's own network — if the radio sits behind SecGW/IPsec, this should be the address the tunnel actually delivers, not necessarily the MME's raw LAN IP. Auto-populated from the current MME config's S1AP address when this tab first loads.">
                    <span className="nms-label">MME IP</span>
                  </LabelWithTooltip>
                  <input aria-label="MME IP" className="nms-input font-mono" placeholder="10.0.1.2" value={form.mmeIp} onChange={e => set({ mmeIp: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip
                    tooltip={
                      'X_000E8F_CFG_MMEIdList — tells the radio which MME GUMMEI group to use when selecting an MME from the S1SetupResponse.\n\n' +
                      '{1} = use the MME in GUMMEI group 1 (Open5GS default for the primary PLMN)\n' +
                      '{2} = use the MME in GUMMEI group 2\n\n' +
                      "Must match the mme_gid assigned to this radio's PLMN in the Open5GS mme.yaml gummei list. " +
                      'Mismatch here causes the cell to stay in TRYING state indefinitely even with S1 accepted.'
                    }
                  >
                    <span className="nms-label">MME Group ID</span>
                  </LabelWithTooltip>
                  <input aria-label="MME Group ID" className="nms-input font-mono" value={form.mmeCfgIdList} onChange={e => set({ mmeCfgIdList: e.target.value })} placeholder="{1}" />
                </div>
              </div>
            </div>

            {/* Radio Configuration */}
            <div>
              <p className="text-xs font-semibold text-nms-text mb-2 flex items-center gap-2">
                <Wifi className="w-3.5 h-3.5 text-nms-accent" />
                Radio Configuration
              </p>
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                <div>
                  <LabelWithTooltip tooltip="X_000E8F_Cell_Number — how many LTE carriers this cell radio activates. '1' runs a single carrier on the C1 fields below. '2' enables Carrier Aggregation, activating a second carrier on the C2 fields and doubling the fields you need to fill in (Freq Band, EARFCN, Cell Identity, PCI all get a C2 counterpart). Switching this also toggles the Carrier Aggregation checkbox further down — they're the same underlying setting shown in two places.">
                    <span className="nms-label">Carrier Number <span className="text-nms-text-dim font-normal">(X_000E8F_Cell_Number)</span></span>
                  </LabelWithTooltip>
                  <select aria-label="Carrier Number (X_000E8F_Cell_Number)" className="nms-input" value={form.carrierNumber} onChange={e => {
                    const v = e.target.value;
                    const enabling = v === '2';
                    set({
                      carrierNumber: v,
                      caEnable: enabling,
                      // Clear C2 fields when switching to single carrier
                      // Populate C2 fields with sensible defaults when switching to CA
                      earfcn2:       enabling ? (form.earfcn2 || String(parseInt(form.earfcn) + 198)) : '',
                      pci2:          enabling ? (form.pci2   || String(parseInt(form.pci1) + 1))     : '',
                      freqBand2:     enabling ? (form.freqBand2 || form.freqBand1)                   : '',
                      cellIdentity2: enabling ? (form.cellIdentity2 || String(parseInt(form.cellIdentity) + 1)) : '',
                    });
                  }}>
                    <option value="1">1 — Single Carrier</option>
                    <option value="2">2 — Dual Carrier (CA)</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="Channel bandwidth per carrier, in MHz. This must fit entirely within your CBRS SAS grant's frequency range — a wider request than your grant allows causes the SAS to reject or shrink the grant at the next heartbeat, silently reducing your actual on-air bandwidth. 20 MHz is the common choice for CBRS Band 48 when the grant supports it; use a narrower value only if your SAS grant, spectrum availability, or coexistence with neighboring CBSDs requires it.">
                    <span className="nms-label">Bandwidth (MHz)</span>
                  </LabelWithTooltip>
                  <select aria-label="Bandwidth (MHz)" className="nms-input" value={form.bandwidth} onChange={e => set({ bandwidth: e.target.value })}>
                    <option value="5">5 MHz</option>
                    <option value="10">10 MHz</option>
                    <option value="15">15 MHz</option>
                    <option value="20">20 MHz</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="Timing synchronization source for the cell's LTE frame clock. FREE_RUNNING uses the radio's own internal oscillator — no external timing reference needed, works standalone, but drifts slowly over time (fine for a single isolated cell, but multiple cells syncing independently can drift apart enough to cause inter-cell interference). GPS locks to satellite timing — the recommended choice whenever the radio has a GPS antenna with sky visibility, since it also satisfies CBRS SAS location-reporting requirements. PTP (IEEE 1588) syncs over the network from a PTP grandmaster clock — only useful if your transport network actually runs a PTP service; picking it without one leaves the radio unsynced.">
                    <span className="nms-label">Sync Source</span>
                  </LabelWithTooltip>
                  <select aria-label="Sync Source" className="nms-input" value={form.syncSource} onChange={e => set({ syncSource: e.target.value })}>
                    <option value="FREE_RUNNING">FREE_RUNNING</option>
                    <option value="GPS">GPS</option>
                    <option value="PTP">PTP (1588)</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="LTE frequency band number for carrier 1. Band 48 = CBRS (3550–3700 MHz, the band this radio and its SAS grant are certified for). Changing this to anything else is not meaningful for this hardware — it's exposed as a field because it's a real TR-069 parameter, not because other bands are supported.">
                    <span className="nms-label">Freq Band (C1)</span>
                  </LabelWithTooltip>
                  <input aria-label="Freq Band (C1)" className="nms-input font-mono" placeholder="48" value={form.freqBand1} onChange={e => set({ freqBand1: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="LTE frequency band number for carrier 2 — only relevant when Carrier Aggregation is enabled (Carrier Number = 2). Should match Freq Band (C1); this radio's CA implementation combines two Band 48 carriers, not carriers from two different bands.">
                    <span className="nms-label">Freq Band (C2)</span>
                  </LabelWithTooltip>
                  <input aria-label="Freq Band (C2)" className="nms-input font-mono" placeholder="48" value={form.freqBand2} onChange={e => set({ freqBand2: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip={`E-UTRA Absolute Radio Frequency Channel Number for carrier 1 — determines the exact center frequency the cell transmits on. Must fall within ${EARFCN_MIN}–${EARFCN_MAX} (the Band 48/CBRS downlink EARFCN range) and, more importantly, within the actual frequency range your SAS grant covers — an EARFCN outside your grant's approved range will get the transmission shut down by SAS enforcement, not just rejected at config time. When Carrier Aggregation is on, changing this auto-suggests EARFCN (C2) at exactly C1 + 198 (the required CA channel spacing).`}>
                    <span className="nms-label">EARFCN (C1)</span>
                  </LabelWithTooltip>
                  <input aria-label="EARFCN (C1)"
                    className={clsx('nms-input font-mono', !earfcn1Valid && form.earfcn && 'border-red-500/60 focus:border-red-500')}
                    placeholder="56000"
                    value={form.earfcn}
                    onChange={e => handleEarfcn1Change(e.target.value)}
                  />
                </div>
                <div>
                  <LabelWithTooltip tooltip={`E-UTRA Absolute Radio Frequency Channel Number for carrier 2 — only used when Carrier Aggregation is on. Must be exactly ${CA_SPACING} channels away from EARFCN (C1) (auto-filled and locked while C1 is valid — the radio's CA implementation requires this specific spacing, not an arbitrary second frequency) and, like C1, must sit inside your SAS grant's approved frequency range.`}>
                    <span className="nms-label">EARFCN (C2) {form.caEnable && <span className="text-nms-text-dim font-normal">— auto C1+198</span>}</span>
                  </LabelWithTooltip>
                  <input
                    className={clsx('nms-input font-mono', form.caEnable && !caSpacingValid && earfcn2Valid && 'border-amber-500/60 focus:border-amber-500')}
                    placeholder="56198"
                    value={form.earfcn2}
                    onChange={e => set({ earfcn2: e.target.value })}
                    disabled={form.caEnable && earfcn1Valid}
                    title={form.caEnable ? `Must be C1 + ${CA_SPACING} = ${earfcn1Valid ? earfcn1Num + CA_SPACING : '?'}` : ''}
                  />
                </div>
                {earfcnError && (
                  <div className="col-span-2 flex items-center gap-2 text-xs text-red-400">
                    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                    {earfcnError}
                  </div>
                )}
                <div>
                  <LabelWithTooltip tooltip="28-bit E-UTRAN Cell Identity for carrier 1 — uniquely identifies this specific cell within the eNodeB, broadcast in SIB1 and used to build the global ECGI (PLMN + Cell Identity) that appears in every S1AP message and in Open5GS's own eNB/UE logs. Must be unique across every cell in this deployment — two cells sharing a Cell Identity will confuse handover and any per-cell troubleshooting (RAN Network page, packet captures) since both would report the same ECGI.">
                    <span className="nms-label">Cell Identity</span>
                  </LabelWithTooltip>
                  <input aria-label="Cell Identity" className="nms-input font-mono" placeholder="138777000" value={form.cellIdentity} onChange={e => set({ cellIdentity: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="Cell Identity for carrier 2 — only used when Carrier Aggregation is on. Per 3GPP, the high 20 bits of a CA cell pair's two Cell Identities must match (they represent the same physical eNodeB); only the low bits differ to distinguish the two carriers. This form defaults it to Cell Identity + 1, which satisfies that constraint automatically — only override it if you understand the bit-layout implications.">
                    <span className="nms-label">Cell Identity 2</span>
                  </LabelWithTooltip>
                  <input aria-label="Cell Identity 2" className="nms-input font-mono" placeholder="138777001" value={form.cellIdentity2} onChange={e => set({ cellIdentity2: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="Physical Cell Identity (0–503) for carrier 1 — identifies the cell at the radio layer via its synchronization signals, distinct from Cell Identity above (which is a core-network-facing ID). UEs use PCI to distinguish neighboring cells before they've even read SIB1. Must not collide with any neighboring cell's PCI on the same frequency (a PCI collision causes UEs near the boundary to intermittently fail measurement reports and handovers) — with only a handful of radios in this deployment, picking distinct values by hand is enough; no PCI planning tool is needed at this scale.">
                    <span className="nms-label">PCI (C1)</span>
                  </LabelWithTooltip>
                  <input aria-label="PCI (C1)" className="nms-input font-mono" placeholder="361" value={form.pci1} onChange={e => set({ pci1: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="Physical Cell Identity for carrier 2 — only used when Carrier Aggregation is on. Must be a distinct PCI from carrier 1's (they're two independent radio-layer cells, even though they share the high bits of their Cell Identity) and, like PCI (C1), must not collide with any neighboring cell.">
                    <span className="nms-label">PCI (C2)</span>
                  </LabelWithTooltip>
                  <input aria-label="PCI (C2)" className="nms-input font-mono" placeholder="362" value={form.pci2} onChange={e => set({ pci2: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="Transmit power per antenna, in dBm, applied to both carriers equally. Higher power extends coverage but must stay within both this radio's hardware maximum and whatever EIRP limit your active SAS grant allows for this Category (A/B) and Location (indoor/outdoor) — a value the SAS considers too high for your grant gets capped or the grant gets denied at the next heartbeat, not rejected up front by this form.">
                    <span className="nms-label">TX Power (dBm)</span>
                  </LabelWithTooltip>
                  <input aria-label="TX Power (dBm)" className="nms-input font-mono" placeholder="13" value={form.txPower} onChange={e => set({ txPower: e.target.value })} /></div>
              </div>
              <div className="flex flex-wrap gap-5 mt-3">
                <label className="flex items-center gap-2 cursor-pointer opacity-60">
                  <input type="checkbox" checked disabled className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent" />
                  <LabelWithTooltip tooltip="Device.Services.FAPService.1.FAPControl.LTE.AdminState — administratively enables the cell to actually transmit. This checkbox is locked on (disabled, always checked) because Push Config handles it automatically as the deliberate final step of the provisioning sequence, fired only after the radio has rebooted and reported back an inform following the reboot — setting AdminState before the reboot completes has no effect, since the parameter only takes hold cleanly once the radio has finished applying the rest of the pushed config.">
                    <span className="text-xs text-nms-text">Admin State</span>
                  </LabelWithTooltip>
                </label>
                <label className="flex items-center gap-2 cursor-pointer group">
                  <input type="checkbox" checked={form.caEnable} onChange={e => {
                    const v = e.target.checked;
                    set({
                      caEnable: v, carrierNumber: v ? '2' : '1',
                      earfcn2:       v ? (form.earfcn2 || String(parseInt(form.earfcn) + 198)) : '',
                      pci2:          v ? (form.pci2   || String(parseInt(form.pci1) + 1))     : '',
                      freqBand2:     v ? (form.freqBand2 || form.freqBand1)                   : '',
                      cellIdentity2: v ? (form.cellIdentity2 || String(parseInt(form.cellIdentity) + 1)) : '',
                    });
                  }}
                    className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                  <LabelWithTooltip tooltip="Enables LTE Carrier Aggregation — combines two Band 48 carriers into one wider effective channel for higher throughput. Toggling this is the same setting as the Carrier Number dropdown above (linked together); turning it on auto-fills the C2 frequency/PCI/Cell-Identity fields from sensible defaults derived from C1. Requires two valid, correctly-spaced SAS grants (one per carrier) — CA won't help if the SAS only grants one carrier's worth of spectrum.">
                    <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">Carrier Aggregation</span>
                  </LabelWithTooltip>
                </label>
                <label className="flex items-center gap-2 cursor-pointer group">
                  <input type="checkbox" checked={form.enable256QAM} onChange={e => set({ enable256QAM: e.target.checked })}
                    className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                  <LabelWithTooltip tooltip="Sets PDSCH.X_000E8F_Enable256QAM — enables 256-QAM downlink modulation, a higher-order modulation scheme that packs more bits per symbol than the default 64-QAM, increasing peak downlink throughput. Only actually helps UEs whose modem supports 256-QAM in this band/category (most modern LTE/LTE-A phones do) and that have good enough signal quality (SINR) to sustain it — under weaker signal conditions the radio automatically falls back to a lower-order modulation regardless of this setting, so enabling it never hurts a UE that can't use it, it simply won't help.">
                    <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">256QAM DL</span>
                  </LabelWithTooltip>
                </label>
              </div>
            </div>

            {/* Location & SAS */}
            <div>
              <p className="text-xs font-semibold text-nms-text mb-2 flex items-center gap-2">
                <MapPin className="w-3.5 h-3.5 text-nms-accent" />
                Location &amp; SAS
              </p>

              {/* Row 1 — SAS mode fields */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div>
                  <LabelWithTooltip tooltip="How this radio's sasd client talks to the Spectrum Access System. Direct SAS: the radio connects straight to the SAS server URL below over HTTPS (CBRS SAS protocol, WInnForum TS-0016). Domain Proxy: the radio instead routes CBRS signaling through a Domain Proxy that aggregates multiple CBSDs behind one SAS registration — only use this if you're actually running a Domain Proxy in front of this deployment's SAS server; SASBench, the SAS this deployment runs, expects Direct SAS connections.">
                    <span className="nms-label">Method</span>
                  </LabelWithTooltip>
                  <select aria-label="Method" className="nms-input" value={form.sasMethod} onChange={e => set({ sasMethod: e.target.value })}>
                    <option value="0">0 — Direct SAS</option>
                    <option value="1">1 — Domain Proxy</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="Single-Step: the radio self-registers with SAS in one automated Registration Request — no installer certification step required. Correct for Category A (indoor/low-power) deployments. Multi-Step (sets CPIInstallParamSuppliedEnable): registration includes a separate CPI-signed installation-parameters step, required by FCC Part 96 rules for Category B (outdoor/high-power) installs where a Certified Professional Installer must attest to the antenna's height and location.">
                    <span className="nms-label">Installation Method</span>
                  </LabelWithTooltip>
                  <select aria-label="Installation Method" className="nms-input" value={form.sasInstallMethod} onChange={e => set({ sasInstallMethod: e.target.value })}>
                    <option value="0">Single-Step</option>
                    <option value="1">Multi-Step</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="FCC CBRS device category, which sets the maximum EIRP the SAS will grant. Category A: indoor or low-power outdoor use, lower power ceiling, simpler Single-Step registration, no CPI required. Category B: higher-power outdoor deployments, requires CPI Required to be checked and Installation Method set to Multi-Step per FCC Part 96 — picking B without those satisfied will get the grant rejected by the SAS.">
                    <span className="nms-label">Category</span>
                  </LabelWithTooltip>
                  <select aria-label="Category" className="nms-input" value={form.sasCategory} onChange={e => set({ sasCategory: e.target.value })}>
                    <option value="A">A — Indoor / low power</option>
                    <option value="B">B — Outdoor / high power</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="CBRS channel type requested from SAS. GAA (General Authorized Access) is unlicensed, best-effort shared spectrum — the correct choice for essentially every deployment that hasn't separately won a PAL license auction. PAL (Priority Access License) is licensed, protected spectrum tied to a specific census tract that must actually be won/held for that area — selecting PAL without a real PAL license for this location will simply fail SAS grant approval.">
                    <span className="nms-label">Channel Type</span>
                  </LabelWithTooltip>
                  <select aria-label="Channel Type" className="nms-input" value={form.sasChannelType} onChange={e => set({ sasChannelType: e.target.value })}>
                    <option value="GAA">GAA</option>
                    <option value="PAL">PAL</option>
                  </select></div>
              </div>

              {/* Row 1b — Grant Method */}
              <div className="mt-3">
                <div className="max-w-xs">
                  <LabelWithTooltip tooltip="BY_CARRIER: sasd requests one grant per carrier and maps its full bandwidth to that grant — simple 1:1 mapping, works with any CBRS SAS. BY_BLOCKS: carrier follows the raw low/high frequency edges returned by the SAS grant — use when the SAS is doing precise spectrum coordination.">
                    Grant Method
                  </LabelWithTooltip>
                  <select aria-label="Grant Method" className="nms-input" value={form.sasGrantMethod} onChange={e => set({ sasGrantMethod: e.target.value })}>
                    <option value="FREQ_GRANT_BY_CARRIER">BY_CARRIER — one SAS grant per carrier (recommended)</option>
                    <option value="FREQ_GRANT_BY_BLOCKS">BY_BLOCKS — carrier follows raw SAS frequency block edges</option>
                  </select>
                </div>
              </div>

              {/* Row 2 — Location fields */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3">
                <div>
                  <LabelWithTooltip tooltip="Physical installation environment reported to SAS. Indoor installations get a lower maximum EIRP under CBRS rules (less potential for interference beyond the building), Outdoor gets a higher ceiling but demands more accurate location reporting. This must reflect where the radio is physically mounted — the SAS uses it directly when computing the EIRP limit for your grant.">
                    <span className="nms-label">Location</span>
                  </LabelWithTooltip>
                  <select aria-label="Location" className="nms-input" value={form.sasLocation} onChange={e => set({ sasLocation: e.target.value })}>
                    <option value="indoor">Indoor</option>
                    <option value="outdoor">Outdoor</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="How the radio determined the coordinates it reports to SAS. Manual: you (or 'Use My Location' below) provide fixed lat/long. GPS (HighAccuracyLocationEnable): the radio uses its own onboard GPS receiver for higher-accuracy positioning, which SAS rules require for Category B/outdoor installs — pick GPS whenever the radio actually has a GPS antenna with sky visibility, since it's more authoritative than a manually-entered value.">
                    <span className="nms-label">Location Source</span>
                  </LabelWithTooltip>
                  <select aria-label="Location Source" className="nms-input" value={form.sasLocationSource} onChange={e => set({ sasLocationSource: e.target.value })}>
                    <option value="0">Manual</option>
                    <option value="1">GPS</option>
                  </select></div>
                <div>
                  <LabelWithTooltip tooltip="Reference datum for the antenna height value sent to SAS as part of the installation parameters. AGL (Above Ground Level) measures from the ground directly beneath the antenna — the more common choice, and what most site surveys report. AMSL (Above Mean Sea Level) measures from sea level instead — only use this if your height figure was actually surveyed against mean sea level (e.g. from certain GPS/geodesic tools), otherwise SAS will compute the wrong effective height and can mis-grant your EIRP.">
                    <span className="nms-label">Height Type</span>
                  </LabelWithTooltip>
                  <select aria-label="Height Type" className="nms-input" value={form.sasHeightType} onChange={e => set({ sasHeightType: e.target.value })}>
                    <option value="AGL">AGL (Above Ground Level)</option>
                    <option value="AMSL">AMSL (Above Mean Sea Level)</option>
                  </select></div>
                <div className="flex items-end">
                  <button onClick={useMyLocation} disabled={locating}
                    className="nms-btn border border-nms-accent/30 hover:border-nms-accent/60 text-nms-accent text-xs flex items-center gap-2 w-full justify-center">
                    <Locate className={clsx('w-3.5 h-3.5', locating && 'animate-spin')} />
                    {locating ? 'Locating…' : 'Use My Location'}
                  </button>
                </div>
              </div>

              {/* Row 3 — Lat/Long */}
              <div className="grid grid-cols-2 gap-3 mt-3">
                <div>
                  <LabelWithTooltip tooltip="Site latitude in plain decimal degrees (e.g. 43.375246). This form converts it to the microdegree integer format (× 1,000,000) the radio's TR-069 parameters actually use when you push config, so you never have to do that math by hand. Feeds directly into the SAS grant request — an inaccurate coordinate can cause SAS to compute the wrong interference/EIRP envelope for this site.">
                    <span className="nms-label">Latitude (decimal degrees)</span>
                  </LabelWithTooltip>
                  <input aria-label="Latitude (decimal degrees)" className="nms-input font-mono" placeholder="43.375246" value={form.latitude} onChange={e => set({ latitude: e.target.value })} /></div>
                <div>
                  <LabelWithTooltip tooltip="Site longitude in plain decimal degrees (e.g. -72.180291, negative = West). Same microdegree auto-conversion as Latitude applies on push. Click 'Use My Location' to fill both fields from your browser's geolocation (falls back to IP-based geolocation if the browser blocks GPS, e.g. over plain HTTP).">
                    <span className="nms-label">Longitude (decimal degrees)</span>
                  </LabelWithTooltip>
                  <input aria-label="Longitude (decimal degrees)" className="nms-input font-mono" placeholder="-72.180291" value={form.longitude} onChange={e => set({ longitude: e.target.value })} /></div>
              </div>
              <p className="text-xs text-nms-text-dim mt-1">Decimal degrees — converted to microdegrees automatically on push.</p>

              {/* Row 4 — User ID + Server URL + ICG Group ID */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
                <div>
                  <LabelWithTooltip tooltip="UserContactInformation sent to SAS as this CBSD's registered user/contact identifier — the SAS uses it to group grants under one logical operator/user rather than as a literal email or phone number. Defaults to the Cell Identity so every radio in this deployment registers under a distinct, traceable ID; change it only if you need multiple radios to share one SAS-side user grouping.">
                    <span className="nms-label">SAS User ID <span className="text-nms-text-dim font-normal">(UserContactInformation)</span></span>
                  </LabelWithTooltip>
                  <input aria-label="SAS User ID (UserContactInformation)" className="nms-input font-mono" value={form.sasUserId} onChange={e => set({ sasUserId: e.target.value })} placeholder="256000" />
                </div>
                <div>
                  <LabelWithTooltip tooltip="Full HTTPS URL of the CBRS SAS server this radio registers with, including the API version path (e.g. /sas/v1.2). Defaults to this deployment's own built-in SAS server on port 8443. Must be reachable from the radio's network — if the radio is behind SecGW/IPsec, confirm the tunnel's traffic selectors actually permit reaching this address, or SAS registration will silently never complete even though every other setting is correct.">
                    <span className="nms-label">SAS Server URL</span>
                  </LabelWithTooltip>
                  <input aria-label="SAS Server URL" className="nms-input font-mono text-xs" value={form.sasServerUrl} onChange={e => set({ sasServerUrl: e.target.value })} placeholder="https://172.16.0.168:8443/sas/v1.2" />
                </div>
              </div>
              <div className="mt-3">
                <LabelWithTooltip tooltip="ICGGroupId — an optional Interference Coordination Group name sent to SAS. Radios sharing the same ICG Group ID are treated by SAS as belonging to the same operator/site cluster for interference-coordination purposes when it grants nearby spectrum. Leave blank unless you specifically need multiple radios in this deployment to be SAS-coordinated as one group (e.g. co-located cells that must not be granted overlapping frequencies).">
                  <span className="nms-label">ICG Group ID <span className="text-nms-text-dim font-normal">(ICGGroupId — interference coordination group name sent to SAS)</span></span>
                </LabelWithTooltip>
                <input aria-label="ICG Group ID" className="nms-input font-mono" value={form.sasIcgGroupId} onChange={e => set({ sasIcgGroupId: e.target.value })} placeholder="Leave blank for no group" />
              </div>

              {/* Row 5 — Checkboxes */}
              <div className="flex flex-wrap gap-5 mt-3">
                <label className="flex items-center gap-2 cursor-pointer group">
                  <input type="checkbox" checked={form.sasManufacturerPrefix} onChange={e => set({ sasManufacturerPrefix: e.target.checked })}
                    className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                  <LabelWithTooltip tooltip="Prepends the literal string 'Sercomm-' to the radio's hardware serial number before sending it to SAS as the CBSD serial identifier. Leave this checked unless your SAS operator has told you they expect the raw, unprefixed serial — some SAS deployments key device registration off this exact prefixed format for Sercomm-manufactured CBSDs.">
                    <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">
                      Manufacturer Prefix <span className="text-nms-text-dim">(prepend &quot;Sercomm-&quot; to serial)</span>
                    </span>
                  </LabelWithTooltip>
                </label>
                <label className="flex items-center gap-2 cursor-pointer group">
                  <input type="checkbox" checked={form.sasCpiEnable} onChange={e => set({ sasCpiEnable: e.target.checked })}
                    className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                  <LabelWithTooltip tooltip="Whether SAS registration includes a CPI (Certified Professional Installer)-signed installation-parameters payload. FCC Part 96 requires this for Category B (outdoor/high-power) installs — check this and set Installation Method to Multi-Step together; leaving this unchecked for a Category B radio will get the grant rejected by the SAS. Not required for Category A.">
                    <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">
                      CPI Required <span className="text-nms-text-dim">(Cat B outdoor only)</span>
                    </span>
                  </LabelWithTooltip>
                </label>
                <label className="flex items-center gap-2 cursor-pointer group">
                  <input type="checkbox" checked={form.sasPeerCertVerify} onChange={e => set({ sasPeerCertVerify: e.target.checked })}
                    className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                  <LabelWithTooltip tooltip="Whether the radio's SAS client validates the SAS server's TLS certificate against a trusted CA chain. Disable this when pointing at this deployment's own SASBench, which presents a certificate from its own lab PKI — leaving verification on against an untrusted CA makes every SAS request fail TLS validation and the radio never gets a grant. To keep it on instead, install SASBench's CA on the radio (SASBench → Certificates, or GET /api/v1/trust-bundle). Enable it only if pointed at a real, publicly-trusted SAS provider.">
                    <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">
                      Verify SAS Cert <span className="text-nms-text-dim">(disable for self-signed)</span>
                    </span>
                  </LabelWithTooltip>
                </label>
                <label className="flex items-center gap-2 cursor-pointer group">
                  <input type="checkbox" checked={form.sasEnable} onChange={e => set({ sasEnable: e.target.checked })}
                    className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                  <LabelWithTooltip tooltip="Master switch for Spectrum Access System integration on this radio. Must be enabled for CBRS Band 48 operation — without an active SAS grant, the radio is not federally authorized to transmit on this spectrum and will refuse to bring RF up regardless of other config. Disable only for lab/private CBRS testing where no real over-the-air SAS coordination is required.">
                    <span className="text-xs text-nms-text group-hover:text-nms-accent transition-colors">
                      Enable SAS
                    </span>
                  </LabelWithTooltip>
                </label>
              </div>
            </div>

            {/* Auto-set info */}
            <div className="text-xs text-nms-text-dim bg-nms-surface rounded px-3 py-2 border border-nms-border">
              <span className="font-semibold text-nms-text">Auto-set on push: </span>
              S1 port 36412 · TDD SubFrame 2 · SpecialSubframe 7 · GPS scan on boot ·
              PerfMgmt enabled · Tunnel IPv4 · Periodic inform 5s · FCC ID P27-SCE4255W ·
              UserIDSelectMethod=0 (Manual) · AdminState (after reboot)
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
              <button onClick={handleReboot} disabled={rebooting}
                className="nms-btn border border-amber-500/40 text-amber-400 hover:bg-amber-500/10 flex items-center gap-2 text-sm disabled:opacity-50 disabled:cursor-not-allowed">
                <RotateCw className={clsx('w-4 h-4', rebooting && 'animate-spin')} />
                {rebooting ? 'Rebooting…' : 'Reboot'}
              </button>
              <div className="flex-1" />
              <button onClick={handlePushConfig} disabled={previewLoading} className="nms-btn-primary flex items-center gap-2">
                {previewLoading
                  ? <><RefreshCw className="w-4 h-4 animate-spin" />Building preview…</>
                  : <><Send className="w-4 h-4" />Push Config via ACS</>
                }
              </button>
            </div>

          </div>
        )}
      </div>
    </>
  );
};

// ─── Main tab ──────────────────────────────────────────────────────────────────
export function FemtoConfigTab() {
  const [radios, setRadios]         = useState<SercommRadio[]>([]);
  const [loading, setLoading]       = useState(true);
  const [error, setError]           = useState<string | null>(null);
  const [globalBusy, setGlobalBusy] = useState(false);
  const [mmeIpDefault, setMmeIpDefault] = useState('');
  const [radioTags, setRadioTags]   = useState<Record<string, string>>({});
  // Device Identity — shared card above radio list
  const [mac, setMac]                           = useState('');
  const [derivedRootPass, setDerivedRootPass]   = useState('');
  const [derivedWebuiPass, setDerivedWebuiPass] = useState('');
  const [showDerivedPasses, setShowDerivedPasses] = useState(false);
  const [showWebUIModal, setShowWebUIModal]       = useState(false);
  const [showCwmpModal, setShowCwmpModal]         = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const fetchInterfaceStatus = useTopologyStore(s => s.fetchInterfaceStatus);

  const fetchDevices = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const devices = await genieacsApi.getSercommDevices();
      setRadios(devices);
    } catch (err: any) {
      if (!silent) setError(err?.response?.data?.error ?? err?.message ?? 'Failed to reach GenieACS NBI');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const handleMacChange = async (value: string) => {
    setMac(value);
    setDerivedRootPass('');
    setDerivedWebuiPass('');
    const creds = await fetchDerivedCredentials(value);
    if (creds) { setDerivedRootPass(creds.rootPass); setDerivedWebuiPass(creds.webuiPass); }
  };

  const handleRebootAll = async () => {
    if (!confirm(`Reboot ALL ${radios.length} radio(s)?\n\nAll radios will be unreachable for ~2 minutes.`)) return;
    setGlobalBusy(true);
    try {
      const results = await Promise.allSettled(radios.map(r => genieacsApi.reboot(r.id)));
      const failed  = results.filter(r => r.status === 'rejected').length;
      if (failed === 0) toast.success(`All ${radios.length} radios queued for reboot.`);
      else toast.error(`${failed} reboot(s) failed.`);
    } catch (err: any) {
      toast.error(`Reboot all failed: ${err?.message}`);
    } finally { setGlobalBusy(false); }
  };

  const handleRfAll = async (enable: boolean) => {
    const warn = enable ? '' : '\n\n⚠️ This will kill all active cells immediately.';
    if (!confirm(`${enable ? 'Enable' : 'Disable'} RF on ALL ${radios.length} radio(s)?${warn}`)) return;
    setGlobalBusy(true);
    try {
      const r = await genieacsApi.setRfSercommAll(enable);
      toast.success(`RF ${enable ? 'enabled' : 'disabled'} on ${r.affected} radio(s).`);
      setTimeout(() => fetchDevices(true), 5000);
    } catch (err: any) {
      toast.error(`RF all failed: ${err?.message}`);
    } finally { setGlobalBusy(false); }
  };

  useEffect(() => {
    configApi.getAll().then(configs => {
      const ip = firstAddress(configs.mme?.mme?.s1ap?.server?.[0]?.address);
      if (ip) setMmeIpDefault(ip);
    }).catch(() => {});
    radioTagsApi.getAll().then(setRadioTags).catch(() => {});
  }, []);

  useEffect(() => {
    fetchDevices();
    fetchInterfaceStatus();
    pollRef.current = setInterval(() => { fetchDevices(true); fetchInterfaceStatus(); }, POLL_INTERVAL_MS);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [fetchDevices, fetchInterfaceStatus]);

  return (
    <div className="space-y-4">
      {showCwmpModal && (
        <CwmpScreenshotsModal
          acsUrl={`http://${window.location.hostname}:7547`}
          onClose={() => setShowCwmpModal(false)}
        />
      )}

      {showWebUIModal && (
        <SercommWebUIModal
          ip=""
          mac={mac}
          rootPass={derivedRootPass}
          webuiPass={derivedWebuiPass}
          onClose={() => setShowWebUIModal(false)}
        />
      )}

      {/* Beta warning */}
      <div className="flex items-start gap-3 px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/40">
        <AlertCircle className="w-5 h-5 text-red-400 mt-0.5 flex-shrink-0" />
        <div>
          <p className="text-sm font-semibold text-red-400">⚠️ Beta / Under Construction</p>
          <p className="text-xs text-red-300/80 mt-0.5">
            Tested on Sercomm SCE4255W / FreedomFi running stock firmware only —
            other models or firmware versions may not work correctly.
          </p>
        </div>
      </div>

      {/* Description */}
      <div className="nms-card border-nms-accent/30 bg-nms-accent/5">
        <div className="flex items-start gap-3">
          <Radio className="w-5 h-5 text-nms-accent mt-0.5 flex-shrink-0" />
          <div className="w-full">
            <h3 className="text-sm font-semibold text-nms-text mb-1">Sercomm / FreedomFi CBRS eNodeB Provisioning via GenieACS</h3>
            <p className="text-xs text-nms-text-dim leading-relaxed mb-3">
              Provision <span className="text-nms-text font-medium">FreedomFi</span>,{' '}
              <span className="text-nms-text font-medium">Moso Labs</span>, and{' '}
              <span className="text-nms-text font-medium">Sercomm SCE4255W</span> CBRS small cells
              via GenieACS TR-069. Point the radio at this ACS, then select it from the list below and click Push Config.
            </p>

            {/* ACS URL */}
            <div className="bg-nms-bg border border-nms-border rounded-md px-3 py-2.5 mb-4">
              <p className="text-xs font-medium text-nms-text mb-1">ACS URL</p>
              <p className="font-mono text-sm text-nms-accent select-all">
                {`http://${window.location.hostname}:7547`}
              </p>
            </div>

            {/* Two-column setup instructions */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">

              {/* Method 1 — SSH */}
              <div className="bg-nms-bg border border-nms-border rounded-md px-3 py-3 space-y-2">
                <p className="text-xs font-semibold text-nms-text flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5 text-nms-accent" />
                  Method 1 — SSH (no WebUI needed)
                </p>
                <p className="text-xs text-nms-text-dim">SSH as root and run these commands:</p>
                <div className="space-y-1 font-mono text-xs">
                  {[
                    `femto_cli sset Device.ManagementServer.URL="http://${window.location.hostname}:7547"`,
                    'femto_cli sset Device.ManagementServer.EnableCWMP="1"',
                    'femto_cli sset Device.ManagementServer.PeriodicInformEnable="1"',
                    'femto_cli sset Device.ManagementServer.PeriodicInformInterval="3600"',
                    'femto_cli fsave',
                    'reboot',
                  ].map((cmd, i) => (
                    <div key={i} className="flex items-center gap-1 bg-nms-surface rounded px-2 py-1">
                      <span className="flex-1 text-nms-accent break-all">{cmd}</span>
                      <CopyBtn text={cmd} />
                    </div>
                  ))}
                </div>
                <p className="text-xs text-nms-text-dim pt-1">
                  Need the root password?{' '}
                  <button onClick={() => setShowWebUIModal(true)} className="text-nms-accent hover:text-nms-accent/80 underline underline-offset-2">
                    Generate from MAC address
                  </button>
                </p>
              </div>

              {/* Method 2 — WebUI */}
              <div className="bg-nms-bg border border-nms-border rounded-md px-3 py-3 space-y-2">
                <p className="text-xs font-semibold text-nms-text flex items-center gap-1.5">
                  <Wifi className="w-3.5 h-3.5 text-nms-accent" />
                  Method 2 — WebUI
                </p>
                <p className="text-xs text-nms-text-dim">Log into the radio WebUI and navigate to:</p>
                <div className="space-y-1 text-xs">
                  <div className="bg-nms-surface rounded px-2 py-1 text-nms-text">
                    Management → TR-069 / ACS
                  </div>
                  <div className="text-nms-text-dim pt-1 space-y-0.5">
                    <p>• <span className="text-nms-text">ACS URL</span> → paste the URL above</p>
                    <p>• <span className="text-nms-text">Enable CWMP</span> → checked</p>
                    <p>• <span className="text-nms-text">Periodic Inform</span> → checked</p>
                    <p>• <span className="text-nms-text">Periodic Inform Interval</span> → 5</p>
                    <p>• Save and reboot</p>
                  </div>
                </div>
                <p className="text-xs text-nms-text-dim pt-1">
                  WebUI not enabled?{' '}
                  <button onClick={() => setShowWebUIModal(true)} className="text-nms-accent hover:text-nms-accent/80 underline underline-offset-2">
                    How to enable it
                  </button>
                </p>
                <p className="text-xs text-nms-text-dim">
                  <button onClick={() => setShowCwmpModal(true)} className="text-nms-accent hover:text-nms-accent/80 underline underline-offset-2 flex items-center gap-1">
                    <Monitor className="w-3 h-3" />
                    View WebUI screenshots
                  </button>
                </p>
              </div>

            </div>
          </div>
        </div>
      </div>

      {/* ── Device Identity ── above radio list */}
      <div className="nms-card">
        <p className="text-xs font-semibold text-nms-text mb-3 flex items-center gap-2">
          <Server className="w-3.5 h-3.5 text-nms-accent" />
          Device Identity
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <LabelWithTooltip tooltip="MAC address of the physical small cell, printed on its label or visible in its DHCP lease. This backend derives the device's root SSH password and Debug WebUI password from this MAC using the same calc_f2 algorithm Sercomm/FreedomFi's factory tooling uses — so entering it here recovers credentials for a device you never set a password on yourself. Accepts any common separator format (colons, dashes, or none); leave blank if you don't need SSH/WebUI access and only intend to provision via TR-069.">
              <span className="nms-label">MAC Address</span>
            </LabelWithTooltip>
            <input aria-label="MAC Address"
              className="nms-input font-mono"
              value={mac}
              onChange={e => handleMacChange(e.target.value)}
              placeholder="3C:62:F0:AA:AA:AA"
            />
            <p className="text-xs text-nms-text-dim mt-1">Enter MAC to generate SSH / WebUI credentials</p>
          </div>
          {(derivedRootPass || derivedWebuiPass) ? (
            <div className="bg-nms-accent/5 border border-nms-accent/20 rounded-lg px-3 py-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-nms-text">Generated Credentials</p>
                <div className="flex items-center gap-2">
                  <button onClick={() => setShowDerivedPasses(v => !v)}
                    className="text-xs text-nms-text-dim hover:text-nms-accent flex items-center gap-1">
                    {showDerivedPasses ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    {showDerivedPasses ? 'Hide' : 'Show'}
                  </button>
                  <button onClick={() => setShowWebUIModal(true)}
                    className="text-xs text-nms-accent hover:text-nms-accent/80 flex items-center gap-1">
                    <HelpCircle className="w-3 h-3" />
                    Enable WebUI
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <p className="text-xs text-nms-text-dim">Root SSH</p>
                  <div className="flex items-center gap-1 mt-0.5">
                    <p className="font-mono text-xs text-nms-text flex-1 truncate">
                      {showDerivedPasses ? derivedRootPass : '•'.repeat(derivedRootPass.length)}
                    </p>
                    {showDerivedPasses && <CopyBtn text={derivedRootPass} />}
                  </div>
                </div>
                <div>
                  <p className="text-xs text-nms-text-dim">Debug WebUI</p>
                  <div className="flex items-center gap-1 mt-0.5">
                    <p className="font-mono text-xs text-nms-text flex-1 truncate">
                      {showDerivedPasses ? derivedWebuiPass : '•'.repeat(derivedWebuiPass.length)}
                    </p>
                    {showDerivedPasses && <CopyBtn text={derivedWebuiPass} />}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-center">
              <button onClick={() => setShowWebUIModal(true)}
                className="text-xs text-nms-accent hover:text-nms-accent/80 flex items-center gap-1">
                <HelpCircle className="w-3 h-3" />
                How to enable the WebUI
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ── Header + action buttons ── */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-base font-semibold text-nms-text flex items-center gap-2">
            <Radio className="w-4 h-4 text-nms-accent" />
            Connected Radios
            {radios.length > 0 && (
              <span className="text-xs text-nms-text-dim font-normal">({radios.length})</span>
            )}
          </h2>
          <p className="text-xs text-nms-text-dim mt-0.5">Status refreshes every 30s · click a row to edit · <span className="text-amber-400">auto-refresh pauses while a card is open</span></p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <a
            href={`http://${window.location.hostname}:7000`}
            target="_blank" rel="noopener noreferrer"
            className="nms-btn border border-nms-border text-nms-text-dim hover:text-nms-text hover:bg-nms-surface-2 flex items-center gap-2 text-sm"
          >
            <ExternalLink className="w-4 h-4" />
            GenieACS UI
          </a>
          <button onClick={() => fetchDevices()} disabled={loading}
            className="nms-btn border border-nms-border text-nms-text-dim hover:text-nms-text hover:bg-nms-surface-2 flex items-center gap-2 text-sm">
            <RefreshCw className={clsx('w-4 h-4', loading && 'animate-spin')} />
            Refresh
          </button>
          <button onClick={() => handleRfAll(false)} disabled={globalBusy || radios.length === 0}
            className="nms-btn border border-red-500/40 text-red-400 hover:bg-red-500/10 flex items-center gap-2 text-sm">
            <WifiOff className="w-4 h-4" />
            RF Off — All
          </button>
          <button onClick={() => handleRfAll(true)} disabled={globalBusy || radios.length === 0}
            className="nms-btn border border-green-500/40 text-green-400 hover:bg-green-500/10 flex items-center gap-2 text-sm">
            <Wifi className="w-4 h-4" />
            RF On — All
          </button>
          <button onClick={handleRebootAll} disabled={globalBusy || radios.length === 0}
            className="nms-btn border border-amber-500/40 text-amber-400 hover:bg-amber-500/10 flex items-center gap-2 text-sm">
            <RotateCw className={clsx('w-4 h-4', globalBusy && 'animate-spin')} />
            Reboot All
          </button>
        </div>
      </div>

      {/* Status dot legend */}
      <div className="flex items-center gap-4 text-xs text-nms-text-dim">
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-green-400 inline-block" /> RF On</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-amber-400 inline-block" /> RF Off (radio up)</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-red-500 inline-block" /> Offline</span>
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
          <p className="text-sm">No Sercomm/FreedomFi radios found in GenieACS</p>
          <p className="text-xs mt-1 opacity-60">Point a radio at ACS port 7547 to get started</p>
        </div>
      )}

      {/* Radio list */}
      {!loading && !error && radios.length > 0 && (
        <div className="space-y-2">
          {radios.map(radio => (
            <SercommRadioRow
              key={radio.id}
              radio={radio}
              mmeIpDefault={mmeIpDefault}
              onRefresh={() => fetchDevices(true)}
              nickname={radio.ip ? radioTags[radio.ip] : undefined}
            />
          ))}
        </div>
      )}

      {/* Info box */}
      <div className="nms-card bg-amber-500/5 border-amber-500/20">
        <div className="flex items-start gap-3">
          <AlertCircle className="w-4 h-4 text-amber-400 mt-0.5 flex-shrink-0" />
          <div className="text-xs text-nms-text-dim space-y-1">
            <p><span className="font-semibold text-nms-text">Push Config via ACS</span> shows a preview of the exact GenieACS NBI API calls — you can edit the JSON before confirming.</p>
            <p>Sequence: setParameterValues (all params, queued) → reboot (explicit, wakes radio) → setParameterValues (AdminState = 1, fires on first inform after reboot). CA_Enable and Cell_Number only take effect after reboot via their _InUse shadow params.</p>
            <p>Enter the radio's MAC address above to generate SSH root and debug WebUI credentials automatically.</p>
          </div>
        </div>
      </div>
    </div>
  );
}
