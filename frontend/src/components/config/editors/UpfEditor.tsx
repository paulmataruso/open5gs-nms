import { useCoreStack } from '../../../hooks/useCoreStack';
import { DataplanePerformanceSection } from './DataplanePerformanceSection';
import { performanceUpdate } from './dataplane-performance';
import { useConfigStore } from '../../../stores';
import { useState, useEffect } from 'react';
import { Plus, X, Server, AlertTriangle, Info, Download, Copy, Check, Radio, ChevronDown } from 'lucide-react';
import toast from 'react-hot-toast';
import type { AllConfigs } from '../../../types';
import { LoggerSection, FunctionInfoBox } from './SharedComponents';
import { LabelWithTooltip } from '../../common/UniversalTooltipWrappers';
import { COMMON_TOOLTIPS, UPF_TOOLTIPS } from '../../../data/tooltips';
import { useCopyToClipboard } from '../../../hooks/useCopyToClipboard';
import { addressToText, textToAddress, isAddressList, firstAddress } from './address-field';
import { isLoopback, generateRemoteUpfYaml } from './remote-nf-yaml';
import type { RemoteUpfForm } from './remote-nf-yaml';

interface Props {
  configs: AllConfigs;
  onChange: (c: AllConfigs) => void;
  onApply?: (configs: AllConfigs) => Promise<void>;
  editUpfData?: any;
  onEditUpfDataConsumed?: () => void;
}

