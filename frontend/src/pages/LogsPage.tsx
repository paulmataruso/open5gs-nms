import { useState, useMemo, useEffect } from 'react';
import { RotateCw, Trash2, CheckSquare, Square, Circle, Server, Box, Download, Radio, ScrollText, FileText, Gauge, Zap, RadioTower, Signal } from 'lucide-react';
import toast from 'react-hot-toast';
import { useLogStream, LogEntry } from '../hooks/useLogStream';
import { LogDownloadModal } from '../components/logs/LogDownloadModal';
import { SyslogForwardingModal } from '../components/logs/SyslogForwardingModal';
import { AuditPage } from '../components/audit/AuditPage';
import { MajorEventsView } from '../components/logs/MajorEventsView';
import { configApi } from '../api';
import type { AllConfigs } from '../types';
import axios from 'axios';
import { FEATURES } from '../config/features';

const ALL_SERVICES = ['nrf', 'scp', 'amf', 'smf', 'upf', 'ausf', 'udm', 'udr', 'pcf', 'nssf', 'bsf', 'sepp1', 'mme', 'hss', 'pcrf', 'sgwc', 'sgwu'];
const GENIEACS_SERVICES = ['genieacs-cwmp-access', 'genieacs-nbi-access'];
// FRR writes one combined file for every daemon (eigrpd/zebra/mgmtd/staticd) — no per-daemon
// split like the other sources, so this is a single pseudo-service.
const FRR_SERVICES = ['frr'];
const SAS_CONTAINER = 'open5gs-nms-backend'; // SAS logs live here
// IMS components and Osmocom 2G/GSM daemons both log to the host's systemd journal
// only (no discrete file), streamed via `journalctl -u <unit> -f` — see
// log-stream-handler.ts's startJournalStream.
const IMS_SERVICES = [
  'kamailio-pcscf', 'kamailio-icscf', 'kamailio-scscf', 'kamailio-smsc',
  'pyhss-api', 'pyhss-diameter', 'pyhss-hss', 'mariadb', 'rtpengine-daemon',
];
const GSM_SERVICES = [
  'osmo-stp', 'osmo-hlr', 'osmo-msc', 'osmo-mgw', 'osmo-bsc', 'osmo-bts-virtual',
  'osmo-pcu', 'osmo-sgsn', 'osmo-ggsn',
];

// Matches the per-NF logger level options in ConfigPage's LoggerSection.
const LOG_LEVELS = [
  { value: 'fatal', label: 'fatal' },
  { value: 'error', label: 'error' },
  { value: 'warn',  label: 'warn' },
  { value: 'info',  label: 'info (default)' },
  { value: 'debug', label: 'debug' },
  { value: 'trace', label: 'trace' },
];

interface GenieDevice {
  _id:    string;
  serial: string;
  label:  string;
  ip:     string; // IP address for sorting
}

