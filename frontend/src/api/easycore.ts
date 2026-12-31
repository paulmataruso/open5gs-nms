import axios from 'axios';

const api = axios.create({ baseURL: '/api/easycore', withCredentials: true });

export interface EasycoreStatus {
  stack: 'easycore' | 'legacy';
  migratedAt?: string;
  backupDir?: string;
  pins: Record<string, string>;
  stages: Record<string, Record<string, string> | null>;
}

export const easycoreApi = {
  status: async (): Promise<EasycoreStatus> => {
    const { data } = await api.get('/status');
    return data;
  },
};