function FieldRow({
  label,
  value,
  onChange,
  placeholder,
  tooltip,
  mono = true,
  type = 'text',
}: {
  label: string;
  value: string | number;
  onChange: (v: string) => void;
  placeholder?: string;
  tooltip?: string;
  mono?: boolean;
  type?: string;
}) {
  return (
    <div>
      <label className="nms-label">
        {tooltip ? <LabelWithTooltip tooltip={tooltip}>{label}</LabelWithTooltip> : label}
      </label>
      <input
        type={type}
        aria-label={label}
        className={`nms-input text-sm ${mono ? 'font-mono' : ''}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function UpfEditor({ configs, onChange, onApply, editUpfData, onEditUpfDataConsumed }: Props): JSX.Element {
  // ── Local UPF (upf.yaml) ──
  const upfFullYaml = configs.upf;
  const upf = upfFullYaml?.upf || {};
  const pfcpServer = upf.pfcp?.server?.[0] || { address: '127.0.0.7' };
  const gtpuServer = upf.gtpu?.server?.[0] || { address: '10.0.1.155' };

  // ── SMF (smf.yaml) — PFCP UPF client list ──
  const smfFullYaml = configs.smf;
  const smf = smfFullYaml?.smf || {};
  const upfClients = smf.pfcp?.client?.upf || [{ address: '127.0.0.7' }];

  const smfSbiAddress = addressToText(smf.sbi?.server?.[0]?.address);
  const smfPfcpServer0 = addressToText(smf.pfcp?.server?.[0]?.address);
  const smfPfcpServer1 = addressToText(smf.pfcp?.server?.[1]?.address);

  // Find the first real routable (non-loopback) SMF address to show in the
  // remote UPF generator. Priority: PFCP server[1] (the one the user just
  // added for remote UPF), then SBI server, then PFCP server[0].
  // Falls back to placeholder if none is a real routable IP.
  const smfRealAddress: string =
    (!isLoopback(smfPfcpServer1) && smfPfcpServer1 ? smfPfcpServer1 : '') ||
    (!isLoopback(smfSbiAddress)  && smfSbiAddress  ? smfSbiAddress  : '') ||
    (!isLoopback(smfPfcpServer0) && smfPfcpServer0 ? smfPfcpServer0 : '') ||
    '';
  const smfPfcpDisplayAddress = smfRealAddress || '<SMF-real-routable-IP>';

  // ── Remote UPF generator state ──
  const [remoteForm, setRemoteForm] = useState<RemoteUpfForm>({
    label: '',
    pfcpAddress: '',
    gtpuAddress: '',
    sessions: [{
      subnet: upf.session?.[0]?.subnet || '10.45.0.0/16',
      gateway: upf.session?.[0]?.gateway || '10.45.0.1',
      dnn: upf.session?.[0]?.dnn || 'internet',
      dev: upf.session?.[0]?.dev || '',
    }],
    logPath: '/var/log/open5gs/upf.log',
  });
  const [copied, setCopied] = useState(false);
  const copyToClipboard = useCopyToClipboard();

  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);
  const [generatorOpen, setGeneratorOpen] = useState(false);
  const [installStepsOpen, setInstallStepsOpen] = useState(false);
  const coreStack = useCoreStack();
  const loadedConfigs = useConfigStore((st) => st.loadedConfigs);

  // Pre-populate form when navigated here from SmfEditor
  useEffect(() => {
    if (!editUpfData) return;
    setRemoteForm(prev => ({
      ...prev,
      pfcpAddress: editUpfData.pfcpAddress || prev.pfcpAddress,
      sessions: [{
        subnet:  editUpfData.subnet  || prev.sessions[0]?.subnet  || '10.45.0.0/16',
        gateway: editUpfData.gateway || prev.sessions[0]?.gateway || '10.45.0.1',
        dnn:     editUpfData.dnn     || prev.sessions[0]?.dnn     || 'internet',
        dev:     prev.sessions[0]?.dev || '',
      }],
    }));
    onEditUpfDataConsumed?.();
    setTimeout(() => {
      document.getElementById('remote-upf-generator')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
  // Deliberately keyed on editUpfData alone. onEditUpfDataConsumed is the
  // parent's callback and is a fresh closure on each of its renders, so adding
  // it would re-run this one-shot consume-and-scroll whenever the parent
  // re-rendered — scrolling the operator back down mid-edit.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editUpfData]);

  const setRemote = (patch: Partial<RemoteUpfForm>) =>
    setRemoteForm(prev => ({ ...prev, ...patch }));

  const generatedYaml = generateRemoteUpfYaml(remoteForm, smfPfcpDisplayAddress);

  const handleCopy = async () => {
    const ok = await copyToClipboard(generatedYaml);
    if (ok) { setCopied(true); setTimeout(() => setCopied(false), 2000); }
    else toast.error('Copy failed — please copy manually');
  };

  const handleDownload = () => {
    const blob = new Blob([generatedYaml], { type: 'text/yaml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const siteName = remoteForm.label
      ? remoteForm.label.toLowerCase().replace(/[^a-z0-9]/g, '-')
      : 'remote-upf';
    a.href = url;
    a.download = `upf-${siteName}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAddToSmf = async () => {
    if (!remoteForm.pfcpAddress) return;

    // Use the first session's DNN for SMF UPF client routing hint
    const firstDnn = remoteForm.sessions[0]?.dnn || '';

    const newUpfClient: any = { address: remoteForm.pfcpAddress };
    if (firstDnn) newUpfClient.dnn = firstDnn;

    const alreadyInUpf = upfClients.some(c => c.address === remoteForm.pfcpAddress);
    const newUpfClients = alreadyInUpf
      ? upfClients.map(c => c.address === remoteForm.pfcpAddress ? newUpfClient : c)
      : [...upfClients, newUpfClient];

    // Add DNN-specific sessions to SMF for each session in the remote form
    const existingSessions: any[] = smf.session || [];
    let newSessions = [...existingSessions];
    for (const s of remoteForm.sessions) {
      if (!s.dnn) continue;
      const exists = newSessions.some((es: any) => es.dnn === s.dnn && es.subnet === s.subnet);
      if (!exists) {
        newSessions.push({ subnet: s.subnet, gateway: s.gateway, dnn: s.dnn });
      }
    }
    // DNN-specific first
    newSessions = [
      ...newSessions.filter((s: any) => s.dnn),
      ...newSessions.filter((s: any) => !s.dnn),
    ];

    const updatedConfigs: AllConfigs = {
      ...configs,
      smf: {
        ...smfFullYaml,
        smf: {
          ...smf,
          pfcp: {
            ...smf.pfcp,
            client: { ...smf.pfcp?.client, upf: newUpfClients },
          },
          session: newSessions,
        },
      },
    };

    onChange(updatedConfigs);
    if (onApply) await onApply(updatedConfigs);
  };

  // ── Updaters ──────────────────────────────────────────────────────────────

  const updateUpf = (partial: any) => {
    onChange({ ...configs, upf: { ...upfFullYaml, upf: { ...upf, ...partial } } });
  };

  const updateUpfLogger = (logger: any) => {
    onChange({ ...configs, upf: { ...upfFullYaml, logger } });
  };

  if (!upf?.pfcp?.server || upf.pfcp.server.length === 0) {
    return <div className="text-nms-text-dim py-4">Loading UPF configuration...</div>;
  }

  const handleAddToSmfAndApply = async () => {
    setApplying(true);
    try {
      await handleAddToSmf();
      setApplied(true);
      setTimeout(() => setApplied(false), 3000);
    } finally {
      setApplying(false);
    }
  };

  const remoteAlreadyInSmf = remoteForm.pfcpAddress
    ? upfClients.some(c => c.address === remoteForm.pfcpAddress)
    : false;

  return (
    <div className="space-y-8">
      <FunctionInfoBox
        title="User Plane Function (UPF)"
        generation="4G + 5G"
        description="The UPF is the data plane anchor of the core network, and the one data-plane function shared by both generations. It owns the UE IP pools and the tun device, decapsulates arriving GTP-U, applies QoS marking, and routes packets to and from the internet. The SMF controls it entirely over PFCP, installing per-session forwarding and detection rules. In 4G terms it is the PGW-U — it is NOT a combined SGW-U + PGW-U: the SGW-U is a separate function with its own controller (SGW-C over Sxa), and 4G traffic reaches the UPF through it. So the path is gNB → UPF for 5G, but eNB → SGW-U → UPF for 4G."
      />

      {/* ── Section 1: Local UPF ── */}
      <div>
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-lg bg-nms-accent/10 text-nms-accent">
            <Server className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-base font-semibold font-display text-nms-text">
              Local UPF — <span className="font-mono text-nms-accent">/etc/open5gs/upf.yaml</span>
            </h3>
            <p className="text-xs text-nms-text-dim">
              The UPF running on this Open5GS host. PFCP can use loopback; GTP-U must use a real routable IP
              that radios can reach.
            </p>
          </div>
        </div>

        <div className="nms-card space-y-6">
          <div>
            <h4 className="text-sm font-semibold font-display text-nms-accent mb-3">
              PFCP Server (N4 — SMF control plane)
            </h4>
            <div className="grid grid-cols-2 gap-4">
              <FieldRow
                label="Address"
                value={addressToText(pfcpServer.address)}
                onChange={(v) => updateUpf({ pfcp: { ...upf.pfcp, server: [{ ...pfcpServer, address: textToAddress(v, isAddressList(pfcpServer.address)) }] } })}
                placeholder="127.0.0.7"
                tooltip="Where this UPF listens for PFCP (N4) control-plane requests from the SMF — session establishment, modification, and deletion rules all arrive here. Can safely be loopback (127.0.0.7) when SMF and UPF run on the same host, unlike the GTP-U address below which must always be real and routable. Must exactly match the address configured on SMF's own pfcp.client.upf list, or the two will never form a PFCP association and PDU sessions will fail even though registration otherwise succeeds."
              />
              <FieldRow
                label="Port"
                value={pfcpServer.port ?? ''}
                onChange={(v) => {
                  const updated = { ...pfcpServer };
                  if (v !== '') (updated as any).port = parseInt(v) || 8805;
                  else delete (updated as any).port;
                  updateUpf({ pfcp: { ...upf.pfcp, server: [updated] } });
                }}
                placeholder="8805 (default)"
                type="number"
                tooltip="PFCP listen port. Default: 8805 — the standard 3GPP PFCP port. Usually left blank (omitted from the YAML) so Open5GS applies its built-in default; only set this explicitly if you have a specific reason (e.g. running multiple UPF instances on distinguishable ports on one host). Whatever port you pick here must match what the SMF is configured to send PFCP requests to."
              />
            </div>
          </div>

          <div>
            <h4 className="text-sm font-semibold font-display text-nms-accent mb-1">
              GTP-U Server (N3 / S1-U — radio user plane)
            </h4>
            <p className="text-xs text-nms-text-dim mb-3">
              Must be a real routable IP — radios send UE user traffic directly here over UDP/2152. Cannot be loopback.
            </p>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <FieldRow
                  label="Address"
                  value={addressToText(gtpuServer.address)}
                  onChange={(v) => updateUpf({ gtpu: { ...upf.gtpu, server: [{ ...gtpuServer, address: textToAddress(v, isAddressList(gtpuServer.address)) }] } })}
                  placeholder="10.0.1.155"
                  tooltip={UPF_TOOLTIPS.gtpu_address}
                />
                {isLoopback(firstAddress(gtpuServer.address)) && (
                  <div className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-400">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>GTP-U address is loopback — remote radios will not be able to send user traffic here.</span>
                  </div>
                )}
              </div>
              <FieldRow
                label="Port"
                value={gtpuServer.port ?? ''}
                onChange={(v) => {
                  const updated = { ...gtpuServer };
                  if (v !== '') (updated as any).port = parseInt(v) || 2152;
                  else delete (updated as any).port;
                  updateUpf({ gtpu: { server: [updated] } });
                }}
                placeholder="2152 (default)"
                type="number"
                tooltip={UPF_TOOLTIPS.gtpu_port}
              />
            </div>
          </div>

          {/* Session Pools — always show, support dnn and dev */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-sm font-semibold font-display text-nms-accent">Session Pools</h4>
              <button
                onClick={() => {
                  const current: any[] = upf.session?.length ? upf.session : [];
                  updateUpf({ session: [...current, { subnet: '', gateway: '', dnn: '', dev: '' }] });
                }}
                className="nms-btn-ghost text-xs flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> Add Pool
              </button>
            </div>
            <p className="text-xs text-nms-text-dim mb-3">
              Each pool maps a subnet to a TUN interface. Use <span className="font-mono">dnn</span> to
              tie a pool to a specific APN. Use <span className="font-mono">dev</span> to bind to a
              named TUN interface (e.g. <span className="font-mono">ogstun2</span>). Leave blank to
              use the default <span className="font-mono">ogstun</span> interface.
            </p>
            {(upf.session?.length ? upf.session : [{ subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: '', dev: '' }]).map((sess: any, i: number) => (
              <div key={i} className="p-3 mb-2 rounded-lg border border-nms-border bg-nms-surface-2/30 space-y-2">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-semibold text-nms-text-dim uppercase tracking-wider">Pool {i + 1}</span>
                  {(upf.session?.length || 0) > 1 && (
                    <button
                      onClick={() => {
                        const updated = [...(upf.session ?? [])];
                        updated.splice(i, 1);
                        updateUpf({ session: updated });
                      }}
                      className="text-nms-text-dim hover:text-nms-red transition-colors"
                      title="Remove pool"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <FieldRow
                    label="Subnet *"
                    value={sess.subnet || ''}
                    onChange={(v) => {
                      const updated = [...(upf.session || [{ subnet: '', gateway: '', dnn: '', dev: '' }])];
                      updated[i] = { ...updated[i], subnet: v };
                      updateUpf({ session: updated });
                    }}
                    placeholder="10.45.0.0/16"
                    tooltip="IPv4 (or IPv6) address pool in CIDR notation that this UPF assigns addresses from for UE PDU sessions matching this pool's DNN. Required — a pool with no subnet is skipped entirely when generating the YAML. Size for real expected concurrent-session peak with headroom; must not overlap any other pool on this UPF or address space already used elsewhere on the host."
                  />
                  <FieldRow
                    label="Gateway"
                    value={sess.gateway || ''}
                    onChange={(v) => {
                      const updated = [...(upf.session || [{ subnet: '', gateway: '', dnn: '', dev: '' }])];
                      updated[i] = { ...updated[i], gateway: v };
                      updateUpf({ session: updated });
                    }}
                    placeholder="10.45.0.1"
                    tooltip="The gateway/default-route IP handed to UEs assigned an address from this pool — also the address this UPF's TUN interface for this pool binds locally. Conventionally the first usable address in the subnet above (e.g. 10.45.0.1 for a 10.45.0.0/16 pool)."
                  />
                  <FieldRow
                    label="DNN / APN (optional)"
                    value={sess.dnn || ''}
                    onChange={(v) => {
                      const updated = [...(upf.session || [{ subnet: '', gateway: '', dnn: '', dev: '' }])];
                      updated[i] = { ...updated[i], dnn: v || undefined };
                      updateUpf({ session: updated });
                    }}
                    placeholder="internet"
                    tooltip="Restricts this pool to sessions requesting this specific DNN/APN (e.g. 'internet', 'ims'). Leave blank to make this the fallback/default pool used for any DNN that doesn't have its own dedicated pool entry. When running multiple pools, list DNN-specific ones before the blank/default one — Open5GS matches in order."
                  />
                  <FieldRow
                    label="TUN Interface / dev (optional)"
                    value={sess.dev || ''}
                    onChange={(v) => {
                      const updated = [...(upf.session || [{ subnet: '', gateway: '', dnn: '', dev: '' }])];
                      updated[i] = { ...updated[i], dev: v || undefined };
                      updateUpf({ session: updated });
                    }}
                    placeholder="ogstun"
                    tooltip="Which TUN interface this pool binds to on the host. Leave blank to use Open5GS's default 'ogstun' interface. Use a distinct named interface (ogstun2, ogstun3, ...) when running multiple pools/DNNs that each need their own separate interface — e.g. this project's IMS module provisions its own dedicated ogstun2 session pool alongside the default internet pool on ogstun."
                  />
                </div>
              </div>
            ))}
          </div>

          <div>
            <h4 className="text-sm font-semibold font-display text-nms-accent mb-3">Metrics Server</h4>
            <div className="grid grid-cols-2 gap-4">
              <FieldRow
                label="Address"
                value={addressToText(upf.metrics?.server?.[0]?.address)}
                onChange={(v) => { const f = upf.metrics?.server?.[0] ?? {}; updateUpf({ metrics: { ...upf.metrics, server: [{ ...f, address: textToAddress(v, isAddressList(f.address)), port: f.port ?? 9090 }] } }); }}
                tooltip={COMMON_TOOLTIPS.metrics_address}
              />
              <FieldRow
                label="Port"
                type="number"
                value={upf.metrics?.server?.[0]?.port || 9090}
                onChange={(v) => updateUpf({ metrics: { server: [{ address: upf.metrics?.server?.[0]?.address || '', port: parseInt(v) || 9090 }] } })}
                tooltip={COMMON_TOOLTIPS.metrics_port}
              />
            </div>
          </div>

          {coreStack?.stack === 'easycore' && (
            <DataplanePerformanceSection nf="upf" value={upf.performance} onChange={(next) => updateUpf({ performance: performanceUpdate(next, loadedConfigs?.upf?.upf?.performance) })} />
          )}

          <LoggerSection logger={upfFullYaml.logger || {}} onChange={updateUpfLogger} />
        </div>
      </div>

      {/* ── Section 2: Remote UPF YAML Generator ── */}
      <div id="remote-upf-generator" className="nms-card">
        <button
          type="button"
          onClick={() => setGeneratorOpen(o => !o)}
          className={`w-full flex items-center gap-3 text-left ${generatorOpen ? 'mb-4' : ''}`}
        >
          <div className="p-2 rounded-lg bg-purple-500/10 text-purple-400">
            <Radio className="w-4 h-4" />
          </div>
          <div className="flex-1">
            <h3 className="text-base font-semibold font-display text-nms-text">
              Remote UPF Config Generator
            </h3>
            <p className="text-xs text-nms-text-dim">
              Fill in the details for your remote edge UPF. This generates a ready-to-deploy{' '}
              <span className="font-mono">upf.yaml</span> to copy to the remote machine.
              The remote UPF only needs <span className="font-mono">open5gs-upfd</span> installed.
            </p>
          </div>
          <ChevronDown className={`w-4 h-4 text-nms-text-dim transition-transform shrink-0 ${generatorOpen ? 'rotate-180' : ''}`} />
        </button>

        {generatorOpen && <>

        {/* How it works explainer */}
        <div className="nms-card bg-purple-500/5 border-purple-500/20 mb-4">
          <div className="flex items-start gap-3">
            <Info className="w-4 h-4 text-purple-400 mt-0.5 shrink-0" />
            <div className="text-xs text-nms-text-dim space-y-1">
              <p className="font-semibold text-nms-text">How distributed UPF works:</p>
              <p>
                <span className="text-purple-300">SMF → Remote UPF</span> over <span className="font-mono">PFCP/N4 (UDP/8805)</span> — the SMF
                sends session rules to the remote UPF. The central Open5GS SMF is at{' '}
                <span className="font-mono text-nms-accent">{smfPfcpDisplayAddress}</span>.
              </p>
              <p>
                <span className="text-purple-300">Radio → Remote UPF</span> over <span className="font-mono">GTP-U/N3 (UDP/2152)</span> — UE user
                traffic goes directly from the radio to the remote UPF, never touching the central site WAN.
              </p>
              <p>Both the PFCP and GTP-U addresses must be routable between sites. Loopback addresses will not work.</p>
            </div>
          </div>
        </div>

        <div className="space-y-6">
          {/* Identity */}
          <div>
            <h4 className="text-sm font-semibold font-display text-nms-accent mb-3">Site Identity</h4>
            <FieldRow
              label="Site Label (for filename only)"
              value={remoteForm.label}
              onChange={(v) => setRemote({ label: v })}
              placeholder="edge-site-1"
              mono={false}
              tooltip="A human-friendly label for this remote/edge UPF site — used only to generate a descriptive filename for the downloaded YAML (e.g. upf-edge-site-1.yaml) and to distinguish this generator's output from another site's. Purely cosmetic: it is never written into the generated upf.yaml content itself, so it has zero effect on the remote UPF's actual behavior."
            />
          </div>

          {/* Network addresses */}
          <div>
            <h4 className="text-sm font-semibold font-display text-nms-accent mb-1">Network Addresses</h4>
            <p className="text-xs text-nms-text-dim mb-3">
              Both must be real routable IPs on the remote site. Loopback will not work.
            </p>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <FieldRow
                  label="PFCP Address (N4)"
                  value={remoteForm.pfcpAddress}
                  onChange={(v) => setRemote({ pfcpAddress: v })}
                  placeholder="172.16.10.20"
                  tooltip="The real, routable IP the central Open5GS SMF will use to reach this remote/edge UPF over PFCP (N4), UDP port 8805. Unlike the local UPF's own PFCP address (which can be loopback when SMF and UPF are colocated), this one genuinely cannot be loopback — SMF and this UPF run on different hosts by definition here. This becomes the pfcp.server address in the generated remote upf.yaml, and it's automatically what gets added to the central SMF's pfcp.client.upf list when you click 'Add to SMF & Apply' below."
                />
                {remoteForm.pfcpAddress && isLoopback(remoteForm.pfcpAddress) && (
                  <p className="text-xs text-amber-400 mt-1 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" /> Cannot be loopback — SMF is on a different host
                  </p>
                )}
              </div>
              <div>
                <FieldRow
                  label="GTP-U Address (N3 / S1-U)"
                  value={remoteForm.gtpuAddress}
                  onChange={(v) => setRemote({ gtpuAddress: v })}
                  placeholder="172.16.10.21"
                  tooltip="The real, routable IP the radios at this edge site send UE data-plane traffic to over GTP-U (N3/S1-U), UDP port 2152 — this is the whole point of a distributed/remote UPF: subscriber data never has to cross back to the central site's WAN link, only PFCP control signaling does. Must be directly reachable from the edge site's own radios; unreachable here means UEs can register (control plane goes through the central AMF/MME fine) but get zero actual data throughput."
                />
                {remoteForm.gtpuAddress && isLoopback(remoteForm.gtpuAddress) && (
                  <p className="text-xs text-amber-400 mt-1 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" /> Cannot be loopback — radios are on a different host
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Session Pools */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-sm font-semibold font-display text-nms-accent">Session Pools</h4>
              <button
                onClick={() => setRemote({ sessions: [...remoteForm.sessions, { subnet: '', gateway: '', dnn: '', dev: '' }] })}
                className="nms-btn-ghost text-xs flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> Add Pool
              </button>
            </div>
            <p className="text-xs text-nms-text-dim mb-3">
              Add one entry per APN/DNN. Use <span className="font-mono">dev</span> to bind each pool
              to a specific TUN interface (e.g. <span className="font-mono">ogstun2</span> for a second APN).
            </p>
            {remoteForm.sessions.map((s, i) => (
              <div key={i} className="p-3 mb-2 rounded-lg border border-nms-border bg-nms-surface-2/30 space-y-2">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-semibold text-nms-text-dim uppercase tracking-wider">Pool {i + 1}</span>
                  {remoteForm.sessions.length > 1 && (
                    <button aria-label="Remove session pool"
                      onClick={() => setRemote({ sessions: remoteForm.sessions.filter((_, idx) => idx !== i) })}
                      className="text-nms-text-dim hover:text-nms-red transition-colors"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <FieldRow
                    label="Subnet *"
                    value={s.subnet}
                    onChange={(v) => {
                      const updated = [...remoteForm.sessions];
                      updated[i] = { ...updated[i], subnet: v };
                      setRemote({ sessions: updated });
                    }}
                    placeholder="10.45.0.0/16"
                    tooltip="IPv4 address pool (CIDR) this remote UPF assigns UE addresses from for sessions matching this pool's DNN. Size for real expected concurrent-session peak at this edge site, and make sure it doesn't overlap any other site's or DNN's pool anywhere in the deployment — overlapping pools across sites can cause genuinely ambiguous routing if a UE's address ever needs to be reached from outside its own edge site."
                  />
                  <FieldRow
                    label="Gateway"
                    value={s.gateway}
                    onChange={(v) => {
                      const updated = [...remoteForm.sessions];
                      updated[i] = { ...updated[i], gateway: v };
                      setRemote({ sessions: updated });
                    }}
                    placeholder="10.45.0.1"
                    tooltip="The gateway/default-route IP handed to UEs assigned from this pool, and where this remote UPF's TUN interface for the pool binds locally on the edge-site host. Conventionally the first usable address in the subnet."
                  />
                  <FieldRow
                    label="DNN / APN (optional)"
                    value={s.dnn}
                    onChange={(v) => {
                      const updated = [...remoteForm.sessions];
                      updated[i] = { ...updated[i], dnn: v };
                      setRemote({ sessions: updated });
                    }}
                    placeholder="internet"
                    tooltip="Restricts this pool to sessions requesting this specific DNN/APN. Leave blank to make it the default/fallback pool for any DNN without its own dedicated entry. This value is also what gets used as the DNN hint when this pool is added to the central SMF's session list via 'Add to SMF & Apply' below."
                  />
                  <FieldRow
                    label="TUN Interface / dev (optional)"
                    value={s.dev}
                    onChange={(v) => {
                      const updated = [...remoteForm.sessions];
                      updated[i] = { ...updated[i], dev: v };
                      setRemote({ sessions: updated });
                    }}
                    placeholder="ogstun"
                    tooltip="Which TUN interface this pool binds to on the remote host. Leave blank for Open5GS's default 'ogstun'. Use a distinct name (ogstun2, ogstun3, ...) if this edge site's UPF serves more than one DNN and each needs its own separate interface."
                  />
                </div>
              </div>
            ))}
          </div>

          {/* Log path */}
          <div>
            <h4 className="text-sm font-semibold font-display text-nms-accent mb-3">Logging</h4>
            <FieldRow label="Log File Path" value={remoteForm.logPath} onChange={(v) => setRemote({ logPath: v })} placeholder="/var/log/open5gs/upf.log" tooltip="Filesystem path where open5gs-upfd writes its log file on the remote edge-site host, written directly into the generated YAML's logger.file.path. The parent directory must exist and be writable by the process on that remote host — this isn't validated by this generator, since it has no visibility into the remote filesystem, so double-check it after deploying." />
          </div>

          {/* Generated YAML */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h4 className="text-sm font-semibold font-display text-nms-accent">
                Generated upf.yaml
              </h4>
              <div className="flex gap-2">
                {/* Add to SMF + Auto-apply button */}
                <button
                  onClick={handleAddToSmfAndApply}
                  disabled={!remoteForm.pfcpAddress || applying}
                  className="nms-btn-ghost text-xs flex items-center gap-1.5"
                  title="Add to SMF config and apply immediately"
                >
                  {applying ? (
                    <><span className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin inline-block" /> Applying...</>
                  ) : applied ? (
                    <><Check className="w-3.5 h-3.5 text-nms-green" /> Applied to SMF ✓</>
                  ) : (
                    <><Plus className="w-3.5 h-3.5" /> {remoteAlreadyInSmf ? 'Update SMF & Apply' : 'Add to SMF & Apply'}</>
                  )}
                </button>
                <button
                  onClick={handleCopy}
                  className="nms-btn-ghost text-xs flex items-center gap-1.5"
                  title="Copy to clipboard"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-nms-green" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied!' : 'Copy'}
                </button>
                <button
                  onClick={handleDownload}
                  className="nms-btn-primary text-xs flex items-center gap-1.5"
                  title="Download as upf.yaml"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download
                </button>
              </div>
            </div>

            <pre className="text-xs font-mono text-nms-text-dim bg-nms-surface-2 border border-nms-border rounded-lg p-4 overflow-x-auto whitespace-pre leading-relaxed">
              {generatedYaml}
            </pre>

            <div className="mt-3 space-y-2">
              {/* NAT Warning */}
              <div className="px-3 py-2 bg-amber-500/10 border border-amber-500/30 rounded text-xs text-amber-300 flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  <strong>Action required on remote UPF host before UEs will work.</strong> See deployment steps below.
                </span>
              </div>
              {/* Deployment steps */}
              <div className="bg-nms-surface-2/50 rounded border border-nms-border text-xs text-nms-text-dim">
                <button
                  type="button"
                  onClick={() => setInstallStepsOpen(o => !o)}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left"
                >
                  <p className="font-semibold text-nms-text">Deployment steps on the remote host</p>
                  <ChevronDown className={`w-4 h-4 text-nms-text-dim transition-transform shrink-0 ${installStepsOpen ? 'rotate-180' : ''}`} />
                </button>

                {installStepsOpen && (
                  <div className="px-3 pb-3 space-y-2">
                    <p className="font-semibold text-nms-text-dim">1. Install &amp; configure Open5GS UPF</p>
                    <pre className="bg-nms-surface rounded p-2 text-nms-text font-mono overflow-x-auto">{coreStack?.stack === 'easycore'
                      // This host runs EasyCore; the remote one must too. The stock package
                      // supplies the unit, user and default config, and EasyCore is installed
                      // over it from the same pinned build this host uses.
                      ? `apt install open5gs-upf
git clone <this open5gs-nms checkout> && cd open5gs-nms/backup-restore/easycore
sudo ./build-core.sh --stage /opt/easycore-stage/core
sudo systemctl stop open5gs-upfd
sudo ./install-stage.sh install /opt/easycore-stage/core /var/backups/easycore-upf
cp upf.yaml /etc/open5gs/upf.yaml`
                      : `apt install open5gs-upf
cp upf.yaml /etc/open5gs/upf.yaml`}</pre>

                    <p className="font-semibold text-nms-text-dim">2. Assign gateway IP to TUN interface</p>
                    <p className="text-nms-text-dim">Open5GS creates the ogstun interface but does NOT assign the IP — you must do this manually:</p>
                    <pre className="bg-nms-surface rounded p-2 text-nms-text font-mono overflow-x-auto">{`sudo ip addr add ${remoteForm.sessions[0]?.gateway || '10.x.x.1'}/${(remoteForm.sessions[0]?.subnet || '').split('/')[1] || '16'} dev ogstun
sudo ip link set ogstun up`}</pre>
                    <p className="text-amber-300">⚠️ Add to a startup script to persist across reboots.</p>

                    <p className="font-semibold text-nms-text-dim">3. Enable IP forwarding &amp; configure NAT</p>
                    <p className="text-nms-text-dim">Replace <span className="font-mono text-nms-accent">eth0</span> with your internet-facing interface (<span className="font-mono">ip route | grep default</span>):</p>
                    <pre className="bg-nms-surface rounded p-2 text-nms-text font-mono overflow-x-auto">{`# Enable IP forwarding
sudo sysctl -w net.ipv4.ip_forward=1
echo "net.ipv4.ip_forward=1" | sudo tee -a /etc/sysctl.conf

# NAT masquerading (replace eth0 with your interface)
sudo iptables -t nat -A POSTROUTING -s ${remoteForm.sessions[0]?.subnet || '10.x.x.x/16'} ! -o ogstun -j MASQUERADE
sudo iptables -I INPUT -i ogstun -j ACCEPT

# Make persistent
sudo apt-get install -y iptables-persistent
sudo netfilter-persistent save`}</pre>

                    <p className="font-semibold text-nms-text-dim">4. Ensure firewall allows PFCP and GTP-U</p>
                    <pre className="bg-nms-surface rounded p-2 text-nms-text font-mono overflow-x-auto">{`sudo ufw allow 8805/udp   # PFCP (from the SMF)
sudo ufw allow 2152/udp   # GTP-U (from gNBs, and from the SGW-U for 4G)`}</pre>

                    <div className="px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded text-xs text-amber-300 space-y-1">
                      <p className="font-semibold">Also required for 4G: the SGW-U's GTP-U address</p>
                      <p>
                        Moving the UPF affects <span className="font-semibold">both</span> generations — 5G
                        arrives here directly from the gNB over N3, but 4G arrives from the SGW-U over S5-U.
                        On a default all-in-one install the SGW-U binds GTP-U on <span className="font-mono">127.0.0.6</span>,
                        which cannot reach a UPF on another host. Set the SGW-U's{' '}
                        <span className="font-mono">gtpu.server</span> to a routable address on the SGW-C/SGW-U
                        host too, or 4G sessions will establish normally and then silently carry no traffic.
                      </p>
                      <p>
                        PFCP coming up is not evidence this is right: the SGW-C learns this UPF's S5-U address
                        over S5-C and installs it into the SGW-U as a forwarding rule, so a wrong address fails
                        only in the data plane, with nothing logged on the control plane.
                      </p>
                    </div>

                    <p className="font-semibold text-nms-text-dim">5. Start the UPF service</p>
                    <pre className="bg-nms-surface rounded p-2 text-nms-text font-mono overflow-x-auto">{`sudo systemctl enable --now open5gs-upfd
sudo systemctl status open5gs-upfd`}</pre>

                    <p className="font-semibold text-nms-text pt-1">Central SMF is auto-configured when you click "Add to SMF &amp; Apply" above.</p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
        </>}
      </div>

    </div>
  );
}