export const LogsPage: React.FC = () => {
  const [pageTab, setPageTab] = useState<'logs' | 'audit' | 'events'>('logs');
  const [logSource, setLogSource] = useState<'open5gs' | 'docker' | 'genieacs' | 'frr' | 'ims' | 'gsm'>('open5gs');
  const [selectedServices, setSelectedServices] = useState<Set<string>>(new Set());
  const [logFilter, setLogFilter] = useState<string | undefined>(undefined); // server-side content filter
  const [dockerContainers, setDockerContainers] = useState<string[]>([]);
  const [maxLines, setMaxLines] = useState(1000);
  const [autoScroll, setAutoScroll] = useState(true);
  const [paused, setPaused] = useState(false);
  const [showDownloadModal, setShowDownloadModal] = useState(false);
  const [showSyslogModal, setShowSyslogModal] = useState(false);
  const [genieDevices, setGenieDevices] = useState<GenieDevice[]>([]);
  const [radioFilter, setRadioFilter] = useState<string>('');  // device _id to filter logs
  const [radioSort, setRadioSort]     = useState<'label' | 'ip'>('label');
  const [showTaskQueue, setShowTaskQueue] = useState(false);
  const [taskQueueDevice, setTaskQueueDevice] = useState<string>('');
  const [tasks, setTasks]             = useState<any[]>([]);
  const [tasksLoading, setTasksLoading] = useState(false);

  // Fetch Docker containers on mount and whenever source changes
  useEffect(() => {
    const API_URL = import.meta.env.VITE_API_URL || '/api';
    axios.get(`${API_URL}/docker/containers`)
      .then(res => setDockerContainers(res.data.containers || []))
      .catch(err => {
        console.error('Failed to fetch Docker containers:', err);
        setDockerContainers([]);
      });
  }, []);

  // Fetch GenieACS registered devices for the radio filter dropdown
  useEffect(() => {
    if (logSource !== 'genieacs') return;
    const API_URL = import.meta.env.VITE_API_URL || '/api';
    // Fetch both Baicells and Sercomm devices
    Promise.all([
      axios.get(`${API_URL}/genieacs/devices`),
      axios.get(`${API_URL}/genieacs/devices/sercomm`),
    ]).then(([baicellsRes, sercommRes]) => {
      const baicells = (baicellsRes.data?.devices || []).map((d: any) => ({
        _id:    d.id || d.serial,
        serial: d.serial || '',
        label:  d.serial || d.id,
        ip:     d.ip || '',
      }));
      const sercomm = (sercommRes.data?.devices || []).map((d: any) => ({
        _id:    d.id || d.serial,
        serial: d.serial || '',
        label:  d.serial || d.id,
        ip:     d.ip || '',
      }));
      const all: GenieDevice[] = [...baicells, ...sercomm];
      // Sort by label or IP depending on radioSort
      all.sort((a, b) => a.label.localeCompare(b.label));
      setGenieDevices(all);
    }).catch(() => setGenieDevices([]));
  }, [logSource]);

  // Switches source and resets selection/filter — each source picks its own sensible
  // default selection instead of always clearing (FRR/GenieACS have a small fixed service
  // list, so there's no reason to make the user re-select them every time).
  const switchSource = (source: 'open5gs' | 'docker' | 'genieacs' | 'frr' | 'ims' | 'gsm', defaultServices: string[] = []) => {
    setLogSource(source);
    setSelectedServices(new Set(defaultServices));
    setLogFilter(undefined);
    setRadioFilter('');
  };

  // When radioFilter changes, update the server-side content filter
  // GenieACS logs contain the device serial number in every line
  // Extract serial from _id (last segment after final '-') for reliable matching
  useEffect(() => {
    if (logSource !== 'genieacs') return;
    if (!radioFilter) { setLogFilter(undefined); return; }
    // _id format: OUI-ProductClass-Serial e.g. 000E8F-HeNB-TDD-Enterprise-2112CW5000195
    // GenieACS logs the full _id, try full _id first, fall back to serial suffix
    const device = genieDevices.find(d => d._id === radioFilter);
    // Use serial if available, otherwise last segment of _id, otherwise full _id
    const filterValue = device?.serial || radioFilter.split('-').pop() || radioFilter;
    setLogFilter(filterValue);
  }, [radioFilter, logSource, genieDevices]);

  // Sorted device list for dropdown
  const sortedDevices = useMemo(() => {
    const copy = [...genieDevices];
    if (radioSort === 'ip') {
      // Sort by IP octets numerically
      copy.sort((a, b) => {
        const toNum = (ip: string) => ip.split('.').reduce((acc, oct) => acc * 256 + parseInt(oct || '0'), 0);
        return toNum(a.ip) - toNum(b.ip);
      });
    } else {
      copy.sort((a, b) => a.label.localeCompare(b.label));
    }
    return copy;
  }, [genieDevices, radioSort]);

  // Fetch task queue for selected device
  const fetchTasks = async (deviceId: string) => {
    if (!deviceId) { setTasks([]); return; }
    setTasksLoading(true);
    try {
      const API_URL = import.meta.env.VITE_API_URL || '/api';
      const res = await axios.get(`${API_URL}/genieacs/tasks/${encodeURIComponent(deviceId)}`);
      setTasks(res.data?.tasks || []);
    } catch { setTasks([]); }
    finally { setTasksLoading(false); }
  };

  useEffect(() => {
    if (!showTaskQueue || !taskQueueDevice) return;
    fetchTasks(taskQueueDevice);
    const interval = setInterval(() => fetchTasks(taskQueueDevice), 5000);
    return () => clearInterval(interval);
  }, [showTaskQueue, taskQueueDevice]);

  // Determine available services based on source
  const availableServices = logSource === 'docker' ? dockerContainers : logSource === 'genieacs' ? GENIEACS_SERVICES : logSource === 'frr' ? FRR_SERVICES : logSource === 'ims' ? IMS_SERVICES : logSource === 'gsm' ? GSM_SERVICES : ALL_SERVICES;

  // Memoize services array to prevent re-subscription on every render
  const servicesArray = useMemo(() => Array.from(selectedServices), [selectedServices]);

  const { logs, connected, clearLogs, logContainerRef } = useLogStream({
    source: logSource,
    services: servicesArray,
    maxLines,
    autoScroll,
    paused,
    filter: logFilter,
  });

  // Sets logger.level on every NF's config at once and applies it
  // immediately — unlike ConfigPage's per-field edits, this is a one-click
  // action meant for "I'm looking at logs right now, bump verbosity" use,
  // so it doesn't stage into ConfigPage's dirty/Apply flow.
  const [settingLogLevel, setSettingLogLevel] = useState(false);
  const handleBulkLogLevel = async (level: string) => {
    setSettingLogLevel(true);
    try {
      const configs = await configApi.getAll();
      const next = { ...configs } as AllConfigs;
      for (const key of Object.keys(next) as (keyof AllConfigs)[]) {
        const svc = next[key] as any;
        next[key] = { ...svc, logger: { ...svc?.logger, level } } as any;
      }
      const result = await configApi.apply(next);
      if (result.success) {
        toast.success(`Log level set to "${level}" for all NFs`);
      } else {
        toast.error(result.validationErrors?.length
          ? `Log level not applied: ${result.validationErrors[0].message}`
          : 'Failed to apply log level — configuration rolled back');
      }
    } catch {
      toast.error('Failed to set log level');
    } finally {
      setSettingLogLevel(false);
    }
  };

  const toggleService = (service: string) => {
    const newSelected = new Set(selectedServices);
    if (newSelected.has(service)) {
      newSelected.delete(service);
    } else {
      newSelected.add(service);
    }
    setSelectedServices(newSelected);
  };

  const selectAllServices = () => setSelectedServices(new Set(availableServices));
  const deselectAllServices = () => setSelectedServices(new Set());

  const getServiceColor = (service: string) => {
    if (logSource === 'docker') {
      return 'bg-cyan-500/10 text-cyan-400 border-cyan-500/30';
    }
    if (logSource === 'genieacs') {
      return 'bg-purple-500/10 text-purple-400 border-purple-500/30';
    }
    if (logSource === 'frr') {
      return 'bg-amber-500/10 text-amber-400 border-amber-500/30';
    }
    if (logSource === 'ims') {
      return 'bg-pink-500/10 text-pink-400 border-pink-500/30';
    }
    if (logSource === 'gsm') {
      return 'bg-teal-500/10 text-teal-400 border-teal-500/30';
    }

    // Cycle through some accent colors for service badges
    const colors = [
      'bg-blue-500/10 text-blue-400 border-blue-500/30',
      'bg-green-500/10 text-green-400 border-green-500/30',
      'bg-purple-500/10 text-purple-400 border-purple-500/30',
      'bg-pink-500/10 text-pink-400 border-pink-500/30',
      'bg-cyan-500/10 text-cyan-400 border-cyan-500/30',
      'bg-orange-500/10 text-orange-400 border-orange-500/30',
    ];
    const index = ALL_SERVICES.indexOf(service) % colors.length;
    return colors[index];
  };

  const formatTimestamp = (timestamp: string) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString('en-US', { hour12: false }) + '.' + date.getMilliseconds().toString().padStart(3, '0');
  };

  const renderLogLine = (log: LogEntry, index: number) => {
    return (
      <div key={index} className="flex items-start gap-2 px-3 py-1 text-xs font-mono border-b border-nms-border/30 hover:bg-nms-surface-2/50">
        <span className="text-nms-text-dim shrink-0 w-24">{formatTimestamp(log.timestamp)}</span>
        <span className={`px-2 py-0.5 rounded text-xs font-semibold uppercase shrink-0 border ${getServiceColor(log.service)}`}>
          {log.service}
        </span>
        <span className="text-nms-text break-all">{log.message}</span>
      </div>
    );
  };

  return (
    /* h-full, not h-screen: inside the mobile shell this sits in a scroll
       container that is already 100dvh minus the top bar and the tab bar, so
       100vh here is taller than its parent by that chrome plus the mobile
       toolbar delta — which pushes the live-tail pane below the fold and nests
       a scroller inside a scroller. min-h-0 lets the inner
       flex-1/overflow-auto region actually shrink. */
    <div className="flex flex-col h-full min-h-0 md:h-screen bg-nms-bg">
      {/* Header */}
      <div className="p-4 border-b border-nms-border bg-nms-surface space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <h1 className="text-2xl font-semibold font-display text-nms-text">Unified Logs</h1>
            <p className="text-sm text-nms-text-dim mt-1">Live tail, audit trail, and major-event classification across every NF</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap shrink-0">
            {pageTab === 'logs' && (
              <>
                <div className="flex items-center gap-1.5">
                  {connected ? (
                    <>
                      <Circle className="w-2 h-2 fill-nms-green text-nms-green animate-pulse" />
                      <span className="text-xs text-nms-green">Connected</span>
                    </>
                  ) : (
                    <>
                      <Circle className="w-2 h-2 fill-nms-red text-nms-red" />
                      <span className="text-xs text-nms-red">Disconnected</span>
                    </>
                  )}
                </div>
                <div className="h-5 w-px bg-nms-border" />
                <label
                  className="nms-btn-ghost text-xs flex items-center gap-1.5 px-2.5 py-1.5 cursor-pointer"
                  title="Set the logger level on every open5gs NF at once — applied immediately"
                >
                  {settingLogLevel ? <RotateCw className="w-3 h-3 animate-spin" /> : <Gauge className="w-3 h-3" />}
                  <select
                    disabled={settingLogLevel}
                    defaultValue=""
                    onChange={(e) => { if (e.target.value) { handleBulkLogLevel(e.target.value); e.target.value = ''; } }}
                    className="bg-transparent focus:outline-none cursor-pointer disabled:cursor-not-allowed"
                  >
                    <option value="" disabled>Log Level (all NFs)</option>
                    {LOG_LEVELS.map((l) => (
                      <option key={l.value} value={l.value}>{l.label}</option>
                    ))}
                  </select>
                </label>
                <button
                  onClick={() => setShowDownloadModal(true)}
                  className="nms-btn-ghost text-xs flex items-center gap-1.5 px-2.5 py-1.5"
                  title="Download logs"
                >
                  <Download className="w-3 h-3" /> Download
                </button>
                <button
                  onClick={() => setShowSyslogModal(true)}
                  className="nms-btn-ghost text-xs flex items-center gap-1.5 px-2.5 py-1.5"
                  title="Forward all logs to a remote syslog server"
                >
                  <RadioTower className="w-3 h-3" /> Syslog Forwarding
                </button>
                <button
                  onClick={() => window.location.reload()}
                  className="nms-btn-ghost text-xs flex items-center gap-1.5 px-2.5 py-1.5"
                  title="Refresh"
                >
                  <RotateCw className="w-3 h-3" />
                </button>
                <button
                  onClick={clearLogs}
                  className="nms-btn-ghost text-xs flex items-center gap-1.5 px-2.5 py-1.5"
                  title="Clear logs"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex justify-center">
          <div className="flex gap-1 p-1 bg-nms-surface-2 rounded-lg border border-nms-border">
            <button
              onClick={() => setPageTab('logs')}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-md text-sm font-medium transition-all ${pageTab === 'logs' ? 'bg-nms-accent text-nms-accent-fg shadow-sm' : 'text-nms-text-dim hover:text-nms-text hover:bg-nms-surface'}`}
            >
              <ScrollText className="w-4 h-4" /> Live Logs
            </button>
            <button
              onClick={() => setPageTab('audit')}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-md text-sm font-medium transition-all ${pageTab === 'audit' ? 'bg-nms-accent text-nms-accent-fg shadow-sm' : 'text-nms-text-dim hover:text-nms-text hover:bg-nms-surface'}`}
            >
              <FileText className="w-4 h-4" /> Audit Log
            </button>
            <button
              onClick={() => setPageTab('events')}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-md text-sm font-medium transition-all ${pageTab === 'events' ? 'bg-nms-accent text-nms-accent-fg shadow-sm' : 'text-nms-text-dim hover:text-nms-text hover:bg-nms-surface'}`}
            >
              <Zap className="w-4 h-4" /> Major Events
            </button>
          </div>
        </div>
      </div>

      {pageTab === 'audit' && (
        <div className="flex-1 overflow-y-auto">
          <AuditPage />
        </div>
      )}

      {pageTab === 'events' && (
        <div className="flex-1 overflow-hidden">
          <MajorEventsView />
        </div>
      )}

      {showDownloadModal && (
        <LogDownloadModal
          onClose={() => setShowDownloadModal(false)}
          initialServices={Array.from(selectedServices)}
          initialSource={logSource === 'frr' || logSource === 'ims' || logSource === 'gsm' ? 'open5gs' : logSource}
          dockerContainers={dockerContainers}
        />
      )}

      {showSyslogModal && (
        <SyslogForwardingModal onClose={() => setShowSyslogModal(false)} />
      )}

      {/* Log Display */}
      {pageTab === 'logs' && <div
        ref={logContainerRef}
        className="flex-1 overflow-y-auto bg-nms-bg"
      >
        {logs.length === 0 ? (
          <div className="flex items-center justify-center h-full text-nms-text-dim">
            <div className="text-center">
              <p className="mb-2">No logs to display</p>
              <p className="text-xs">Select services below to start streaming</p>
            </div>
          </div>
        ) : (
          logs.map((log, index) => renderLogLine(log, index))
        )}
      </div>}

      {/* Sticky Footer - Filters */}
      {pageTab === 'logs' &&
      <div className="border-t border-nms-border bg-nms-surface p-4">
        {/* Log Source Selector */}
        <div className="mb-3">
          <label className="nms-label mb-2">Log Source</label>
          <div className="flex gap-2">
            <button
              onClick={() => switchSource('open5gs')}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                logSource === 'open5gs'
                  ? 'bg-nms-accent text-nms-accent-fg'
                  : 'bg-nms-bg text-nms-text-dim hover:text-nms-text border border-nms-border hover:border-nms-accent/50'
              }`}
            >
              <Server className="w-4 h-4" />
              Open5GS Services
            </button>
            <button
              onClick={() => switchSource('docker')}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                logSource === 'docker'
                  ? 'bg-nms-accent text-nms-accent-fg'
                  : 'bg-nms-bg text-nms-text-dim hover:text-nms-text border border-nms-border hover:border-nms-accent/50'
              }`}
            >
              <Box className="w-4 h-4" />
              Docker Containers
            </button>
            {/* SAS quick-select — jumps to Docker + selects backend container + filters to SAS lines only */}
            <button
              onClick={() => {
                setLogSource('docker');
                setSelectedServices(new Set([SAS_CONTAINER]));
                setLogFilter('sas');
                setRadioFilter('');
              }}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                logFilter === 'sas'
                  ? 'bg-purple-500/20 text-purple-300 border border-purple-500/40'
                  : 'bg-nms-bg text-purple-400 hover:text-purple-300 border border-purple-500/30 hover:border-purple-400/50'
              }`}
            >
              <Box className="w-4 h-4" />
              SAS Logs
            </button>
            <button
              onClick={() => switchSource('genieacs', GENIEACS_SERVICES)}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                logSource === 'genieacs'
                  ? 'bg-nms-accent text-nms-accent-fg'
                  : 'bg-nms-bg text-nms-text-dim hover:text-nms-text border border-nms-border hover:border-nms-accent/50'
              }`}
            >
              <Server className="w-4 h-4" />
              GenieACS
            </button>
            <button
              onClick={() => switchSource('frr', FRR_SERVICES)}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                logSource === 'frr'
                  ? 'bg-nms-accent text-nms-accent-fg'
                  : 'bg-nms-bg text-nms-text-dim hover:text-nms-text border border-nms-border hover:border-nms-accent/50'
              }`}
            >
              <FileText className="w-4 h-4" />
              FRR
            </button>
            {/* IMS quick-select — jumps straight to the IMS journal source with every
                IMS-related unit (Kamailio P/I/S-CSCF+SMSC, PyHSS, MariaDB, rtpengine)
                selected at once, for a single merged view of all IMS traffic. */}
            <button
              onClick={() => switchSource('ims', IMS_SERVICES)}
              className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                logSource === 'ims'
                  ? 'bg-pink-500/20 text-pink-300 border border-pink-500/40'
                  : 'bg-nms-bg text-pink-400 hover:text-pink-300 border border-pink-500/30 hover:border-pink-400/50'
              }`}
            >
              <Server className="w-4 h-4" />
              IMS Logs
            </button>
            {/* GSM quick-select — same idea as IMS above, jumps straight to the 2G/GSM
                journal source with every Osmocom unit selected at once. */}
            {FEATURES.gsm && (
              <button
                onClick={() => switchSource('gsm', GSM_SERVICES)}
                className={`flex items-center gap-2 px-3 py-2 rounded text-sm transition-colors ${
                  logSource === 'gsm'
                    ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
                    : 'bg-nms-bg text-teal-400 hover:text-teal-300 border border-teal-500/30 hover:border-teal-400/50'
                }`}
              >
                <Signal className="w-4 h-4" />
                GSM Logs
              </button>
            )}
          </div>
        </div>

        {/* Services */}
        <div className="mb-3">
          <label className="nms-label mb-2">
            {logSource === 'docker' ? 'Containers' : 'Services'}
            {logSource === 'docker' && dockerContainers.length === 0 && (
              <span className="ml-2 text-xs text-nms-text-dim">(Loading...)</span>
            )}
          </label>
          <div className="flex flex-wrap gap-2">
            {availableServices.map((service) => {
              const isSelected = selectedServices.has(service);
              return (
                <button
                  key={service}
                  onClick={() => toggleService(service)}
                  className={`flex items-center gap-1 px-2 py-1 rounded text-xs transition-colors ${
                    isSelected
                      ? 'bg-nms-accent/10 text-nms-accent border border-nms-accent/30'
                      : 'bg-nms-bg text-nms-text-dim hover:text-nms-text border border-nms-border'
                  }`}
                >
                  {isSelected ? <CheckSquare className="w-3 h-3" /> : <Square className="w-3 h-3" />}
                  <span className="font-mono">{logSource === 'docker' || logSource === 'genieacs' || logSource === 'ims' || logSource === 'gsm' ? service : service.toUpperCase()}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* GenieACS radio filter dropdown */}
        {logSource === 'genieacs' && (
          <div className="mb-3 space-y-2">
            {/* Filter + Sort row */}
            <div className="flex items-center gap-3 flex-wrap">
              <Radio className="w-4 h-4 text-purple-400 shrink-0" />
              <label className="text-xs text-nms-text-dim shrink-0">Filter by Radio:</label>
              <select aria-label="Filter by Radio:"
                value={radioFilter}
                onChange={e => setRadioFilter(e.target.value)}
                className="bg-nms-bg border border-nms-border rounded px-2 py-1 text-xs text-nms-text min-w-[260px] focus:border-purple-400/60 focus:outline-none"
              >
                <option value="">— All Radios —</option>
                {sortedDevices.map(d => (
                  <option key={d._id} value={d._id}>
                    {radioSort === 'ip' && d.ip ? `${d.ip} — ` : ''}{d.label}
                  </option>
                ))}
              </select>
              {/* Sort toggle */}
              <div className="flex items-center gap-1 border border-nms-border rounded overflow-hidden">
                <button
                  onClick={() => setRadioSort('label')}
                  className={`px-2 py-1 text-xs transition-colors ${ radioSort === 'label' ? 'bg-purple-500/20 text-purple-300' : 'text-nms-text-dim hover:text-nms-text' }`}
                >Name</button>
                <button
                  onClick={() => setRadioSort('ip')}
                  className={`px-2 py-1 text-xs transition-colors ${ radioSort === 'ip' ? 'bg-purple-500/20 text-purple-300' : 'text-nms-text-dim hover:text-nms-text' }`}
                >IP</button>
              </div>
              {radioFilter && (
                <button onClick={() => setRadioFilter('')} className="text-xs text-purple-400 hover:text-purple-300 border border-purple-500/30 rounded px-2 py-1">Clear</button>
              )}
              {genieDevices.length === 0 && <span className="text-xs text-nms-text-dim">No radios registered</span>}
              {/* Task queue toggle */}
              <button
                onClick={() => {
                  setShowTaskQueue(v => !v);
                  if (!taskQueueDevice && genieDevices.length > 0) setTaskQueueDevice(genieDevices[0]._id);
                }}
                className={`ml-auto flex items-center gap-1.5 px-3 py-1 rounded text-xs border transition-colors ${
                  showTaskQueue
                    ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                    : 'text-nms-text-dim border-nms-border hover:text-nms-text hover:border-nms-accent/40'
                }`}
              >
                <span>Task Queue</span>
                {tasks.length > 0 && <span className="bg-amber-500/30 text-amber-300 rounded-full px-1.5 py-0.5 text-xs">{tasks.length}</span>}
              </button>
            </div>

            {/* Task queue panel */}
            {showTaskQueue && (
              <div className="border border-amber-500/30 rounded bg-nms-bg p-3 space-y-2">
                <div className="flex items-center gap-3 mb-2">
                  <span className="text-xs font-semibold text-amber-300">GenieACS Task Queue</span>
                  <select aria-label="GenieACS device"
                    value={taskQueueDevice}
                    onChange={e => setTaskQueueDevice(e.target.value)}
                    className="bg-nms-surface border border-nms-border rounded px-2 py-0.5 text-xs text-nms-text min-w-[220px]"
                  >
                    <option value="">— Select Radio —</option>
                    {sortedDevices.map(d => (
                      <option key={d._id} value={d._id}>
                        {radioSort === 'ip' && d.ip ? `${d.ip} — ` : ''}{d.label}
                      </option>
                    ))}
                  </select>
                  <button onClick={() => fetchTasks(taskQueueDevice)} className="text-xs text-nms-text-dim hover:text-nms-text border border-nms-border rounded px-2 py-0.5">
                    {tasksLoading ? 'Loading…' : 'Refresh'}
                  </button>
                  <span className="text-xs text-nms-text-dim ml-auto">Auto-refreshes every 5s</span>
                </div>
                {tasks.length === 0 && !tasksLoading && (
                  <p className="text-xs text-nms-text-dim">No pending tasks</p>
                )}
                {tasks.map((t: any, i: number) => {
                  const isPending  = !t._completed;
                  const isFault    = !!t._faults?.length;
                  const statusColor = isFault ? 'text-red-400' : isPending ? 'text-amber-400' : 'text-green-400';
                  const statusLabel = isFault ? 'Fault' : isPending ? 'Pending' : 'Sent';
                  return (
                    <div key={t._id ?? i} className={`flex items-start gap-3 px-2 py-1.5 rounded text-xs font-mono border ${ isFault ? 'border-red-500/20 bg-red-500/5' : isPending ? 'border-amber-500/20 bg-amber-500/5' : 'border-green-500/20 bg-green-500/5' }`}>
                      <span className={`shrink-0 font-semibold w-12 ${statusColor}`}>{statusLabel}</span>
                      <span className="text-nms-text font-semibold shrink-0">{t.name}</span>
                      {t.parameterValues && (
                        <div className="flex-1 space-y-0.5">
                          {(t.parameterValues as [string,string,string][]).map(([k, v], pi) => (
                            <div key={pi} className="text-nms-text-dim">
                              <span className="text-nms-text/70">{k.split('.').slice(-2).join('.')}</span>
                              <span className="text-nms-text-dim mx-1">=</span>
                              <span className="text-amber-300/80">{v}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {t.name === 'reboot' && <span className="text-orange-400">Reboot</span>}
                      {isFault && <span className="text-red-400 ml-auto">{JSON.stringify(t._faults)}</span>}
                      <span className="text-nms-text-dim/50 shrink-0 ml-auto">{t._timestamp ? new Date(t._timestamp).toLocaleTimeString() : ''}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Controls */}
        <div className="flex items-center justify-between gap-4">
          <div className="flex gap-2">
            <button onClick={selectAllServices} className="nms-btn-ghost text-xs">
              {logSource === 'docker' ? 'All Containers' : 'All Services'}
            </button>
            <button onClick={deselectAllServices} className="nms-btn-ghost text-xs">
              {logSource === 'docker' ? 'Clear Containers' : 'Clear Services'}
            </button>
          </div>

          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <label className="text-xs text-nms-text-dim">Max Lines:</label>
              <select aria-label="Max Lines:"
                value={maxLines}
                onChange={(e) => setMaxLines(parseInt(e.target.value))}
                className="bg-nms-bg border border-nms-border rounded px-2 py-1 text-xs text-nms-text"
              >
                <option value={100}>100</option>
                <option value={500}>500</option>
                <option value={1000}>1000</option>
                <option value={2000}>2000</option>
              </select>
            </div>

            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
                className="w-4 h-4"
              />
              <span className="text-xs text-nms-text-dim">Auto-scroll</span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={paused}
                onChange={(e) => setPaused(e.target.checked)}
                className="w-4 h-4"
              />
              <span className="text-xs text-nms-text-dim">Pause</span>
            </label>
          </div>
        </div>
      </div>}
    </div>
  );
};
