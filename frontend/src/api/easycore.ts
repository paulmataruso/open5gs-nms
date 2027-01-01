import axios from 'axios';

const api = axios.create({ baseURL: '/api/easycore', withCredentials: true });

/** The automatic legacy -> EasyCore migration (GET /api/easycore/status). */
export interface EasycoreMigrationStatus {
  enabled: boolean;
  reason?: string;
  running: boolean;
  unitActive: boolean;
  job: {
    phase: 'staging' | 'cutover' | 'deploying' | 'rolling-back' | 'cleanup' | 'waiting' | 'failed' | 'done';
    startedAt: string;
    updatedAt: string;
    finishedAt?: string;
    backupDir?: string;
    waitingReason?: string;
    failure?: { phase: string; message: string; at: string; rolledBack?: boolean };
    warnings?: string[];
  } | null;
  log: string[];
}

export interface EasycoreStatus {
  stack: 'easycore' | 'legacy';
  migratedAt?: string;
  backupDir?: string;
  pins: Record<string, string>;
  stages: Record<string, Record<string, string> | null>;
  migration: EasycoreMigrationStatus | null;
}

export const easycoreApi = {
  status: async (): Promise<EasycoreStatus> => {
    const { data } = await api.get('/status');
    return data;
  },
};
