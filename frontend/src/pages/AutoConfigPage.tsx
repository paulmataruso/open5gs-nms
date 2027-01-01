import { useState, useEffect } from 'react';
import { Settings, Zap, AlertCircle, FileText, List, Globe, Network, Route } from 'lucide-react';
import { FRR_INITIAL_TAB_KEY } from '../components/frr/routed-deployment-form';
import { autoConfigApi, AutoConfigInput, AutoConfigResult, PlmnConfig, configApi } from '../api';
import { DiffViewer } from '../components/DiffViewer';
import { PlmnInput } from '../components/config/PlmnInput';
import { LabelWithTooltip } from '../components/common/UniversalTooltipWrappers';
import { AUTO_CONFIG_TOOLTIPS } from '../data/tooltips';
import { PlmnMigrationTab } from '../components/autoconfig/PlmnMigrationTab';
import { IpPlanTab } from '../components/autoconfig/IpPlanTab';
import { ipPlanApi } from '../api/ip-plan';
import toast from 'react-hot-toast';
import { clsx } from 'clsx';
import { firstAddress, firstOf } from '../components/config/editors/address-field';

type Tab = 'open5gs' | 'ip-plan' | 'plmn-migration';

export const AutoConfigPage: React.FC<{ onNavigate?: (tab: string) => void }> = ({ onNavigate }) => {
  const [activeTab, setActiveTab] = useState<Tab>('open5gs');
  const [loading, setLoading] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [config, setConfig] = useState<AutoConfigInput>({
    applyPlmn: true,
    applyInterfaces: true,
    applyPfcp: true,
    applySessionPools: true,
    plmn4g: [{ mcc: '', mnc: '', mme_gid: 2, mme_code: 1, tac: 1 }],
    plmn5g: [{ mcc: '', mnc: '', tac: 1 }],
    s1mmeIP: '',
    s1mmeDev: '',
    sgwuGtpIP: '',
    amfNgapIP: '',
    amfNgapDev: '',
    upfGtpIP: '',
    smfPfcpIP: '',
    localUpfPfcpIP: '',
    localUpfOnly: true,
    localSgwuOnly: true,
    sgwcPfcpIP: '',
    remoteSgwus: [],
    sessionPools: [
      { subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: '', dev: '' },
      { subnet: '2001:db8:cafe::/48', gateway: '2001:db8:cafe::1', dnn: '', dev: '' },
    ],
    sessionPoolIPv4Subnet: '',
    sessionPoolIPv4Gateway: '',
    sessionPoolIPv6Subnet: '',
    sessionPoolIPv6Gateway: '',
    configureNAT: false,
    natInterface: 'ogstun',
  });

  const [previewData, setPreviewData] = useState<string[] | null>(null);
  const [previewDiffs, setPreviewDiffs] = useState<Record<string, string> | null>(null);
  const [viewMode, setViewMode] = useState<'summary' | 'yaml'>('summary');

  // Pre-fill any of these 6 fields that are STILL blank after the live-NF-
  // config load above (i.e. never configured) from the Static IP Plan tab —
  // same smart-default pattern as SecGWPage/VoWiFiPage/PstnGatewayPage/
  // GsmPage; never overwrites a real value already derived from the live
  // config. Runs once the primary load settles, not before (avoids racing
  // setConfig calls).
  useEffect(() => {
    if (initializing) return;
    ipPlanApi.list().then(({ entries }) => {
      const plan = Object.fromEntries(entries.filter(e => e.planned).map(e => [e.service, e.planned as string]));
      setConfig(c => ({
        ...c,
        s1mmeIP: c.s1mmeIP || plan['mme-s1mme'] || c.s1mmeIP,
        sgwuGtpIP: c.sgwuGtpIP || plan['sgwu-s1u'] || c.sgwuGtpIP,
        amfNgapIP: c.amfNgapIP || plan['amf-ngap'] || c.amfNgapIP,
        upfGtpIP: c.upfGtpIP || plan['upf-n3'] || c.upfGtpIP,
        smfPfcpIP: c.smfPfcpIP || plan['smf-pfcp'] || c.smfPfcpIP,
        localUpfPfcpIP: c.localUpfPfcpIP || plan['local-upf-pfcp'] || c.localUpfPfcpIP,
      }));
    }).catch(() => {});
  }, [initializing]);

  useEffect(() => {
    const loadCurrentConfigs = async () => {
      setInitializing(true);
      try {
        const configs = await configApi.getAll();
        const mmeConfig = configs.mme?.mme;
        const amfConfig = configs.amf?.amf;

        const mmeGummeis = mmeConfig?.gummei || [];
        const plmn4g: PlmnConfig[] = mmeGummeis.map((gummei) => {
          const plmnId = Array.isArray(gummei.plmn_id) ? gummei.plmn_id[0] : gummei.plmn_id;
          const tai = mmeConfig?.tai?.find((t) => {
            const taiPlmn = Array.isArray(t.plmn_id) ? t.plmn_id[0] : t.plmn_id;
            return taiPlmn?.mcc === plmnId?.mcc && taiPlmn?.mnc === plmnId?.mnc;
          });
          const tacValue = tai?.tac;
          const tac = Array.isArray(tacValue) ? tacValue[0] : tacValue;
          return { mcc: plmnId?.mcc || '999', mnc: plmnId?.mnc || '70', mme_gid: gummei.mme_gid || 2, mme_code: gummei.mme_code || 1, tac: tac || 1 };
        });

        const amfGuamis = amfConfig?.guami || [];
        const plmn5g: PlmnConfig[] = amfGuamis.map((guami) => {
          const plmnId = guami.plmn_id;
          const tai = amfConfig?.tai?.find((t) => t.plmn_id?.mcc === plmnId?.mcc && t.plmn_id?.mnc === plmnId?.mnc);
          return { mcc: plmnId?.mcc || '999', mnc: plmnId?.mnc || '70', tac: firstOf(tai?.tac) ?? 1 };
        });

        setConfig({
          applyPlmn: true,
          applyInterfaces: true,
          applyPfcp: true,
          applySessionPools: true,
          plmn4g: plmn4g.length > 0 ? plmn4g : [{ mcc: '999', mnc: '70', mme_gid: 2, mme_code: 1, tac: 1 }],
          plmn5g: plmn5g.length > 0 ? plmn5g : [{ mcc: '999', mnc: '70', tac: 1 }],
          s1mmeIP:  firstAddress(mmeConfig?.s1ap?.server?.[0]?.address),
          s1mmeDev: mmeConfig?.s1ap?.server?.[0]?.dev     || '',
          sgwuGtpIP: firstAddress(configs.sgwu?.sgwu?.gtpu?.server?.[0]?.address),
          amfNgapIP:  firstAddress(amfConfig?.ngap?.server?.[0]?.address),
          amfNgapDev: amfConfig?.ngap?.server?.[0]?.dev     || '',
          upfGtpIP: firstAddress(configs.upf?.upf?.gtpu?.server?.[0]?.address),
          smfPfcpIP: firstAddress(
            configs.smf?.smf?.pfcp?.server?.find((s) => !firstAddress(s.address).startsWith('127.'))?.address
            ?? configs.smf?.smf?.pfcp?.server?.[0]?.address,
          ),
          localUpfPfcpIP: firstAddress(configs.upf?.upf?.pfcp?.server?.[0]?.address),
          localUpfOnly: (() => {
            const smfUpfs = configs.smf?.smf?.pfcp?.client?.upf ?? [];
            const hasRemoteUpf = smfUpfs.some((u) => u.address && !firstAddress(u.address).startsWith('127.'));
            return !hasRemoteUpf;
          })(),
          localSgwuOnly: (() => {
            const sgwcSgwus = configs.sgwc?.sgwc?.pfcp?.client?.sgwu ?? [];
            const hasRemoteSgwu = sgwcSgwus.some((u) => u.address && !firstAddress(u.address).startsWith('127.'));
            return !hasRemoteSgwu;
          })(),
          sgwcPfcpIP: (() => {
            const servers = configs.sgwc?.sgwc?.pfcp?.server ?? [];
            return firstAddress(servers.find((s) => !firstAddress(s.address).startsWith('127.'))?.address);
          })(),
          remoteSgwus: (() => {
            const sgwcSgwus = configs.sgwc?.sgwc?.pfcp?.client?.sgwu ?? [];
            return sgwcSgwus
              .filter((u) => u.address && !firstAddress(u.address).startsWith('127.'))
              .map((u) => ({
                pfcpIP: firstAddress(u.address),
                gtpuIP: '',
                tac: u.tac ? (Array.isArray(u.tac) ? u.tac : [u.tac]) : [],
                label: '',
              }));
          })(),
          sessionPools: (() => {
            const upfSessions = configs.upf?.upf?.session || [];
            if (upfSessions.length > 0) return upfSessions.map((s) => ({ subnet: s.subnet || '', gateway: s.gateway || '', dnn: s.dnn || '', dev: s.dev || '' }));
            return [
              { subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: '', dev: '' },
              { subnet: '2001:db8:cafe::/48', gateway: '2001:db8:cafe::1', dnn: '', dev: '' },
            ];
          })(),
          sessionPoolIPv4Subnet: configs.upf?.upf?.session?.[0]?.subnet || '10.45.0.0/16',
          sessionPoolIPv4Gateway: configs.upf?.upf?.session?.[0]?.gateway || '10.45.0.1',
          sessionPoolIPv6Subnet: configs.upf?.upf?.session?.[1]?.subnet || '2001:db8:cafe::/48',
          sessionPoolIPv6Gateway: '2001:db8:cafe::1',
          configureNAT: false,
          natInterface: 'ogstun',
        });
      } catch (err) {
        console.error('Failed to load current configs:', err);
        toast.error('Failed to load current configuration values');
        setConfig({
          applyPlmn: true,
          applyInterfaces: true,
          applyPfcp: true,
          applySessionPools: true,
          plmn4g: [{ mcc: '999', mnc: '70', mme_gid: 2, mme_code: 1, tac: 1 }],
          plmn5g: [{ mcc: '999', mnc: '70', tac: 1 }],
          s1mmeIP: '', s1mmeDev: '', sgwuGtpIP: '', amfNgapIP: '', amfNgapDev: '', upfGtpIP: '',
          smfPfcpIP: '', localUpfPfcpIP: '', localUpfOnly: true,
          localSgwuOnly: true, sgwcPfcpIP: '', remoteSgwus: [],
          sessionPools: [
            { subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: '', dev: '' },
            { subnet: '2001:db8:cafe::/48', gateway: '2001:db8:cafe::1', dnn: '', dev: '' },
          ],
          sessionPoolIPv4Subnet: '10.45.0.0/16', sessionPoolIPv4Gateway: '10.45.0.1',
          sessionPoolIPv6Subnet: '2001:db8:cafe::/48', sessionPoolIPv6Gateway: '2001:db8:cafe::1',
          configureNAT: false, natInterface: 'ogstun',
        });
      } finally {
        setInitializing(false);
      }
    };
    loadCurrentConfigs();
  }, []);

  const handleApply = async () => {
    if (!config.applyPlmn && !config.applyInterfaces && !config.applyPfcp && !config.applySessionPools && !config.configureNAT) {
      toast.error('Nothing is selected to apply — check at least one card');
      return;
    }
    if (config.applyPlmn) {
      if (config.plmn4g.length === 0 || !config.plmn4g.every(p => p.mcc && p.mnc)) { toast.error('4G PLMN is required'); return; }
      if (config.plmn5g.length === 0 || !config.plmn5g.every(p => p.mcc && p.mnc)) { toast.error('5G PLMN is required'); return; }
    }
    if (config.applyInterfaces) {
      if (!config.s1mmeIP && !config.s1mmeDev) { toast.error('S1-MME: provide an IP address or interface name'); return; }
      if (!config.amfNgapIP && !config.amfNgapDev) { toast.error('NGAP: provide an IP address or interface name'); return; }
      if (!config.sgwuGtpIP || !config.upfGtpIP) { toast.error('SGW-U GTP-U and UPF GTP-U IP addresses are required'); return; }
    }
    if (!confirm('⚡ This will automatically configure Open5GS and restart the affected services.\n\nA backup will be created automatically.\n\nContinue?')) return;
    setLoading(true);
    try {
      const result = await autoConfigApi.apply(config);
      if (result.success) {
        toast.success(`✅ ${result.message}`, { duration: 6000 });
        setPreviewData(null);
        setPreviewDiffs(null);
      } else {
        toast.error(`❌ ${result.message}\n${result.errors?.join('\n') || ''}`, { duration: 15000 });
      }
    } catch (err) {
      // The backend returns HTTP 400 with a full AutoConfigResult body when
      // an apply is refused or a restart fails, and axios rejects on 4xx —
      // so without reading the error body the operator would only ever see
      // the generic message below, losing the list of NFs that stayed down.
      const body = (err as { response?: { data?: AutoConfigResult } })?.response?.data;
      if (body?.message) {
        toast.error(`❌ ${body.message}\n${body.errors?.join('\n') || ''}`, { duration: 15000 });
      } else {
        toast.error('Failed to apply auto-configuration');
      }
    }
    finally { setLoading(false); }
  };

  const handlePreview = async () => {
    setLoading(true);
    try {
      const changes: string[] = [];
      if (config.applyPlmn) {
        config.plmn4g.forEach((plmn, i) => changes.push(`✓ MME PLMN ${i + 1}: ${plmn.mcc}/${plmn.mnc}, GID: ${plmn.mme_gid}, Code: ${plmn.mme_code}, TAC: ${plmn.tac}`));
        config.plmn5g.forEach((plmn, i) => changes.push(`✓ AMF PLMN ${i + 1}: ${plmn.mcc}/${plmn.mnc}, TAC: ${plmn.tac}`));
      }
      if (config.applyInterfaces) {
        changes.push(`✓ MME: S1-MME (${config.s1mmeIP || config.s1mmeDev})`);
        changes.push(`✓ SGW-U: GTP-U (${config.sgwuGtpIP})`);
        changes.push(`✓ AMF: NGAP (${config.amfNgapIP || config.amfNgapDev})`);
        changes.push(`✓ UPF: GTP-U (${config.upfGtpIP})`);
      }
      if (config.applyPfcp) {
        if (config.smfPfcpIP) changes.push(`✓ SMF: PFCP server (${config.smfPfcpIP})`);
        if (config.localUpfPfcpIP) changes.push(`✓ Local UPF: PFCP server (${config.localUpfPfcpIP})`);
      }
      if (config.applySessionPools) {
        changes.push(`✓ UPF: IPv4 Pool (${config.sessionPoolIPv4Subnet} via ${config.sessionPoolIPv4Gateway})`);
        changes.push(`✓ UPF: IPv6 Pool (${config.sessionPoolIPv6Subnet} via ${config.sessionPoolIPv6Gateway})`);
      }
      if (changes.length === 0) changes.push('(nothing selected — check at least one card above)');
      setPreviewData(changes);
      const result = await autoConfigApi.preview(config);
      if (result.success) setPreviewDiffs(result.diffs);
      else toast.error(result.message || 'Failed to generate preview');
    } catch { toast.error('Failed to generate preview'); }
    finally { setLoading(false); }
  };

  if (initializing) {
    return (
      <div className="p-4 md:p-6 max-w-5xl mx-auto">
        <div className="flex items-center justify-center h-64 text-nms-text-dim">
          <div className="text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-nms-accent mx-auto mb-4"></div>
            <p>Loading current configuration...</p>
          </div>
        </div>
      </div>
    );
  }

  const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: 'open5gs',        label: 'Open5GS Auto Config', icon: <Settings className="w-4 h-4" /> },
    { id: 'ip-plan',        label: 'Static IP Plan',      icon: <Network className="w-4 h-4" /> },
    { id: 'plmn-migration', label: 'PLMN Migration',      icon: <Globe className="w-4 h-4" /> },
  ];

  return (
    <div className="p-4 space-y-4 md:p-6 md:space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold font-display text-nms-text">Auto Configuration</h1>
          <p className="text-sm text-nms-text-dim mt-1">Network auto-configuration and device provisioning</p>
        </div>
        {onNavigate && (
          <button
            type="button"
            onClick={() => { try { sessionStorage.setItem(FRR_INITIAL_TAB_KEY, 'routed'); } catch { /* storage unavailable */ } onNavigate('frr'); }}
            className="nms-btn-ghost text-sm flex items-center gap-2 border border-nms-border shrink-0"
            title="Build a routed (L3) host from one management interface and one service subnet — no flat stage"
          >
            <Route className="w-4 h-4" aria-hidden="true" /> New routed deployment
          </button>
        )}
      </div>

      {/* Tabs */}
      <div className="flex justify-center">
        <div className="flex gap-1 p-1 bg-nms-surface-2 rounded-lg border border-nms-border">
        {TABS.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={clsx(
              'flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-all',
              activeTab === tab.id
                ? 'bg-nms-accent text-nms-accent-fg shadow-sm'
                : 'text-nms-text-dim hover:text-nms-text hover:bg-nms-surface',
            )}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
        </div>
      </div>

      {/* Tab: Open5GS Auto Config (existing content) */}
      {activeTab === 'open5gs' && (
        <>
          {/* Network Identity */}
          <div className="nms-card mb-6">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <Settings className="w-5 h-5 text-nms-accent" />
                <h2 className="text-lg font-semibold font-display text-nms-text">📡 Network Identity</h2>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={config.applyPlmn ?? true} onChange={(e) => setConfig({ ...config, applyPlmn: e.target.checked })} className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                <span className="text-sm text-nms-text-dim">Apply this step</span>
              </label>
            </div>
            <fieldset disabled={!(config.applyPlmn ?? true)} className={clsx('grid grid-cols-1 md:grid-cols-2 gap-6', !(config.applyPlmn ?? true) && 'opacity-50')}>
              <PlmnInput label="4G PLMN (EPC / MME)" plmns={config.plmn4g} onChange={(plmns) => setConfig({ ...config, plmn4g: plmns })} showAdvanced={true} mode="4g" />
              <PlmnInput label="5G PLMN (5GC / AMF)" plmns={config.plmn5g} onChange={(plmns) => setConfig({ ...config, plmn5g: plmns })} showAdvanced={true} mode="5g" />
            </fieldset>
          </div>

          {/* Network Interfaces */}
          <div className="nms-card mb-6">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <Settings className="w-5 h-5 text-nms-accent" />
                <h2 className="text-lg font-semibold font-display text-nms-text">🌐 Network Interfaces</h2>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={config.applyInterfaces ?? true} onChange={(e) => setConfig({ ...config, applyInterfaces: e.target.checked })} className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                <span className="text-sm text-nms-text-dim">Apply this step</span>
              </label>
            </div>
            <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 flex items-start gap-3 mb-4">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <p className="text-xs text-nms-text-dim">
                All four IPs below are the addresses your real radios (eNodeBs/gNodeBs) connect to over
                S1AP/NGAP and GTP-U — they must be real, routable addresses on this host that are actually
                reachable from your RAN, not loopback or NAT-only addresses.
              </p>
            </div>
            <fieldset disabled={!(config.applyInterfaces ?? true)} className={clsx('space-y-6', !(config.applyInterfaces ?? true) && 'opacity-50')}>
              <div>
                <h3 className="text-sm font-semibold text-nms-text mb-3">4G Network (EPC)</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.s1mme_ip}>S1-MME IP (MME ↔ eNodeB)</LabelWithTooltip></label>
                    <input aria-label="S1-MME IP (MME ↔ eNodeB)" type="text" placeholder="10.0.1.175" value={config.s1mmeIP} onChange={(e) => setConfig({ ...config, s1mmeIP: e.target.value, s1mmeDev: '' })} className="nms-input font-mono" />
                  </div>
                  <div>
                    <label className="nms-label">S1-MME Interface / dev (alternative to IP)</label>
                    <input aria-label="S1-MME Interface / dev (alternative to IP)" type="text" placeholder="eth0" value={config.s1mmeDev || ''} onChange={(e) => setConfig({ ...config, s1mmeDev: e.target.value, s1mmeIP: '' })} className="nms-input font-mono" />
                    <p className="text-xs text-nms-text-dim mt-1">Bind to interface instead of IP. Leave blank to use IP.</p>
                  </div>
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.sgwu_gtpu_ip}>S1-U (SGW-U GTP-U)</LabelWithTooltip></label>
                    <input aria-label="S1-U (SGW-U GTP-U)" type="text" placeholder="10.0.1.175" value={config.sgwuGtpIP} onChange={(e) => setConfig({ ...config, sgwuGtpIP: e.target.value })} className="nms-input font-mono" />
                  </div>
                </div>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-nms-text mb-3">5G Network (5GC)</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.amf_ngap_ip}>NGAP IP (AMF ↔ gNodeB)</LabelWithTooltip></label>
                    <input aria-label="NGAP IP (AMF ↔ gNodeB)" type="text" placeholder="10.0.1.175" value={config.amfNgapIP} onChange={(e) => setConfig({ ...config, amfNgapIP: e.target.value, amfNgapDev: '' })} className="nms-input font-mono" />
                  </div>
                  <div>
                    <label className="nms-label">NGAP Interface / dev (alternative to IP)</label>
                    <input aria-label="NGAP Interface / dev (alternative to IP)" type="text" placeholder="eth0" value={config.amfNgapDev || ''} onChange={(e) => setConfig({ ...config, amfNgapDev: e.target.value, amfNgapIP: '' })} className="nms-input font-mono" />
                    <p className="text-xs text-nms-text-dim mt-1">Bind to interface instead of IP. Leave blank to use IP.</p>
                  </div>
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.upf_gtpu_ip}>N3 (UPF GTP-U)</LabelWithTooltip></label>
                    <input aria-label="N3 (UPF GTP-U)" type="text" placeholder="10.0.1.155" value={config.upfGtpIP} onChange={(e) => setConfig({ ...config, upfGtpIP: e.target.value })} className="nms-input font-mono" />
                  </div>
                </div>
              </div>
            </fieldset>
          </div>

          {/* UPF PFCP Addressing */}
          <div className="nms-card mb-6">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Settings className="w-5 h-5 text-nms-accent" />
                <h2 className="text-lg font-semibold font-display text-nms-text">🔗 UPF PFCP Addressing</h2>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={config.applyPfcp ?? true} onChange={(e) => setConfig({ ...config, applyPfcp: e.target.checked })} className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                <span className="text-sm text-nms-text-dim">Apply this step</span>
              </label>
            </div>
            <fieldset disabled={!(config.applyPfcp ?? true)} className={clsx(!(config.applyPfcp ?? true) && 'opacity-50')}>

            {/* Local UPF Only checkbox */}
            <label className="flex items-start gap-3 cursor-pointer p-3 rounded-lg border border-nms-border hover:bg-nms-surface-2 transition-colors mb-4">
              <input
                type="checkbox"
                checked={config.localUpfOnly ?? true}
                onChange={e => setConfig({ ...config, localUpfOnly: e.target.checked })}
                className="w-4 h-4 mt-0.5 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent"
              />
              <div>
                <p className="text-sm font-medium text-nms-text">Use Local UPF Only <span className="text-xs text-nms-accent font-normal ml-1">(recommended)</span></p>
                <p className="text-xs text-nms-text-dim mt-0.5">
                  SMF and UPF will communicate over loopback ({' '}
                  <span className="font-mono">127.0.0.4</span> ↔ <span className="font-mono">127.0.0.7</span>).
                  No extra IP addresses needed. Use this for single-server deployments.
                </p>
              </div>
            </label>

            {/* Local UPF Only summary */}
            {(config.localUpfOnly ?? true) && (
              <div className="p-3 rounded-md bg-nms-surface-2 border border-nms-border text-xs text-nms-text-dim">
                <p className="font-semibold text-nms-text mb-1">Will configure:</p>
                <p>• SMF pfcp.server → <span className="font-mono text-nms-accent">127.0.0.4</span></p>
                <p>• SMF pfcp.client.upf[0] → <span className="font-mono text-nms-accent">127.0.0.7</span></p>
                <p>• UPF pfcp.server → <span className="font-mono text-nms-accent">127.0.0.7</span></p>
                <p className="mt-1.5 text-nms-text-dim/70">To add a remote UPF, go to the SMF config page and click Add UPF — this will automatically switch to manual addressing mode.</p>
              </div>
            )}

            {/* Manual addressing — shown when localUpfOnly is unchecked */}
            {!(config.localUpfOnly ?? true) && (
              <>
                <p className="text-xs text-nms-text-dim mb-4">
                  SMF and the local UPF both use UDP/8805 for PFCP — they <strong>cannot share the same IP</strong>.
                  If you plan to use a remote UPF, the SMF PFCP address must be routable from the remote site.
                </p>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="nms-label">SMF PFCP Address</label>
                    <input aria-label="SMF PFCP Address"
                      type="text"
                      placeholder="10.0.1.155"
                      value={config.smfPfcpIP}
                      onChange={(e) => setConfig({ ...config, smfPfcpIP: e.target.value })}
                      className="nms-input font-mono"
                    />
                    <p className="text-xs text-nms-text-dim mt-1">Must be routable from any remote UPF sites.</p>
                  </div>
                  <div>
                    <label className="nms-label">Local UPF PFCP Address</label>
                    <input aria-label="Local UPF PFCP Address"
                      type="text"
                      placeholder="10.0.1.157"
                      value={config.localUpfPfcpIP}
                      onChange={(e) => setConfig({ ...config, localUpfPfcpIP: e.target.value })}
                      className="nms-input font-mono"
                    />
                    <p className="text-xs text-nms-text-dim mt-1">Must be a different IP from the SMF.</p>
                  </div>
                </div>
                {config.smfPfcpIP && config.localUpfPfcpIP && config.smfPfcpIP === config.localUpfPfcpIP && (
                  <div className="mt-3 p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400 flex items-center gap-2">
                    ⚠️ SMF and local UPF cannot use the same IP address — both need UDP/8805.
                  </div>
                )}
                {config.smfPfcpIP && config.localUpfPfcpIP && config.smfPfcpIP !== config.localUpfPfcpIP && (
                  <div className="mt-3 p-2 rounded bg-nms-surface-2/50 border border-nms-border text-xs text-nms-text-dim">
                    <p className="font-semibold text-nms-text mb-1">Will configure:</p>
                    <p>• SMF pfcp.server → <span className="font-mono text-nms-accent">{config.smfPfcpIP}</span></p>
                    <p>• SMF pfcp.client.upf[0] → <span className="font-mono text-nms-accent">{config.localUpfPfcpIP}</span></p>
                    <p>• UPF pfcp.server → <span className="font-mono text-nms-accent">{config.localUpfPfcpIP}</span></p>
                  </div>
                )}
              </>
            )}
            </fieldset>
          </div>

          {/* UE IP Address Pool */}
          <div className="nms-card mb-6">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <Settings className="w-5 h-5 text-nms-accent" />
                <h2 className="text-lg font-semibold font-display text-nms-text">📶 UE IP Address Pool (UPF Session Pool)</h2>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={config.applySessionPools ?? true} onChange={(e) => setConfig({ ...config, applySessionPools: e.target.checked })} className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                <span className="text-sm text-nms-text-dim">Apply this step</span>
              </label>
            </div>
            <fieldset disabled={!(config.applySessionPools ?? true)} className={clsx('space-y-6', !(config.applySessionPools ?? true) && 'opacity-50')}>
              <div>
                <h3 className="text-sm font-semibold text-nms-text mb-3">IPv4 Pool</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.session_pool_ipv4_subnet}>Subnet (CIDR)</LabelWithTooltip></label>
                    <input aria-label="Subnet (CIDR)" type="text" placeholder="10.45.0.0/16" value={config.sessionPoolIPv4Subnet} onChange={(e) => setConfig({ ...config, sessionPoolIPv4Subnet: e.target.value })} className="nms-input font-mono" />
                  </div>
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.session_pool_ipv4_gateway}>Gateway</LabelWithTooltip></label>
                    <input aria-label="Gateway" type="text" placeholder="10.45.0.1" value={config.sessionPoolIPv4Gateway} onChange={(e) => setConfig({ ...config, sessionPoolIPv4Gateway: e.target.value })} className="nms-input font-mono" />
                  </div>
                </div>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-nms-text mb-3">IPv6 Pool</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.session_pool_ipv6_subnet}>Subnet (CIDR)</LabelWithTooltip></label>
                    <input aria-label="Subnet (CIDR)" type="text" placeholder="2001:db8:cafe::/48" value={config.sessionPoolIPv6Subnet} onChange={(e) => setConfig({ ...config, sessionPoolIPv6Subnet: e.target.value })} className="nms-input font-mono" />
                    {(() => {
                      const prefixLen = parseInt((config.sessionPoolIPv6Subnet || '').split('/')[1] || '', 10);
                      return Number.isFinite(prefixLen) && prefixLen >= 63 ? (
                        <p className="text-xs text-amber-400 mt-1">
                          /{prefixLen} is too narrow — Open5GS delegates per-session /64 prefixes out of this
                          block, so a /64 (or narrower) here has no room to delegate from and silently yields
                          zero usable addresses. Use /48 or similar.
                        </p>
                      ) : null;
                    })()}
                  </div>
                  <div>
                    <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.session_pool_ipv6_gateway}>Gateway</LabelWithTooltip></label>
                    <input aria-label="Gateway" type="text" placeholder="2001:db8:cafe::1" value={config.sessionPoolIPv6Gateway} onChange={(e) => setConfig({ ...config, sessionPoolIPv6Gateway: e.target.value })} className="nms-input font-mono" />
                  </div>
                </div>
              </div>
            </fieldset>
          </div>

          {/* NAT */}
          <div className="nms-card mb-6">
            <div className="flex items-center gap-2 mb-4">
              <Settings className="w-5 h-5 text-nms-accent" />
              <h2 className="text-lg font-semibold font-display text-nms-text">🔒 NAT Configuration (Optional)</h2>
            </div>
            <div className="mb-4">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={config.configureNAT} onChange={(e) => setConfig({ ...config, configureNAT: e.target.checked })} className="w-4 h-4 rounded border-nms-border bg-nms-surface text-nms-accent focus:ring-nms-accent" />
                <span className="text-sm text-nms-text">Configure NAT and IP forwarding</span>
              </label>
            </div>
            {config.configureNAT && (
              <>
                <div className="mb-4">
                  <label className="nms-label"><LabelWithTooltip tooltip={AUTO_CONFIG_TOOLTIPS.nat_interface}>Tunnel Interface</LabelWithTooltip></label>
                  <input aria-label="Tunnel Interface" type="text" value={config.natInterface || 'ogstun'} onChange={(e) => setConfig({ ...config, natInterface: e.target.value })} placeholder="ogstun" className="nms-input font-mono" />
                </div>
                <div className="bg-nms-surface-2 border border-nms-border rounded-md p-4">
                  <h3 className="text-sm font-semibold text-nms-text mb-2">Commands that will be executed:</h3>
                  <pre className="text-xs font-mono text-nms-text-dim overflow-x-auto">
                    {`sysctl -w net.ipv4.ip_forward=1\nsysctl -w net.ipv6.conf.all.forwarding=1\nsysctl -w net.ipv6.conf.default.forwarding=1\niptables -t nat -A POSTROUTING -s ${config.sessionPoolIPv4Subnet} ! -o ${config.natInterface || 'ogstun'} -j MASQUERADE\nip6tables -t nat -A POSTROUTING -s ${config.sessionPoolIPv6Subnet} ! -o ${config.natInterface || 'ogstun'} -j MASQUERADE\niptables -I INPUT -i ${config.natInterface || 'ogstun'} -j ACCEPT\nip6tables -I INPUT -i ${config.natInterface || 'ogstun'} -j ACCEPT`}
                  </pre>
                </div>
              </>
            )}
          </div>

          {/* Preview */}
          {previewData && (
            <div className="nms-card bg-blue-500/5 border-blue-500/20 mb-6">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-5 h-5 text-blue-400" />
                  <h2 className="text-lg font-semibold font-display text-nms-text">ℹ️ Preview Changes</h2>
                </div>
                <div className="flex gap-2">
                  <button onClick={() => setViewMode('summary')} className={clsx('px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5', viewMode === 'summary' ? 'bg-blue-500/20 text-blue-300 border border-blue-500/30' : 'bg-nms-surface-2 text-nms-text-dim')}><List className="w-3.5 h-3.5" />Summary</button>
                  <button onClick={() => setViewMode('yaml')} className={clsx('px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5', viewMode === 'yaml' ? 'bg-blue-500/20 text-blue-300 border border-blue-500/30' : 'bg-nms-surface-2 text-nms-text-dim')}><FileText className="w-3.5 h-3.5" />YAML Diff</button>
                </div>
              </div>
              {viewMode === 'summary' ? (
                <div className="bg-blue-500/10 border border-blue-500/30 rounded-md p-3">
                  <ul className="text-xs text-blue-300 space-y-1 font-mono">{previewData.map((c, i) => <li key={i}>{c}</li>)}</ul>
                </div>
              ) : (
                previewDiffs && Object.entries(previewDiffs).map(([service, diffText]) => (
                  <div key={service} className="mb-4">
                    <h3 className="text-sm font-semibold text-nms-text mb-2">{service}.yaml</h3>
                    <DiffViewer diff={diffText} />
                  </div>
                ))
              )}
            </div>
          )}

          {/* Actions */}
          <div className="flex gap-3">
            <button onClick={handlePreview} disabled={loading} className="nms-btn-ghost flex-1">
              <AlertCircle className="w-4 h-4 inline mr-2" />Preview Config
            </button>
            <button onClick={handleApply} disabled={loading} className="nms-btn-primary flex-1">
              {loading ? <>⏳ Applying...</> : <><Zap className="w-4 h-4 inline mr-2" />Apply & Restart Services</>}
            </button>
          </div>

          <div className="nms-card bg-amber-500/5 border-amber-500/20 mt-6">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-amber-400 mt-0.5" />
              <div>
                <h3 className="text-sm font-semibold text-nms-text mb-2">Important Notes</h3>
                <ul className="text-xs text-nms-text-dim space-y-1">
                  <li>• A backup will be created automatically before applying changes</li>
                  <li>• All Open5GS services will be restarted after configuration</li>
                  <li>• This will update: mme.yaml, sgwu.yaml, amf.yaml, upf.yaml, smf.yaml</li>
                  <li>• Existing subscriber data in MongoDB will NOT be affected</li>
                </ul>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Tab: PLMN Migration Wizard */}
      {activeTab === 'ip-plan' && <IpPlanTab />}

      {activeTab === 'plmn-migration' && <PlmnMigrationTab />}
    </div>
  );
};
