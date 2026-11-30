import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { Network, RefreshCw, Settings, Plus, ArrowRightLeft, X } from 'lucide-react';
import { highAvailabilityApi, type HaNode, type HaOverview, type HaUe } from '../api/highAvailability';
import { ConfigPage } from '../components/config/ConfigPage';
import { useAuth } from '../contexts/auth-context';
import { useEscapeKey } from '../hooks/useKeyboardA11y';

const message = (e: unknown) => axios.isAxiosError(e) ? String(e.response?.data?.error || e.message) : e instanceof Error ? e.message : String(e);
export function HighAvailabilityPage(): JSX.Element {
  const { user } = useAuth();
  const [data, setData] = useState<HaOverview>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'overview'|'configuration'>('overview');
  const [showNode, setShowNode] = useState(false);
  const [profile, setProfile] = useState<Omit<HaNode,'id'>>({name:'',mmeUrl:'',smfUrl:'',sshHost:'',sshUser:'root'});
  const [targets, setTargets] = useState<Record<string,string>>({});
  const [move, setMove] = useState<{ue:HaUe; source:HaNode; target:HaNode}>();
  const polling = useRef(false);
  const mounted = useRef(true);
  const load = useCallback(async () => {
    if (polling.current || user?.role !== 'admin') return;
    polling.current = true; setLoading(true);
    try { const result = await highAvailabilityApi.overview(); if(mounted.current){setData(result);setError('');} }
    catch(e){if(mounted.current)setError(message(e));}
    finally { polling.current = false; if(mounted.current)setLoading(false); }
  },[user?.role]);
  // First load deferred into a task, as CellBroadcastPage and RadioSignalPage do,
  // so its state writes do not land synchronously inside the effect.
  useEffect(() => { mounted.current=true;const first=setTimeout(()=>void load(),0);const timer=setInterval(()=>void load(),10000);return()=>{mounted.current=false;clearTimeout(first);clearInterval(timer);}; },[load]);
  useEscapeKey(()=>{ if(!busy) setMove(undefined); });
  if(user?.role !== 'admin')return <div className="p-6 text-nms-text-dim">High Availability requires an administrator account.</div>;
  const name = (id:string) => data?.nodes.find(n=>n.node.id===id)?.node.name || id;
  const submitNode = async () => {
    setBusy(true);
    try { await highAvailabilityApi.addNode({...profile,smfUrl:profile.smfUrl||undefined,sshHost:profile.sshHost||undefined});setShowNode(false);await load(); }
    catch(e){setError(message(e));}finally{setBusy(false);}
  };
  const submitMove = async () => {
    if(!move)return;
    setBusy(true);
    try {await highAvailabilityApi.relocate(move.ue.imsi,move.source.id,move.target.id);setMove(undefined);await load();}
    catch(e){setError(message(e));}finally{setBusy(false);}
  };
  return <div className="p-4 md:p-6 space-y-5">
    <header className="flex flex-wrap justify-between gap-3"><div><h1 className="text-2xl font-display font-semibold">High Availability</h1><p className="text-sm text-nms-text-dim mt-1">Active-active EPC · eNodeBs · UE sessions · inter-MME mobility</p></div><button className="nms-btn-ghost inline-flex items-center gap-2" disabled={loading} onClick={()=>void load()}><RefreshCw className={'w-4 h-4 '+(loading?'animate-spin':'')}/>Refresh</button></header>
    <nav aria-label="High Availability sections" className="flex gap-2"><button className={tab==='overview'?'nms-btn-primary':'nms-btn-ghost'} onClick={()=>setTab('overview')}>Core overview</button><button className={tab==='configuration'?'nms-btn-primary':'nms-btn-ghost'} onClick={()=>setTab('configuration')}><Settings className="w-4 h-4 inline mr-2"/>Core configuration</button></nav>
    {error&&<div role="alert" className="rounded-xl border border-nms-red/30 p-3 text-sm text-nms-red">{error}{data&&' · Last retrieved data remains visible.'}</div>}
    {tab==='configuration'?<ConfigPage initialTab="mme" title="High Availability configuration"/>:<>
      <div className="flex flex-wrap justify-between gap-2 items-center"><h2 className="font-semibold">Core nodes</h2><button className="nms-btn-ghost inline-flex items-center gap-2" onClick={()=>setShowNode(!showNode)}><Plus className="w-4 h-4"/>Add core</button></div>
      {showNode&&<form className="nms-card space-y-3" onSubmit={e=>{e.preventDefault();void submitNode();}}><div className="grid md:grid-cols-2 gap-3">{[{key:'name',label:'Core name',placeholder:'Site B'},{key:'mmeUrl',label:'MME metrics origin',placeholder:'http://192.0.2.20:9090/'},{key:'smfUrl',label:'PGW-C / SMF metrics origin',placeholder:'http://192.0.2.30:9090/'},{key:'sshHost',label:'SSH host for inventory / UE control (optional)',placeholder:'192.0.2.20'},{key:'sshUser',label:'SSH user',placeholder:'root'}].map(f=><label key={f.key}><span className="nms-label">{f.label}</span><input className="nms-input" required={f.key==='name'||f.key==='mmeUrl'} value={profile[f.key as keyof typeof profile]||''} onChange={e=>setProfile(p=>({...p,[f.key]:e.target.value}))} placeholder={f.placeholder}/></label>)}</div><p className="text-xs text-nms-text-dim">Metrics are read on the SSH host when configured; otherwise they must be reachable directly from NMS. SSH uses existing keys and strict known-host verification. The MME operator service must be installed on each source core.</p><button className="nms-btn-primary" disabled={busy}>Save core</button></form>}
      <section aria-label="Core nodes" className="grid xl:grid-cols-2 gap-4">{data?.nodes.map(n=><article key={n.node.id} className="nms-card space-y-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold flex gap-2 items-center"><Network className="w-5 h-5 text-nms-accent"/>{n.node.name}</h3><span className={'text-xs '+(n.available?'text-nms-green':'text-nms-red')}>{n.available?'MME API reachable':'MME API unavailable'}</span></div><div className="text-xs text-nms-text-dim break-all">MME: {n.node.mmeUrl}<br/>PGW-C / SMF: {n.node.smfUrl||'Not configured'}</div><div className="text-sm">{n.available?`${n.radios.filter(r=>r.connected).length} eNodeBs · ${n.ues.length} UE contexts`:'Inventory unavailable'}</div>{n.error&&<p className="text-xs text-nms-red">{n.error}</p>}<p className={'text-xs '+(n.control.available?'text-nms-green':'text-nms-text-dim')}>{n.control.reason}</p><div className="flex flex-wrap justify-between gap-2 text-xs text-nms-text-dim"><span>Sampled {new Date(n.sampledAt).toLocaleTimeString()} · PDN data {n.sessionDataAvailable?'available':'unavailable'}</span>{n.node.id!=='local'&&<button className="text-nms-red" disabled={busy} onClick={async()=>{setBusy(true);try{await highAvailabilityApi.removeNode(n.node.id);await load();}catch(e){setError(message(e));}finally{setBusy(false);}}}>Remove core</button>}</div></article>)}</section>
      {!data&&<p className="text-sm text-nms-text-dim">{loading?'Reading Open5GS state…':'No core inventory loaded.'}</p>}
      <section className="nms-card space-y-3"><h2 className="font-semibold">eNodeBs / BBU</h2><div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-nms-text-dim">{['Core','eNodeB name','Reported name','Global ID','SCTP peer','PLMN','TAC (hex)','S1 setup','Connected UEs'].map(h=><th key={h} className="p-2 text-left whitespace-nowrap">{h}</th>)}</tr></thead><tbody>{data?.nodes.flatMap(n=>n.radios.map(r=><tr key={n.node.id+':'+r.plmn+':'+r.id} className="border-t border-nms-border"><td className="p-2">{n.node.name}</td><td className="p-2 whitespace-nowrap">{r.name}</td><td className="p-2">{r.reportedName||'—'}</td><td className="p-2 font-mono">{r.id} / 0x{r.id.toString(16)}</td><td className="p-2 font-mono">{r.sctpPeer||r.ip}</td><td className="p-2">{r.plmn}</td><td className="p-2">{r.areas.map((a,i)=><div key={i}>{a.tac} · PLMN {a.plmn}</div>)}{!r.areas.length&&'—'}</td><td className="p-2">{r.connected?'Established':'Not established'}</td><td className="p-2">{r.connectedUes??'—'}</td></tr>))}</tbody></table></div>{!data?.nodes.some(n=>n.radios.length>0)&&<p className="text-sm text-nms-text-dim">No eNodeB inventory reported. Check the core API status above.</p>}</section>
      <section className="nms-card space-y-3"><h2 className="font-semibold">UE sessions</h2><div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-nms-text-dim">{['Serving MME','IMSI','eNodeB','State','APN / allocated IP','Target core','Action'].map(h=><th key={h} className="p-2 text-left whitespace-nowrap">{h}</th>)}</tr></thead><tbody>{data?.nodes.flatMap(n=>n.ues.filter(u=>u.mmState!=='deregistered').map(u=>{const key=n.node.id+':'+u.imsi;const target=data.nodes.find(t=>t.node.id===targets[key]);const pending=data.jobs.some(j=>j.imsi===u.imsi&&['requested','unknown'].includes(j.status));return <tr key={key} className="border-t border-nms-border"><td className="p-2">{n.node.name}</td><td className="p-2"><span className="font-mono">{u.imsi}</span><details className="mt-1"><summary>UE details</summary><pre className="max-w-sm overflow-auto mt-2">{JSON.stringify({radioId:u.radioId,radioIp:u.radioIp,mmState:u.mmState,cmState:u.cmState,pdns:u.pdns},null,2)}</pre></details></td><td className="p-2 whitespace-nowrap">{u.radioName||'—'}<br/><span className="text-nms-text-dim">{u.radioIp}</span></td><td className="p-2">{u.cmState}</td><td className="p-2 font-mono whitespace-nowrap">{u.sessions.length?u.sessions.map((s,i)=><div key={i}>{s.apn} · {s.ip}</div>):'Address not reported'}</td><td className="p-2"><select aria-label={'Target core for '+u.imsi} className="nms-input min-w-[150px]" value={targets[key]||''} onChange={e=>setTargets(t=>({...t,[key]:e.target.value}))}><option value="">Select target</option>{data.nodes.filter(t=>t.node.id!==n.node.id).map(t=><option key={t.node.id} value={t.node.id} disabled={!t.available}>{t.node.name}{t.available?'':' · unavailable'}</option>)}</select></td><td className="p-2"><button className="nms-btn-ghost inline-flex items-center gap-2 whitespace-nowrap disabled:opacity-50" disabled={busy||pending||!target?.available||!n.control.available||u.cmState!=='connected'||u.mmState!=='registered'||!u.sessions.length} onClick={()=>{if(target)setMove({ue:u,source:n.node,target:target.node});}}><ArrowRightLeft className="w-4 h-4"/>Request relocation</button></td></tr>;}))}</tbody></table></div></section>
      <section className="nms-card space-y-3"><h2 className="font-semibold">Relocation operations</h2>{data?.jobs.length?data.jobs.map(job=><div key={job.id} className="border-t border-nms-border py-3 text-xs"><div className="flex flex-wrap justify-between gap-2"><span className="font-mono">{job.imsi} · {name(job.source)} → {name(job.target)}</span><span className={job.status==='completed'?'text-nms-green':job.status==='requested'?'text-nms-amber':'text-nms-red'}>{job.status}</span></div><p className="text-nms-text-dim mt-2">{job.detail}</p><div className="text-nms-text-dim mt-1">{new Date(job.createdAt).toLocaleString()} · {job.id}</div></div>):<p className="text-sm text-nms-text-dim">No relocation requests.</p>}</section>
    </>}
    {move&&<div role="dialog" aria-modal="true" aria-labelledby="ha-move-title" className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"><div className="nms-card max-w-xl space-y-4"><div className="flex justify-between gap-3"><h2 id="ha-move-title" className="font-semibold">Relocate UE {move.ue.imsi}</h2><button aria-label="Close relocation dialog" disabled={busy} onClick={()=>setMove(undefined)}><X className="w-5 h-5"/></button></div><p className="text-sm">{move.source.name} → {move.target.name}</p><p className="text-sm text-nms-text-dim">This sends a native MME load-rebalancing request and releases the UE's S1 connection. The eNodeB selects its next MME. The original PDN anchor is retained; completion is confirmed only after the target reports registration with the same APN/IP bindings. Voice and priority bearers are refused by the native control interface.</p><button className="nms-btn-primary" disabled={busy} onClick={()=>void submitMove()}>{busy?'Submitting request…':'Request MME reselection'}</button></div></div>}
  </div>;
}
