import axios from 'axios';

// The env-driven Auto-Configuration (`/api/autoconfig`), NOT the manual
// Auto-Configuration Wizard (`/api/auto-config`). The page starts only its
// routed (L3) mode, with the settings below; they apply to that run alone.
const api = axios.create({ baseURL: '/api/autoconfig', withCredentials: true });

/** Body of POST /plan and POST /start. Mirrors autoconfig-overrides.ts. */
export interface RoutedDeploymentRequest {
  mode: 'l3';
  serviceSubnet: string;
  managementInterface?: string;
  singleNic: boolean;
  transitInterface?: string;
  transitAddress?: string;
  ospfArea?: string;
  ospfPriority?: string;
  ospfRouterId?: string;
  mcc?: string;
  mnc?: string;
}

export interface RoutedPlanInterface { key: string; name: string; ip: string; prefix: number }

export interface RoutedPlan {
  interfaceName: string | null;
  services: Array<{ key: string; label: string; ports: string; ip: string }>;
  secgwPool: string[];
  secgwPoolCidr: string;
  l3: {
    serviceSubnet: string;
    interfaces: RoutedPlanInterface[];
    transit: { interfaceName: string; address: string; prefix: number; bindAddress: boolean; network: string };
    singleNic?: true;
    ospf: { routerId: string; area: string; priority: number };
    advertised: string[];
  };
}

export interface RoutedPreview {
  ok: boolean;
  phase?: string;
  errors: string[];
  plan?: RoutedPlan;
  conflicts?: string[];
  transitWillBeConfigured?: boolean;
  ospf?: { stanza: string[]; decision: { method: string; refusals: string[] }; withdraw: string[] };
  report?: string;
}

export interface AutoconfigRunPhase { name: string; ok: boolean; detail?: string; skipped?: boolean }

export interface AutoconfigRunState {
  status: 'idle' | 'disabled' | 'running' | 'complete' | 'failed';
  startedAt?: string;
  completedAt?: string;
  currentPhase?: string;
  phases: AutoconfigRunPhase[];
  errors: string[];
  report?: string;
}

export interface AutoconfigStatus {
  run: AutoconfigRunState;
  manifest: { appliedAt: string; request: { origin?: 'ui'; overrides?: Record<string, string> } } | null;
}

/** A 400 from /plan carries the same preview body, or `{ error, errors }` for invalid settings. */
function previewFromError(err: unknown): RoutedPreview {
  const data = (err as { response?: { data?: Partial<RoutedPreview> & { error?: string } } }).response?.data;
  if (data && Array.isArray(data.errors)) return { ok: false, ...data, errors: data.errors };
  if (data?.error) return { ok: false, errors: [data.error] };
  throw err;
}

export const autoconfigApi = {
  status: async (): Promise<AutoconfigStatus> => { const { data } = await api.get('/status'); return data; },
  preview: async (body: RoutedDeploymentRequest): Promise<RoutedPreview> => {
    try { const { data } = await api.post('/plan', body); return data; } catch (err) { return previewFromError(err); }
  },
  start: async (body: RoutedDeploymentRequest): Promise<{ started: boolean; error?: string; errors?: string[] }> => {
    try {
      const { data } = await api.post('/start', body);
      return data;
    } catch (err) {
      const data = (err as { response?: { data?: { error?: string; errors?: string[] } } }).response?.data;
      if (data) return { started: false, error: data.error, errors: data.errors };
      throw err;
    }
  },
};
