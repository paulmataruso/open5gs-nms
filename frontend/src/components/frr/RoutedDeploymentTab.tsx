import { useEffect, useRef, useState } from 'react';
import { CheckCircle, Eye, Loader2, Play, Route, XCircle, AlertTriangle } from 'lucide-react';
import { clsx } from 'clsx';
import toast from 'react-hot-toast';
import { frrApi } from '../../api/frr';
import { autoconfigApi, type AutoconfigRunState, type RoutedPreview } from '../../api/autoconfig';
import {
  EMPTY_ROUTED_FORM, formFromOverrides, toRoutedRequest, validateRoutedForm, type RoutedForm,
} from './routed-deployment-form';

interface IfaceOption { name: string; addresses: string[]; isMgmt: boolean }

const POLL_MS = 3000;

/**
 * New routed deployment: one management interface and one service subnet in,
 * a routed host out — every service on its own /32 dummy, advertised into
 * OSPF. No flat (L2) stage and nothing moved. Drives the same Auto-
 * Configuration run `.env` does, with the settings from this form.
 */
export function RoutedDeploymentTab({ onMigrateInstead }: { onMigrateInstead?: () => void }) {
  const [form, setForm] = useState<RoutedForm>(EMPTY_ROUTED_FORM);
  const [ifaces, setIfaces] = useState<IfaceOption[]>([]);
  const [preview, setPreview] = useState<RoutedPreview | null>(null);
  const [busy, setBusy] = useState<'preview' | 'start' | null>(null);
  const [run, setRun] = useState<AutoconfigRunState | null>(null);
  const [touched, setTouched] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let next = EMPTY_ROUTED_FORM;
      try {
        const r = await frrApi.interfaces() as { interfaces?: IfaceOption[]; mgmtInterface?: string | null };
        if (!cancelled) setIfaces(r.interfaces ?? []);
        if (r.mgmtInterface) next = { ...next, managementInterface: r.mgmtInterface };
      } catch { /* the field stays editable */ }
      try {
        const s = await autoconfigApi.status();
        if (!cancelled) {
          if (s.run.status === 'running') setRun(s.run);
          next = formFromOverrides(s.manifest?.request.origin === 'ui' ? s.manifest.request.overrides : undefined, next);
        }
      } catch { /* status is informational */ }
      if (!cancelled) setForm(next);
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (run?.status !== 'running') {
      if (timer.current) { clearInterval(timer.current); timer.current = null; }
      return;
    }
    if (timer.current) return;
    timer.current = setInterval(() => {
      autoconfigApi.status().then(s => setRun(s.run)).catch(() => {});
    }, POLL_MS);
    return () => { if (timer.current) { clearInterval(timer.current); timer.current = null; } };
  }, [run?.status]);

  const errors = validateRoutedForm(form);
  const valid = Object.keys(errors).length === 0;
  const set = <K extends keyof RoutedForm>(k: K, v: RoutedForm[K]): void => {
    setForm(f => ({ ...f, [k]: v }));
    setPreview(null);
  };
  const running = run?.status === 'running';

  const doPreview = async (): Promise<void> => {
    setTouched(true);
    if (!valid) return;
    setBusy('preview');
    try { setPreview(await autoconfigApi.preview(toRoutedRequest(form))); }
    catch { toast.error('Preview failed'); }
    finally { setBusy(null); }
  };

  const doStart = async (): Promise<void> => {
    if (!preview?.ok) return;
    if (!confirm('Start the routed deployment?\n\nThis creates the dummy interfaces, configures OSPF and then installs and configures every selected module. A first run takes one to several hours.')) return;
    setBusy('start');
    try {
      const r = await autoconfigApi.start(toRoutedRequest(form));
      if (!r.started) {
        toast.error(r.errors?.join('; ') || r.error || 'Could not start');
        return;
      }
      const s = await autoconfigApi.status();
      setRun(s.run);
      toast.success('Routed deployment started');
    } catch { toast.error('Could not start'); }
    finally { setBusy(null); }
  };

  const err = (k: keyof RoutedForm): string | undefined => (touched ? errors[k] : undefined);
  const mgmtOpts = ifaces.length > 0 ? ifaces : form.managementInterface ? [{ name: form.managementInterface, addresses: [], isMgmt: true }] : [];

  return (
    <div className="space-y-6">
      <div className="nms-card">
        <div className="flex items-start gap-3">
          <Route className="w-5 h-5 text-nms-accent mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-2">
            <h2 className="text-lg font-semibold font-display text-nms-text">New routed deployment</h2>
            <p className="text-sm text-nms-text-dim">
              Give the management interface and one service subnet. Each service gets its own /32 from that subnet on a
              dummy interface, the SecGW radio pool takes the top of it, and all of it is advertised into OSPF. There is no
              flat (L2) stage first and nothing is moved: the management interface keeps exactly the address it has.
            </p>
            {onMigrateInstead && (
              <p className="text-xs text-nms-text-dim">
                Services already running on one flat interface?{' '}
                <button type="button" onClick={onMigrateInstead} className="text-nms-accent underline">
                  Migrate an existing flat deployment
                </button>{' '}instead.
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="nms-card space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label htmlFor="rd-mgmt" className="nms-label">Management interface</label>
            <select id="rd-mgmt" className="nms-input w-full" value={form.managementInterface} disabled={running}
              onChange={e => set('managementInterface', e.target.value)}>
              {mgmtOpts.length === 0 && <option value="">(detected automatically)</option>}
              {mgmtOpts.map(i => (
                <option key={i.name} value={i.name}>
                  {i.name}{i.addresses.length > 0 ? ` — ${i.addresses.join(', ')}` : ''}{i.isMgmt ? ' (default route)' : ''}
                </option>
              ))}
            </select>
            <p className="text-xs text-nms-text-dim mt-1">Keeps its address. Nothing is added to it.</p>
          </div>
          <div>
            <label htmlFor="rd-subnet" className="nms-label">Service subnet</label>
            <input id="rd-subnet" className="nms-input w-full" placeholder="10.0.75.0/24" value={form.serviceSubnet}
              disabled={running} aria-invalid={!!err('serviceSubnet')} aria-describedby="rd-subnet-help"
              onChange={e => set('serviceSubnet', e.target.value)} />
            <p id="rd-subnet-help" className={clsx('text-xs mt-1', err('serviceSubnet') ? 'text-nms-red' : 'text-nms-text-dim')}>
              {err('serviceSubnet') ?? 'Must be unused anywhere in your network; a /24 is typical.'}
            </p>
          </div>
        </div>

        <label className="flex items-start gap-2 cursor-pointer">
          <input type="checkbox" className="nms-checkbox mt-0.5" checked={form.singleNic} disabled={running}
            onChange={e => set('singleNic', e.target.checked)} />
          <span className="text-sm text-nms-text">
            Run OSPF on the management interface (one NIC)
            <span className="block text-xs text-nms-text-dim">
              OSPF peers from the management address; your router needs OSPF on that LAN. Clear this to use a separate interface facing the router.
            </span>
          </span>
        </label>

        {!form.singleNic && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="rd-transit" className="nms-label">Transit interface</label>
              <select id="rd-transit" className="nms-input w-full" value={form.transitInterface} disabled={running}
                aria-invalid={!!err('transitInterface')} onChange={e => set('transitInterface', e.target.value)}>
                <option value="">Choose…</option>
                {ifaces.filter(i => i.name !== form.managementInterface).map(i => (
                  <option key={i.name} value={i.name}>{i.name}{i.addresses.length > 0 ? ` — ${i.addresses.join(', ')}` : ' — no address'}</option>
                ))}
              </select>
              {err('transitInterface') && <p className="text-xs mt-1 text-nms-red">{err('transitInterface')}</p>}
            </div>
            <div>
              <label htmlFor="rd-transit-addr" className="nms-label">Transit address (only if it has none)</label>
              <input id="rd-transit-addr" className="nms-input w-full" placeholder="192.168.253.251/24" value={form.transitAddress}
                disabled={running} aria-invalid={!!err('transitAddress')} onChange={e => set('transitAddress', e.target.value)} />
              {err('transitAddress') && <p className="text-xs mt-1 text-nms-red">{err('transitAddress')}</p>}
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          {([
            ['ospfArea', 'OSPF area', '0'],
            ['ospfPriority', 'OSPF priority', '0'],
            ['ospfRouterId', 'Router-id (optional)', 'interface address'],
            ['mcc', 'MCC (optional)', '001'],
            ['mnc', 'MNC (optional)', '01'],
          ] as const).map(([k, label, ph]) => (
            <div key={k}>
              <label htmlFor={`rd-${k}`} className="nms-label">{label}</label>
              <input id={`rd-${k}`} className="nms-input w-full" placeholder={ph} value={form[k]} disabled={running}
                aria-invalid={!!err(k)} onChange={e => set(k, e.target.value)} />
              {err(k) && <p className="text-xs mt-1 text-nms-red">{err(k)}</p>}
            </div>
          ))}
        </div>
        <p className="text-xs text-nms-text-dim">
          Priority 0 keeps this host from ever becoming the designated router. Leave the PLMN empty to keep the one in
          .env, or the current one.
        </p>

        <div className="flex gap-2 flex-wrap">
          <button type="button" className="nms-btn-ghost flex items-center gap-2" onClick={() => void doPreview()}
            disabled={busy !== null || running}>
            {busy === 'preview' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
            Preview
          </button>
          <button type="button" className="nms-btn-primary flex items-center gap-2" onClick={() => void doStart()}
            disabled={busy !== null || running || !preview?.ok}
            title={preview?.ok ? undefined : 'Preview first; Run starts exactly what the preview shows'}>
            {busy === 'start' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Play className="w-4 h-4" aria-hidden="true" />}
            Run
          </button>
        </div>
      </div>

      {preview && <PreviewCard preview={preview} />}
      {run && <RunCard run={run} />}
    </div>
  );
}

function PreviewCard({ preview }: { preview: RoutedPreview }) {
  const p = preview.plan;
  return (
    <div className={clsx('nms-card space-y-3', preview.ok ? 'border-nms-green/30' : 'border-nms-red/40')}>
      <div className="flex items-center gap-2">
        {preview.ok
          ? <CheckCircle className="w-5 h-5 text-nms-green" aria-hidden="true" />
          : <AlertTriangle className="w-5 h-5 text-nms-red" aria-hidden="true" />}
        <h3 className="text-sm font-semibold text-nms-text">{preview.ok ? 'Ready to run' : 'This would not run'}</h3>
      </div>
      {preview.errors.length > 0 && (
        <ul className="text-xs text-nms-red list-disc pl-5 space-y-1">
          {preview.errors.map(e => <li key={e}>{e}</li>)}
        </ul>
      )}
      {p && (
        <>
          <p className="text-xs text-nms-text-dim">
            OSPF on <span className="font-mono text-nms-text">{p.l3.transit.interfaceName}</span> from{' '}
            <span className="font-mono text-nms-text">{p.l3.transit.address}/{p.l3.transit.prefix}</span>
            {p.l3.singleNic ? ' (the management interface, unchanged)' : preview.transitWillBeConfigured ? ' (will be configured)' : ' (already configured)'}
            {' '}— router-id <span className="font-mono text-nms-text">{p.l3.ospf.routerId}</span>, area {p.l3.ospf.area}, priority {p.l3.ospf.priority}
            {preview.ospf ? `; FRR: ${preview.ospf.decision.method}` : ''}
          </p>
          <div className="nms-table-scroll">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-nms-text-dim">
                  <th className="py-1 pr-4 font-medium">Address</th>
                  <th className="py-1 pr-4 font-medium">Interface</th>
                  <th className="py-1 font-medium">Service</th>
                </tr>
              </thead>
              <tbody className="font-mono text-nms-text">
                {p.l3.interfaces.map(i => {
                  const svc = p.services.find(s => s.key === i.key);
                  return (
                    <tr key={i.name} className="border-t border-nms-border">
                      <td className="py-1 pr-4">{i.ip}/{i.prefix}</td>
                      <td className="py-1 pr-4">{i.name}</td>
                      <td className="py-1 font-sans">{svc ? svc.label : `SecGW radio pool (${p.secgwPool[1]}–${p.secgwPool[p.secgwPool.length - 2]})`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function RunCard({ run }: { run: AutoconfigRunState }) {
  return (
    <div className="nms-card space-y-3" aria-live="polite">
      <div className="flex items-center gap-2">
        {run.status === 'running' && <Loader2 className="w-5 h-5 animate-spin text-nms-accent" aria-hidden="true" />}
        {run.status === 'complete' && <CheckCircle className="w-5 h-5 text-nms-green" aria-hidden="true" />}
        {run.status === 'failed' && <XCircle className="w-5 h-5 text-nms-red" aria-hidden="true" />}
        <h3 className="text-sm font-semibold text-nms-text">
          {run.status === 'running' ? `Running${run.currentPhase ? ` — ${run.currentPhase}` : ''}`
            : run.status === 'complete' ? 'Complete' : run.status === 'failed' ? 'Finished with failures' : run.status}
        </h3>
      </div>
      {run.phases.length > 0 && (
        <ul className="text-xs space-y-1">
          {run.phases.map((ph, i) => (
            <li key={`${ph.name}-${i}`} className="flex items-start gap-2">
              {ph.ok
                ? <CheckCircle className="w-3.5 h-3.5 text-nms-green mt-0.5 shrink-0" aria-label="ok" />
                : <XCircle className="w-3.5 h-3.5 text-nms-red mt-0.5 shrink-0" aria-label="failed" />}
              <span><span className="font-mono text-nms-text">{ph.name}</span>{ph.detail ? <span className="text-nms-text-dim"> — {ph.detail}</span> : null}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
