import axios from 'axios';

const api = axios.create({ baseURL: '/api/ims', withCredentials: true });

export interface ImsStatus {
  installed: boolean;
  pyhssInstalled?: boolean;
  hssBackend: 'pyhss';
  services: {
    pcscf: boolean; icscf: boolean; scscf: boolean; smsc: boolean;
    rtpengine: boolean; bind9: boolean; mariadb: boolean;
    redis: boolean;
    'pyhss-diameter': boolean; 'pyhss-hss': boolean; 'pyhss-api': boolean;
  };
  imsSubscribers: number;
  open5gsSubscribers: number;
  registeredUes: number;
  registeredUesByType: { iphone: number; android: number; other: number };
  activeUes: number;
  ipsecSaCount: number;
  smfImsConfigured: boolean;
  dnsConfigured: boolean;
  imsEnabled: boolean;
  hasSavedConfig: boolean;
  imsDomain?: string;
  currentConfig?: ImsConfigureInput;
  /** The P-CSCF address Configure would use: the saved one, else this host's default-route address. */
  suggestedPcscfIp?: string | null;
  appVersion: string;
  configuredWithVersion?: string;
  configStale: boolean;
  installedWithVersion?: string;
  installStale: boolean;
  smsDeliveryMode: 'sgs' | 'ims' | 'vectorcore';
  smsWorkerIntervalSeconds: number;
  /** How often P-CSCF pings each registered contact (route[NATPING]). */
  natpingIntervalSeconds: number;
  natpingIntervalLimits?: { min: number; max: number; default: number };
  voiceChargingEnabled: boolean;
  ocsAvailable: boolean;
  cdrAccountingEnabled: boolean;
}

export interface ImsConfigureInput {
  pcscfIp: string;    pcscfPort: number;
  icscfIp: string;    icscfPort: number;
  scscfIp: string;    scscfPort: number;
  rtpEngineIp: string; rtpPortMin: number; rtpPortMax: number;
  dnsIp: string;
  mcc?: string;
  mnc?: string;
  additionalPlmns?: { mcc: string; mnc: string }[];
}

export interface ValidationCheck {
  name: string;
  pass: boolean;
  detail: string;
  remediation?: string;
}

export interface ImsConfigFile {
  path: string;
  label: string;
  group: string;
  language: string;
  restartServices: string[];
  exists: boolean;
}

export interface IpsecSaInfo {
  src: string;
  dst: string;
  spi: string;
  authAlg: string;
  encAlg: string;
  lastUsed: string | null;
  bytes: number;
  packets: number;
  group: 'ims' | 'vowifi' | 'other';
}

export interface RegisteredUserInfo {
  publicIdentities: string[];
  state: string;
  impi: string;
  contact: string | null;
  expiresSeconds: number | null;
  callId: string | null;
  userAgent: string | null;
  received: string | null;
  imsi: string | null;
  nickname: string | null;
}

export interface ImsLiveStatus {
  ipsecSas: IpsecSaInfo[];
  registeredUsers: RegisteredUserInfo[];
  activeDialogCount: number;
  activeDialogs: Record<string, unknown>;
  errors: { ipsec: string | null; registrations: string | null; dialogs: string | null };
}

export interface ImsCallStats {
  activeCalls: number;
  totalCallsPlaced: number;
  totalSmsSent: number;
  sampledAt: number;
}

export const imsApi = {
  getStatus:       async (): Promise<ImsStatus>         => { const { data } = await api.get('/status');            return data; },
  getLive:         async (): Promise<ImsLiveStatus>     => { const { data } = await api.get('/live');              return data; },
  forceDeregister: async (publicIdentities: string[])   => { const { data } = await api.post('/live/deregister', { publicIdentities }); return data; },
  getCallStats:    async (): Promise<ImsCallStats>      => { const { data } = await api.get('/call-stats');       return data; },
  configure:       async (input: ImsConfigureInput)     => { const { data } = await api.post('/configure', input); return data; },
  syncSubscribers: async ()                             => { const { data } = await api.post('/sync-subscribers'); return data; },
  getDnsRecords:   async ()                             => { const { data } = await api.get('/dns-records');       return data; },
  validate:        async ()                             => { const { data } = await api.post('/validate');          return data; },
  enable:          async ()                             => { const { data } = await api.post('/enable');            return data; },
  disable:         async ()                             => { const { data } = await api.post('/disable');           return data; },
  restart:         async ()                             => { const { data } = await api.post('/restart');           return data; },
  setSmsDeliveryMode: async (mode: 'sgs' | 'ims' | 'vectorcore') => { const { data } = await api.post('/sms-delivery-mode', { mode }); return data; },
  setSmsWorkerInterval: async (seconds: number)         => { const { data } = await api.post('/sms-worker-interval', { seconds }); return data; },
  // Restarts kamailio-pcscf: the interval is an rtimer modparam, read only at
  // startup. Callers must warn about the dropped IPsec SAs first.
  setNatpingInterval: async (seconds: number)           => { const { data } = await api.post('/natping-interval', { seconds }); return data; },
  setVoiceCharging:     async (enabled: boolean)        => { const { data } = await api.post('/voice-charging', { enabled }); return data; },
  install:         () => fetch('/api/ims/install', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  }),
  remove:          () => fetch('/api/ims/remove',  { method: 'POST', credentials: 'include' }),
  getConfigs:        async (): Promise<{ files: ImsConfigFile[] }> => { const { data } = await api.get('/configs'); return data; },
  getConfigContent:  async (filePath: string): Promise<{ content: string; exists: boolean }> => {
    const { data } = await api.get('/configs/content', { params: { path: filePath } });
    return data;
  },
  saveConfigContent: async (filePath: string, content: string): Promise<{ success: boolean }> => {
    const { data } = await api.put('/configs/content', { path: filePath, content });
    return data;
  },
  restartServices:   async (services: string[]): Promise<{ success: boolean; results: string[] }> => {
    const { data } = await api.post('/configs/restart', { services });
    return data;
  },
};
