import { create } from 'zustand';
import type {
  AllConfigs,
  ServiceStatus,
  TopologyGraph,
  SubscriberListItem,
  ValidationResult,
} from '../types';
import { configApi, serviceApi, subscriberApi, interfaceApi } from '../api';

// Interface status types
export interface ConnectedRadio {
  ip: string;
  numConnectedUes: number;
  setupSuccess: boolean;
  plmn?: string;
}

export interface ActiveUE {
  ip: string;
  imsi: string;
  cmState?: string;
  dnn?: string;
  apn?: string;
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

export interface InterfaceStatus {
  // 4G Interfaces
  s1mme: {
    active: boolean;
    connectedEnodebs: ConnectedRadio[];
  };
  s1u: {
    active: boolean;
    connectedEnodebs: ConnectedRadio[];
  };
  // 5G Interfaces
  n2: {
    active: boolean;
    connectedGnodebs: ConnectedRadio[];
  };
  n3: {
    active: boolean;
    connectedGnodebs: ConnectedRadio[];
  };
  activeUEs4G: ActiveUE[];
  activeUEs5G: ActiveUE[];
}

// ── Config Store ──
interface ConfigState {
  configs: AllConfigs | null;
  /** The configs as last loaded from the host, for "was this key on disk?" checks. */
  loadedConfigs: AllConfigs | null;
  loading: boolean;
  error: string | null;
  validation: ValidationResult | null;
  dirty: boolean;
  fetchConfigs: () => Promise<void>;
  updateConfigs: (configs: AllConfigs) => void;
  validate: () => Promise<ValidationResult>;
  setDirty: (dirty: boolean) => void;
}

export const useConfigStore = create<ConfigState>((set, get) => ({
  configs: null,
  loadedConfigs: null,
  loading: false,
  error: null,
  validation: null,
  dirty: false,
  fetchConfigs: async () => {
    set({ loading: true, error: null });
    try {
      const configs = await configApi.getAll();
      set({ configs, loadedConfigs: configs, loading: false, dirty: false });
    } catch (err) {
      set({ error: String(err), loading: false });
    }
  },
  updateConfigs: (configs) => set({ configs, dirty: true }),
  validate: async () => {
    const { configs } = get();
    if (!configs) throw new Error('No configs loaded');
    const result = await configApi.validate(configs);
    set({ validation: result });
    return result;
  },
  setDirty: (dirty) => set({ dirty }),
}));

// ── Service Store ──
interface ServiceState {
  statuses: ServiceStatus[];
  loading: boolean;
  fetchStatuses: () => Promise<void>;
  setStatuses: (statuses: ServiceStatus[]) => void;
}

export const useServiceStore = create<ServiceState>((set) => ({
  statuses: [],
  loading: false,
  fetchStatuses: async () => {
    set({ loading: true });
    try {
      const statuses = await serviceApi.getAll();
      set({ statuses, loading: false });
    } catch {
      set({ loading: false });
    }
  },
  setStatuses: (statuses) => set({ statuses }),
}));

// ── Topology Store ──
interface TopologyState {
  graph: TopologyGraph | null;
  interfaceStatus: InterfaceStatus | null;
  loading: boolean;
  fetchTopology: () => Promise<void>;
  fetchInterfaceStatus: () => Promise<void>;
  setGraph: (graph: TopologyGraph) => void;
}

export const useTopologyStore = create<TopologyState>((set) => ({
  graph: null,
  interfaceStatus: null,
  loading: false,
  fetchTopology: async () => {
    set({ loading: true });
    try {
      const graph = await configApi.getTopology();
      set({ graph, loading: false });
    } catch (err) {
      console.error('Failed to fetch topology:', err);
      set({ loading: false });
    }
  },
  fetchInterfaceStatus: async () => {
    try {
      const interfaceStatus = await interfaceApi.getStatus();
      set({ interfaceStatus });
    } catch (err) {
      console.error('Failed to fetch interface status:', err);
    }
  },
  setGraph: (graph) => set({ graph }),
}));

// ── Subscriber Store ──
interface SubscriberState {
  subscribers: SubscriberListItem[];
  total: number;
  loading: boolean;
  page: number;
  search: string;
  sortOrder: 'asc' | 'desc';
  sortBy: 'imsi' | 'ue_ipv4' | 'apn';
  fetchSubscribers: () => Promise<void>;
  setPage: (page: number) => void;
  setSearch: (search: string) => void;
  setSortOrder: (order: 'asc' | 'desc') => void;
  setSortBy: (by: 'imsi' | 'ue_ipv4' | 'apn') => void;
  setSort: (by: 'imsi' | 'ue_ipv4' | 'apn', order: 'asc' | 'desc') => void;
}

/**
 * Which `fetchSubscribers` call is the current one.
 *
 * The search box calls `setSearch` per keystroke and each one fires its own
 * request, so replies can land out of order. Without this, a slow earlier
 * request arriving after a fast later one overwrote the correct results with
 * stale ones, and the table then disagreed with the box above it until the
 * next keystroke — most visible exactly when it matters, on a slow link
 * against a large subscriber list. A superseded reply is now dropped,
 * INCLUDING its `loading: false`, so the spinner tracks the newest request
 * rather than the first one to answer.
 *
 * Module-local rather than part of the store's state: it is bookkeeping for
 * one action, and putting it in state would make it something components can
 * read and depend on.
 */
let subscriberFetchSeq = 0;

export const useSubscriberStore = create<SubscriberState>((set, get) => ({
  subscribers: [],
  total: 0,
  loading: false,
  page: 0,
  search: '',
  sortOrder: 'asc',
  sortBy: 'imsi',
  fetchSubscribers: async () => {
    const seq = ++subscriberFetchSeq;
    set({ loading: true });
    try {
      const { page, search } = get();
      // Always fetch in default IMSI order — sorting is done client-side
      const result = await subscriberApi.list(page * 50, 50, search || undefined);
      if (seq !== subscriberFetchSeq) return;
      set({ subscribers: result.subscribers, total: result.total, loading: false });
    } catch {
      if (seq !== subscriberFetchSeq) return;
      set({ loading: false });
    }
  },
  setPage: (page) => { set({ page }); get().fetchSubscribers(); },
  setSearch: (search) => { set({ search, page: 0 }); get().fetchSubscribers(); },
  setSortOrder: (sortOrder) => { set({ sortOrder }); }, // no fetch — sort is client-side
  setSortBy: (sortBy) => { set({ sortBy }); },          // no fetch — sort is client-side
  setSort: (sortBy, sortOrder) => { set({ sortBy, sortOrder }); }, // no fetch — sort is client-side
}));

// Export SUCI store
export { useSuciStore } from './suci';

// Export Stale Modules store
export { useStaleModulesStore } from './staleModules';
