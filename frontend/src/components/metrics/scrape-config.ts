// Pure helpers and constants behind the Metrics page: the NF metrics-endpoint
// table, reading/writing an NF's metrics server in a config, and converting
// between that and the editable Prometheus scrape YAML. Kept out of
// MetricsPage.tsx so that file exports only a component and Vite Fast Refresh
// keeps working for it.

import type { AllConfigs } from '../../types';

export interface MetricsRow {
  key: keyof AllConfigs;
  label: string;
  fullName: string;
  group: '5G Core' | '4G EPC';
  /** Serves metrics only on the EasyCore core; the stock core ignores the block. */
  easycoreOnly?: boolean;
}

export interface EditState {
  address: string;
  port: string;
}

// ── NF definitions ────────────────────────────────────────────────────────────

export const METRICS_NFS: MetricsRow[] = [
  { key: 'amf',  label: 'AMF',  fullName: 'Access & Mobility Management Function', group: '5G Core' },
  { key: 'smf',  label: 'SMF',  fullName: 'Session Management Function',           group: '5G Core' },
  { key: 'upf',  label: 'UPF',  fullName: 'User Plane Function',                   group: '5G Core' },
  { key: 'pcf',  label: 'PCF',  fullName: 'Policy Control Function',               group: '5G Core' },
  { key: 'mme',  label: 'MME',  fullName: 'Mobility Management Entity',            group: '4G EPC'  },
  { key: 'hss',  label: 'HSS',  fullName: 'Home Subscriber Server',                group: '4G EPC'  },
  { key: 'pcrf', label: 'PCRF', fullName: 'Policy & Charging Rules Function',      group: '4G EPC'  },
  { key: 'nrf',  label: 'NRF',  fullName: 'NF Repository Function',                group: '5G Core', easycoreOnly: true },
  { key: 'scp',  label: 'SCP',  fullName: 'Service Communication Proxy',           group: '5G Core', easycoreOnly: true },
  { key: 'ausf', label: 'AUSF', fullName: 'Authentication Server Function',        group: '5G Core', easycoreOnly: true },
  { key: 'udm',  label: 'UDM',  fullName: 'Unified Data Management',               group: '5G Core', easycoreOnly: true },
  { key: 'udr',  label: 'UDR',  fullName: 'Unified Data Repository',               group: '5G Core', easycoreOnly: true },
  { key: 'nssf', label: 'NSSF', fullName: 'Network Slice Selection Function',      group: '5G Core', easycoreOnly: true },
  { key: 'bsf',  label: 'BSF',  fullName: 'Binding Support Function',              group: '5G Core', easycoreOnly: true },
  { key: 'sgwc', label: 'SGW-C', fullName: 'Serving Gateway (control plane)',      group: '4G EPC',  easycoreOnly: true },
  { key: 'sgwu', label: 'SGW-U', fullName: 'Serving Gateway (user plane)',         group: '4G EPC',  easycoreOnly: true },
];

/** The rows this host's core can serve: the EasyCore-only NFs only on EasyCore. */
export function metricsRowsFor(easycore: boolean): MetricsRow[] {
  return METRICS_NFS.filter((r) => easycore || !r.easycoreOnly);
}

/** The NFs this host's core serves no metrics for, for the page's help note.
 *  Empty on EasyCore, where every NF in the table can serve them. */
export function nfsWithoutMetrics(easycore: boolean): string[] {
  return easycore ? [] : METRICS_NFS.filter((r) => r.easycoreOnly).map((r) => r.label);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** One NF's parsed YAML document, as loosely as this file needs to see it.
 *  Every Open5GS file nests its own name once (`amf.yaml` -> `{ amf: {...} }`),
 *  and only the metrics server list is read here, so the rest stays `unknown`
 *  rather than being described wrongly. */
type NfDocument = Record<string, { metrics?: { server?: { address?: string; port?: number }[] } } | undefined>;


export function getMetrics(configs: AllConfigs, key: keyof AllConfigs): { address: string; port: number } {
  const raw    = (configs[key] as NfDocument | undefined)?.[key];
  const server = raw?.metrics?.server?.[0];
  return {
    address: server?.address ?? '',
    port:    server?.port    ?? 9090,
  };
}

export function setMetrics(configs: AllConfigs, key: keyof AllConfigs, address: string, port: number): AllConfigs {
  const fullYaml  = configs[key] as NfDocument | undefined;
  const nfSection = fullYaml?.[key as string] ?? {};
  return {
    ...configs,
    [key]: {
      ...fullYaml,
      [key as string]: {
        ...nfSection,
        metrics: { server: [{ address, port }] },
      },
    },
  };
}

/** Build the editable scrape config YAML from current edits state */
export function buildScrapeYaml(
  edits: Partial<Record<keyof AllConfigs, EditState>>,
  rows: MetricsRow[] = METRICS_NFS,
): string {
  const lines: string[] = ['scrape_configs:'];
  rows.forEach(({ key, group }) => {
    const e = edits[key];
    const addr = e?.address || '';
    const port = e?.port || '9090';
    lines.push('');
    // The job name and nf label use the config key (sgwc, not "sgw-c"), which
    // is what the backend's own scrape config writes.
    lines.push(`  - job_name: open5gs-${String(key)}`);
    lines.push(`    static_configs:`);
    lines.push(`      - targets: ['${addr}:${port}']`);
    lines.push(`        labels:`);
    lines.push(`          nf: ${String(key)}`);
    lines.push(`          generation: ${group === '5G Core' ? '5g' : '4g'}`);
  });
  return lines.join('\n');
}

/**
 * Parse the scrape config YAML textarea back into edits state.
 * Looks for job_name lines matching open5gs-{nf} and extracts the target address:port.
 * Returns null if parsing fails (invalid YAML structure).
 */
export function parseScrapeYaml(yaml: string): Partial<Record<keyof AllConfigs, EditState>> | null {
  try {
    const result: Partial<Record<keyof AllConfigs, EditState>> = {};

    // Build a map of nf label -> key
    const nfMap: Record<string, keyof AllConfigs> = {};
    METRICS_NFS.forEach(({ key }) => {
      nfMap[String(key)] = key;
    });

    // Split into job blocks by finding job_name lines
    const lines = yaml.split('\n');
    let currentNf: keyof AllConfigs | null = null;

    for (const line of lines) {
      const trimmed = line.trim();

      // Any job_name line ends the previous job's scope. Matching only
      // `open5gs-*` left currentNf pointing at the previous NF across a
      // foreign job, so a node-exporter target could be stored as that NF's
      // own metrics address -- reachable whenever an NF's own target did not
      // parse (an empty address emits ':9090', which is not dotted IPv4).
      const anyJob = trimmed.match(/^-?\s*job_name:\s*(\S+)/);
      if (anyJob) {
        const nfLabel = anyJob[1].replace(/^['"]|['"]$/g, '').toLowerCase();
        const open5gs = nfLabel.startsWith('open5gs-') ? nfLabel.slice('open5gs-'.length) : null;
        currentNf = open5gs ? (nfMap[open5gs] ?? null) : null;
        continue;
      }

      // Match target: ['address:port'] or - 'address:port'
      if (currentNf) {
        const targetMatch = trimmed.match(/['"]?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d+)['"]?/);
        if (targetMatch) {
          result[currentNf] = {
            address: targetMatch[1],
            port:    targetMatch[2],
          };
          currentNf = null;
        }
      }
    }

    return result;
  } catch {
    return null;
  }
}
