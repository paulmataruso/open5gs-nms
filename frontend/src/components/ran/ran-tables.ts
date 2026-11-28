// RAN page data model: the two table builders that turn raw NF configs into
// the IP table and the connection-pair list the page renders.
//
// Kept OUT of RANPage.tsx deliberately. Exporting a non-component from a .tsx
// that also exports a component trips react-refresh/only-export-components and
// breaks Fast Refresh for the page; it also meant 665 lines of real logic could
// only be reached by rendering a 2,900-line component. Here it is unit-testable
// on its own.

export interface IPRow {
  ip: string; service: string; interface: string; protocol: string; port: string;
  direction: 'server' | 'client'; connects_to?: string; description: string;
  group: '4G' | '5G' | 'Shared' | 'IMS'; loopback: boolean;
}

export interface ConnectionPair {
  interface: string; protocol: string; port: string;
  clientService: string; clientIP: string;
  serverService: string; serverIP: string;
  description: string; group: '4G' | '5G' | 'Shared' | 'IMS';
}

// ── Raw YAML shapes ───────────────────────────────────────────────────────────
// Each Open5GS file nests its own name once (configs.amf.amf, configs.sepp1.sepp).
// Only the keys this file actually reads are described; everything is optional
// because a hand-edited YAML may omit any of it.

type TacList = string | number | Array<string | number>;

interface YamlEndpoint {
  address?: string; dev?: string; port?: number; uri?: string;
  apn?: string; dnn?: string; tac?: TacList; e_cell_id?: TacList;
  receiver?: string; n32f?: YamlEndpoint;
}

interface YamlNf {
  sbi?: { server?: YamlEndpoint[]; client?: Record<string, YamlEndpoint[] | undefined> };
  metrics?: { server?: YamlEndpoint[] };
  ngap?: { server?: YamlEndpoint[] };
  s1ap?: { server?: YamlEndpoint[] };
  gtpc?: { server?: YamlEndpoint[] };
  gtpu?: { server?: YamlEndpoint[] };
  sgsap?: { server?: YamlEndpoint[] };
  s6a?: { server?: YamlEndpoint[] };
  s5c?: { server?: YamlEndpoint[] };
  pfcp?: { server?: YamlEndpoint[]; client?: Record<string, YamlEndpoint[] | undefined> };
  n32?: { server?: YamlEndpoint[]; client?: Record<string, YamlEndpoint[] | undefined> };
  freeDiameter?: unknown;
}

/** Top level: file name -> { nfName -> YamlNf }, plus the `_module` status blobs. */
export type RawConfigs = Record<string, unknown>;

function nfOf(configs: RawConfigs | null | undefined, file: string, key: string): YamlNf | undefined {
  const outer = configs?.[file] as Record<string, unknown> | null | undefined;
  return outer?.[key] as YamlNf | undefined;
}

// ── buildIPTable ──────────────────────────────────────────────────────────────

export function buildIPTable(configs: RawConfigs | null | undefined): IPRow[] {
  const rows: IPRow[] = [];
  const add = (r: IPRow) => rows.push(r);
  const lo = (ip: string) => !ip || ip.startsWith('127.') || ip === 'localhost';

  const sbiServers = (svc: YamlNf | undefined): string[] =>
    (svc?.sbi?.server || []).map((s: YamlEndpoint) => s.address).filter((a): a is string => !!a);

  const sbiClients = (svc: YamlNf | undefined, key: string): string[] =>
    (svc?.sbi?.client?.[key] || []).map((e: YamlEndpoint) => {
      if (e.uri) try { return new URL(e.uri).hostname; } catch { return ''; }
      return e.address || '';
    }).filter(Boolean);

  const metricsServers = (svc: YamlNf | undefined): string[] =>
    (svc?.metrics?.server || []).map((s: YamlEndpoint) => s.address).filter((a): a is string => !!a).filter((a: string) => a !== '');

  // ── MME ──
  const mme = nfOf(configs, 'mme', 'mme');
  if (mme) {
    const s1ap = mme?.s1ap?.server?.[0]?.address || mme?.s1ap?.server?.[0]?.dev || '127.0.0.2';
    add({ ip: s1ap, service: 'MME', interface: 'S1-MME (S1AP)', protocol: 'SCTP', port: '36412', direction: 'server', connects_to: 'eNodeB', description: 'eNodeBs dial this to register and control UE sessions — attach, detach, handover, paging', group: '4G', loopback: lo(s1ap) });
    const gtpc = mme?.gtpc?.server?.[0]?.address || '127.0.0.2';
    add({ ip: gtpc, service: 'MME', interface: 'S11 GTPv2-C', protocol: 'UDP', port: '2123', direction: 'server', connects_to: 'SGW-C', description: 'SGW-C dials this to receive bearer setup/modify/delete instructions from the MME', group: '4G', loopback: lo(gtpc) });
    const sgsap = mme?.sgsap?.server?.[0]?.address;
    add({ ip: sgsap ?? '127.0.0.2', service: 'MME', interface: sgsap ? 'SGs-AP (SMS/CSFB)' : 'SGs-AP (not configured)', protocol: 'SCTP', port: '29118', direction: 'server', connects_to: 'MSC/VLR / SMSC', description: sgsap ? 'MSC/VLR or SMSC dials this for SMS over SGs and circuit-switched fallback (CSFB) voice — configure in mme.yaml sgsap.server' : 'Not configured — add mme.sgsap.server in mme.yaml to enable 4G SMS and CSFB via an external MSC/VLR or SMSC', group: '4G', loopback: lo(sgsap ?? '127.0.0.2') });
    const mmeHss = mme?.s6a?.server?.[0]?.address;
    if (mmeHss) add({ ip: mmeHss, service: 'MME', interface: 'S6a Diameter', protocol: 'SCTP', port: '3868', direction: 'client', connects_to: 'HSS', description: 'MME dials HSS for subscriber authentication and profile download', group: '4G', loopback: lo(mmeHss) });
    metricsServers(mme).forEach(ip => add({ ip, service: 'MME', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes MME metrics — sessions, UEs, handovers', group: '4G', loopback: lo(ip) }));
  }

  // ── HSS ──
  const hss = nfOf(configs, 'hss', 'hss');
  if (hss) {
    const addr = hss?.freeDiameter ? '127.0.0.8' : (hss?.sbi?.server?.[0]?.address || '127.0.0.8');
    add({ ip: addr, service: 'HSS', interface: 'S6a Diameter', protocol: 'SCTP', port: '3868', direction: 'server', connects_to: 'MME', description: 'MME dials this to authenticate subscribers and download profiles (IMSI, keys, subscriptions)', group: '4G', loopback: lo(addr) });
    metricsServers(hss).forEach(ip => add({ ip, service: 'HSS', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes HSS metrics', group: '4G', loopback: lo(ip) }));
  }

  // ── PCRF ──
  const pcrf = nfOf(configs, 'pcrf', 'pcrf');
  if (pcrf) {
    const addr = pcrf?.freeDiameter ? '127.0.0.9' : (pcrf?.sbi?.server?.[0]?.address || '127.0.0.9');
    add({ ip: addr, service: 'PCRF', interface: 'Gx/Rx Diameter', protocol: 'SCTP', port: '3868', direction: 'server', connects_to: 'PGW/SMF', description: 'PGW/SMF dials this to get and install QoS policies per UE session', group: '4G', loopback: lo(addr) });
    metricsServers(pcrf).forEach(ip => add({ ip, service: 'PCRF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes PCRF metrics', group: '4G', loopback: lo(ip) }));
  }

  // ── SGW-C ──
  const sgwc = nfOf(configs, 'sgwc', 'sgwc');
  if (sgwc) {
    const gtpc = sgwc?.gtpc?.server?.[0]?.address || '127.0.0.3';
    add({ ip: gtpc, service: 'SGW-C', interface: 'S11 GTPv2-C', protocol: 'UDP', port: '2123', direction: 'client', connects_to: 'MME', description: 'SGW-C dials MME to exchange bearer setup signaling', group: '4G', loopback: lo(gtpc) });
    const s5c = sgwc?.s5c?.server?.[0]?.address;
    if (s5c) add({ ip: s5c, service: 'SGW-C', interface: 'S5/S8 GTPv2-C', protocol: 'UDP', port: '2123', direction: 'client', connects_to: 'PGW/SMF', description: 'SGW-C dials PGW to create/modify/delete S5 bearers', group: '4G', loopback: lo(s5c) });
    (sgwc?.pfcp?.server || []).forEach((s: YamlEndpoint) => {
      if (!s.address) return;
      add({ ip: s.address, service: 'SGW-C', interface: 'Gxc PFCP server', protocol: 'UDP', port: '8805', direction: 'server', connects_to: 'SGW-U', description: lo(s.address) ? 'Local SGW-U dials this on startup to register and receive session rules' : 'Remote SGW-U dials this over WAN — must be routable from the remote SGW-U host', group: '4G', loopback: lo(s.address) });
    });
    (sgwc?.pfcp?.client?.sgwu || []).forEach((c: YamlEndpoint) => {
      if (!c.address) return;
      const tag = lo(c.address) ? 'local SGW-U' : `remote SGW-U${c.apn ? ` (APN: ${c.apn})` : c.tac ? ` (TAC: ${Array.isArray(c.tac) ? c.tac.join(',') : c.tac})` : c.e_cell_id ? ` (Cell: ${Array.isArray(c.e_cell_id) ? c.e_cell_id.join(',') : c.e_cell_id})` : ''}`;
      add({ ip: c.address, service: 'SGW-C', interface: 'Gxc PFCP client', protocol: 'UDP', port: '8805', direction: 'client', connects_to: tag, description: 'SGW-C programs this SGW-U with PDR/FAR session rules for each UE bearer', group: '4G', loopback: lo(c.address) });
    });
  }

  // ── SGW-U ──
  const sgwu = nfOf(configs, 'sgwu', 'sgwu');
  if (sgwu) {
    const pfcp = sgwu?.pfcp?.server?.[0]?.address || '127.0.0.6';
    add({ ip: pfcp, service: 'SGW-U', interface: 'Gxc PFCP server', protocol: 'UDP', port: '8805', direction: 'server', connects_to: 'SGW-C', description: 'SGW-C connects here to program GTP-U session rules for each UE bearer', group: '4G', loopback: lo(pfcp) });
    const sgwcClient = sgwu?.pfcp?.client?.sgwc?.[0]?.address;
    if (sgwcClient) add({ ip: sgwcClient, service: 'SGW-U', interface: 'Gxc PFCP client', protocol: 'UDP', port: '8805', direction: 'client', connects_to: 'SGW-C', description: 'SGW-U proactively dials SGW-C on startup and re-associates after SGW-C restarts', group: '4G', loopback: lo(sgwcClient) });
    const gtpu = sgwu?.gtpu?.server?.[0]?.address || '127.0.0.6';
    add({ ip: gtpu, service: 'SGW-U', interface: 'S1-U GTP-U server', protocol: 'UDP', port: '2152', direction: 'server', connects_to: 'eNodeB', description: 'eNodeBs send UE user data packets here encapsulated in GTP — the S1-U address configured on the eNodeB', group: '4G', loopback: lo(gtpu) });
  }

  // ── AMF ──
  const amf = nfOf(configs, 'amf', 'amf');
  if (amf) {
    (amf?.ngap?.server || []).forEach((s: YamlEndpoint) => {
      const ip = s.address || s.dev || '127.0.0.5';
      add({ ip, service: 'AMF', interface: 'N2 NGAP', protocol: 'SCTP', port: '38412', direction: 'server', connects_to: 'gNodeB', description: 'gNodeBs dial this to register and control 5G UE sessions — registration, PDU session, handover, paging', group: '5G', loopback: lo(ip) });
    });
    sbiServers(amf).forEach(ip => add({ ip, service: 'AMF', interface: 'SBI server (N11/N8/N12/N15)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'SMF, UDM, AUSF, PCF, NRF', description: 'AMF receives calls from SMF (N11), UDM (N8), AUSF (N12), PCF (N15) for session and policy management', group: '5G', loopback: lo(ip) }));
    sbiClients(amf, 'nrf').forEach(ip => add({ ip, service: 'AMF', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'AMF registers itself with NRF and discovers other NFs (SMF, UDM, AUSF)', group: '5G', loopback: lo(ip) }));
    sbiClients(amf, 'smf').forEach(ip => add({ ip, service: 'AMF', interface: 'SBI client → SMF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SMF', description: 'AMF calls SMF (N11) to create/modify/release PDU sessions for UEs', group: '5G', loopback: lo(ip) }));
    sbiClients(amf, 'scp').forEach(ip => add({ ip, service: 'AMF', interface: 'SBI client → SCP', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SCP', description: 'AMF routes SBI calls through Service Communication Proxy', group: '5G', loopback: lo(ip) }));
    metricsServers(amf).forEach(ip => add({ ip, service: 'AMF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes AMF metrics — registered gNodeBs, UE sessions, PDU sessions', group: '5G', loopback: lo(ip) }));
  }

  // ── SMF ──
  const smf = nfOf(configs, 'smf', 'smf');
  if (smf) {
    sbiServers(smf).forEach(ip => add({ ip, service: 'SMF', interface: 'SBI server (N7/N10/N11)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'AMF, PCF, UDM, NRF', description: 'AMF calls SMF (N11) for PDU sessions; PCF calls SMF (N7) for policy; UDM calls SMF (N10) for session mgmt', group: '5G', loopback: lo(ip) }));
    sbiClients(smf, 'nrf').forEach(ip => add({ ip, service: 'SMF', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'SMF registers with NRF and discovers UPF, UDM, PCF', group: '5G', loopback: lo(ip) }));
    sbiClients(smf, 'scp').forEach(ip => add({ ip, service: 'SMF', interface: 'SBI client → SCP', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SCP', description: 'SMF routes SBI calls through Service Communication Proxy', group: '5G', loopback: lo(ip) }));
    const smfGtpc = smf?.gtpc?.server?.[0]?.address || '127.0.0.4';
    add({ ip: smfGtpc, service: 'SMF/PGW-C', interface: 'S5/S8 GTPv2-C', protocol: 'UDP', port: '2123', direction: 'server', connects_to: 'SGW-C', description: 'SGW-C dials this to create 4G EPC bearers — SMF acts as PGW-C for combined 4G/5G deployments', group: '4G', loopback: lo(smfGtpc) });
    const smfGtpu = smf?.gtpu?.server?.[0]?.address || '127.0.0.4';
    add({ ip: smfGtpu, service: 'SMF/PGW-U', interface: 'S5/S8 GTP-U', protocol: 'UDP', port: '2152', direction: 'server', connects_to: 'SGW-U', description: 'SGW-U forwards S5/S8 GTP-U packets here — PGW-U function of the combined SMF/PGW', group: '4G', loopback: lo(smfGtpu) });
    (smf?.pfcp?.server || []).forEach((s: YamlEndpoint) => {
      if (!s.address) return;
      add({ ip: s.address, service: 'SMF', interface: 'N4 PFCP server', protocol: 'UDP', port: '8805', direction: 'server', connects_to: 'UPF', description: lo(s.address) ? 'Local UPF registers here' : 'Remote UPF dials this over WAN — must be routable from the remote UPF host', group: '5G', loopback: lo(s.address) });
    });
    (smf?.pfcp?.client?.upf || []).forEach((c: YamlEndpoint) => {
      if (!c.address) return;
      const tag = `${lo(c.address) ? 'local' : 'remote'} UPF${c.dnn ? ` (DNN: ${c.dnn})` : c.tac ? ` (TAC: ${Array.isArray(c.tac) ? c.tac.join(',') : c.tac})` : ''}`;
      add({ ip: c.address, service: 'SMF', interface: 'N4 PFCP client', protocol: 'UDP', port: '8805', direction: 'client', connects_to: tag, description: 'SMF programs this UPF with PDR/FAR/URR session rules for every UE PDU session', group: '5G', loopback: lo(c.address) });
    });
    metricsServers(smf).forEach(ip => add({ ip, service: 'SMF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes SMF metrics — active PDU sessions, UEs, GTP tunnels per UPF', group: '5G', loopback: lo(ip) }));
  }

  // ── UPF ──
  const upf = nfOf(configs, 'upf', 'upf');
  if (upf) {
    const pfcp = upf?.pfcp?.server?.[0]?.address || '127.0.0.7';
    add({ ip: pfcp, service: 'UPF', interface: 'N4 PFCP server', protocol: 'UDP', port: '8805', direction: 'server', connects_to: 'SMF', description: 'SMF connects here to install PDR/FAR/URR session rules — one PFCP association per SMF', group: '5G', loopback: lo(pfcp) });
    const smfClient = upf?.pfcp?.client?.smf?.[0]?.address;
    if (smfClient) add({ ip: smfClient, service: 'UPF', interface: 'N4 PFCP client', protocol: 'UDP', port: '8805', direction: 'client', connects_to: 'SMF', description: 'UPF proactively dials SMF on startup to establish PFCP association', group: '5G', loopback: lo(smfClient) });
    (upf?.gtpu?.server || []).forEach((s: YamlEndpoint) => {
      const ip = s.address || ''; if (!ip) return;
      add({ ip, service: 'UPF', interface: 'N3/N9/S5 GTP-U server', protocol: 'UDP', port: '2152', direction: 'server', connects_to: 'gNodeB / SGW-U / UPF', description: 'gNodeBs send N3 user data here; SGW-Us send S5/S8 data here; other UPFs send N9 data here', group: 'Shared', loopback: lo(ip) });
    });
    metricsServers(upf).forEach(ip => add({ ip, service: 'UPF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes UPF metrics — active GTP sessions, bytes in/out per DNN', group: '5G', loopback: lo(ip) }));
  }

  // ── NRF ──
  const nrf = nfOf(configs, 'nrf', 'nrf');
  if (nrf) {
    sbiServers(nrf).forEach(ip => add({ ip, service: 'NRF', interface: 'SBI server', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'All 5G NFs', description: 'All 5G NFs register here on startup and query for NF discovery (AMF, SMF, UPF, AUSF, UDM, PCF, NSSF, BSF)', group: '5G', loopback: lo(ip) }));
    metricsServers(nrf).forEach(ip => add({ ip, service: 'NRF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes NRF metrics — registered NF instances', group: '5G', loopback: lo(ip) }));
  }

  // ── AUSF ──
  const ausf = nfOf(configs, 'ausf', 'ausf');
  if (ausf) {
    sbiServers(ausf).forEach(ip => add({ ip, service: 'AUSF', interface: 'SBI server (N12)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'AMF', description: 'AMF calls AUSF (N12) to authenticate 5G UEs using 5G-AKA or EAP-AKA', group: '5G', loopback: lo(ip) }));
    sbiClients(ausf, 'nrf').forEach(ip => add({ ip, service: 'AUSF', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'AUSF registers with NRF', group: '5G', loopback: lo(ip) }));
    sbiClients(ausf, 'scp').forEach(ip => add({ ip, service: 'AUSF', interface: 'SBI client → SCP', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SCP', description: 'AUSF routes SBI calls through SCP', group: '5G', loopback: lo(ip) }));
    metricsServers(ausf).forEach(ip => add({ ip, service: 'AUSF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes AUSF metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── UDM ──
  const udm = nfOf(configs, 'udm', 'udm');
  if (udm) {
    sbiServers(udm).forEach(ip => add({ ip, service: 'UDM', interface: 'SBI server (N8/N10/N13)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'AMF, SMF, AUSF', description: 'AMF calls UDM (N8) for subscriber data; SMF calls UDM (N10) for session data; AUSF calls UDM (N13) for auth vectors', group: '5G', loopback: lo(ip) }));
    sbiClients(udm, 'nrf').forEach(ip => add({ ip, service: 'UDM', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'UDM registers with NRF', group: '5G', loopback: lo(ip) }));
    sbiClients(udm, 'scp').forEach(ip => add({ ip, service: 'UDM', interface: 'SBI client → SCP', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SCP', description: 'UDM routes SBI calls through SCP', group: '5G', loopback: lo(ip) }));
    metricsServers(udm).forEach(ip => add({ ip, service: 'UDM', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes UDM metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── UDR ──
  const udr = nfOf(configs, 'udr', 'udr');
  if (udr) {
    sbiServers(udr).forEach(ip => add({ ip, service: 'UDR', interface: 'SBI server (Nudr)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'UDM, PCF, AUSF', description: 'UDM/PCF/AUSF call UDR to read/write subscriber data and policies from the database', group: '5G', loopback: lo(ip) }));
    sbiClients(udr, 'nrf').forEach(ip => add({ ip, service: 'UDR', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'UDR registers with NRF', group: '5G', loopback: lo(ip) }));
    sbiClients(udr, 'scp').forEach(ip => add({ ip, service: 'UDR', interface: 'SBI client → SCP', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SCP', description: 'UDR routes SBI calls through SCP', group: '5G', loopback: lo(ip) }));
    metricsServers(udr).forEach(ip => add({ ip, service: 'UDR', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes UDR metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── PCF ──
  const pcf = nfOf(configs, 'pcf', 'pcf');
  if (pcf) {
    sbiServers(pcf).forEach(ip => add({ ip, service: 'PCF', interface: 'SBI server (N7/N15/N36)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'SMF, AMF, UDR', description: 'SMF calls PCF (N7) for QoS policy; AMF calls PCF (N15) for UE policy; PCF reads UDR (N36) for policy data', group: '5G', loopback: lo(ip) }));
    sbiClients(pcf, 'nrf').forEach(ip => add({ ip, service: 'PCF', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'PCF registers with NRF', group: '5G', loopback: lo(ip) }));
    sbiClients(pcf, 'scp').forEach(ip => add({ ip, service: 'PCF', interface: 'SBI client → SCP', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'SCP', description: 'PCF routes SBI calls through SCP', group: '5G', loopback: lo(ip) }));
    metricsServers(pcf).forEach(ip => add({ ip, service: 'PCF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes PCF metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── NSSF ──
  const nssf = nfOf(configs, 'nssf', 'nssf');
  if (nssf) {
    sbiServers(nssf).forEach(ip => add({ ip, service: 'NSSF', interface: 'SBI server (Nnssf)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'AMF', description: 'AMF calls NSSF to select the appropriate network slice for a UE based on requested NSSAI', group: '5G', loopback: lo(ip) }));
    sbiClients(nssf, 'nrf').forEach(ip => add({ ip, service: 'NSSF', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'NSSF registers with NRF', group: '5G', loopback: lo(ip) }));
    metricsServers(nssf).forEach(ip => add({ ip, service: 'NSSF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes NSSF metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── BSF ──
  const bsf = nfOf(configs, 'bsf', 'bsf');
  if (bsf) {
    sbiServers(bsf).forEach(ip => add({ ip, service: 'BSF', interface: 'SBI server (Nbsf)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'PCF', description: 'PCF calls BSF to register and discover PCF bindings for UE sessions', group: '5G', loopback: lo(ip) }));
    sbiClients(bsf, 'nrf').forEach(ip => add({ ip, service: 'BSF', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'BSF registers with NRF', group: '5G', loopback: lo(ip) }));
    metricsServers(bsf).forEach(ip => add({ ip, service: 'BSF', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes BSF metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── SCP ──
  const scp = nfOf(configs, 'scp', 'scp');
  if (scp) {
    sbiServers(scp).forEach(ip => add({ ip, service: 'SCP', interface: 'SBI server (Nscp)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'All NFs', description: 'All NFs route their SBI calls through SCP — handles load balancing, routing and discovery on their behalf', group: '5G', loopback: lo(ip) }));
    sbiClients(scp, 'nrf').forEach(ip => add({ ip, service: 'SCP', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'SCP registers with NRF and discovers NFs on behalf of other NFs', group: '5G', loopback: lo(ip) }));
    metricsServers(scp).forEach(ip => add({ ip, service: 'SCP', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes SCP metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── SEPP (N32 roaming) ──
  const sepp = nfOf(configs, 'sepp1', 'sepp');
  if (sepp) {
    sbiServers(sepp).forEach(ip => add({ ip, service: 'SEPP', interface: 'SBI server (Nsepp)', protocol: 'HTTP/2', port: '7777', direction: 'server', connects_to: 'Internal NFs', description: 'Internal SBI server used for SEPP\'s own NF registration/discovery', group: '5G', loopback: lo(ip) }));
    sbiClients(sepp, 'nrf').forEach(ip => add({ ip, service: 'SEPP', interface: 'SBI client → NRF', protocol: 'HTTP/2', port: '7777', direction: 'client', connects_to: 'NRF', description: 'SEPP registers with NRF', group: '5G', loopback: lo(ip) }));
    (sepp?.n32?.server || []).forEach((s: YamlEndpoint) => {
      if (!s.address) return;
      add({ ip: s.address, service: 'SEPP', interface: 'N32-c handshake server', protocol: 'HTTPS', port: String(s.port || 7777), direction: 'server', connects_to: 'Roaming partner SEPP', description: 'Partner SEPP dials this to negotiate the N32 security association (TLS or PRINS) before roaming signaling starts', group: '5G', loopback: lo(s.address) });
      const n32f = s.n32f;
      if (n32f?.address) {
        add({ ip: n32f.address, service: 'SEPP', interface: 'N32-f message forwarding', protocol: 'HTTPS', port: String(n32f.port || 7777), direction: 'server', connects_to: 'Roaming partner SEPP', description: 'Actual inter-PLMN SBI message forwarding once the N32-c handshake completes — roaming AMF/UDM/etc. traffic rides this connection', group: '5G', loopback: lo(n32f.address) });
      }
    });
    (sepp?.n32?.client?.sepp || []).forEach((c: YamlEndpoint) => {
      if (!c.uri) return;
      let host = '';
      try { host = new URL(c.uri).hostname; } catch { host = c.uri; }
      if (!host) return;
      add({ ip: host, service: 'SEPP', interface: 'N32-c client', protocol: 'HTTPS', port: '7777', direction: 'client', connects_to: c.receiver || 'Roaming partner SEPP', description: `This SEPP dials the roaming partner (${c.receiver || 'peer'}) to establish the N32 security association`, group: '5G', loopback: lo(host) });
    });
    metricsServers(sepp).forEach(ip => add({ ip, service: 'SEPP', interface: 'Metrics (Prometheus)', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus', description: 'Prometheus scrapes SEPP metrics', group: '5G', loopback: lo(ip) }));
  }

  // ── IMS (VoLTE) ──────────────────────────────────────────────────────────────
  const ims = configs?._ims as { pcscfIp?: string; pcscfPort?: number; icscfIp?: string; icscfPort?: number; scscfIp?: string; scscfPort?: number; rtpEngineIp?: string; dnsIp?: string } | null | undefined;
  if (ims?.pcscfIp) {
    const pIp = ims.pcscfIp;
    const pPort = String(ims.pcscfPort || 5060);
    const iIp = ims.icscfIp!;
    const iPort = String(ims.icscfPort || 5060);
    const sIp = ims.scscfIp!;
    const sPort = String(ims.scscfPort || 5060);
    const hssIp = '127.0.0.1';

    add({ ip: pIp, service: 'P-CSCF', interface: 'SIP (UE→P-CSCF)', protocol: 'UDP/TCP', port: pPort, direction: 'server', connects_to: 'UE', description: 'UEs dial here first for VoLTE SIP REGISTER and INVITE — P-CSCF IP is delivered to the UE via IMS APN', group: 'IMS', loopback: lo(pIp) });
    add({ ip: pIp, service: 'P-CSCF', interface: 'SIP-TLS (UE→P-CSCF)', protocol: 'TCP/TLS', port: '5061', direction: 'server', connects_to: 'UE', description: 'Secure SIP over TLS — some UEs use TLS for signaling encryption instead of plain SIP', group: 'IMS', loopback: lo(pIp) });
    add({ ip: pIp, service: 'P-CSCF', interface: 'Rx Diameter (→PCRF)', protocol: 'TCP', port: '3871', direction: 'client', connects_to: 'PCRF', description: 'P-CSCF dials PCRF Rx interface to authorize IMS bearers and install QoS rules for voice calls', group: 'IMS', loopback: lo(pIp) });
    if (iIp) {
      add({ ip: iIp, service: 'I-CSCF', interface: 'SIP server', protocol: 'UDP/TCP', port: iPort, direction: 'server', connects_to: 'P-CSCF', description: 'P-CSCF forwards initial REGISTER/INVITE here; I-CSCF queries HSS to assign the S-CSCF', group: 'IMS', loopback: lo(iIp) });
      add({ ip: iIp, service: 'I-CSCF', interface: 'Cx Diameter (→HSS)', protocol: 'TCP', port: '3869', direction: 'client', connects_to: 'PyHSS', description: 'I-CSCF sends UAR (User-Authorization-Request) and LIR (Location-Info-Request) to HSS for S-CSCF selection', group: 'IMS', loopback: lo(iIp) });
    }
    if (sIp) {
      add({ ip: sIp, service: 'S-CSCF', interface: 'SIP server', protocol: 'UDP/TCP', port: sPort, direction: 'server', connects_to: 'I-CSCF / P-CSCF', description: 'Anchor CSCF — handles REGISTER, maintains contact bindings, routes calls for registered UEs', group: 'IMS', loopback: lo(sIp) });
      add({ ip: sIp, service: 'S-CSCF', interface: 'Cx Diameter (→HSS)', protocol: 'TCP', port: '3870', direction: 'client', connects_to: 'PyHSS', description: 'S-CSCF sends MAR (Multimedia-Auth-Request) and SAR (Server-Assignment-Request) to HSS', group: 'IMS', loopback: lo(sIp) });
    }
    add({ ip: hssIp, service: 'PyHSS', interface: 'Cx Diameter server', protocol: 'TCP', port: '3868', direction: 'server', connects_to: 'I-CSCF, S-CSCF', description: 'IMS Home Subscriber Server — responds to Cx requests from I-CSCF and S-CSCF for auth and subscriber data', group: 'IMS', loopback: lo(hssIp) });
    if (ims.rtpEngineIp) {
      add({ ip: ims.rtpEngineIp, service: 'RTPengine', interface: 'NGCP (Kamailio→RTPengine)', protocol: 'UDP', port: '2223', direction: 'server', connects_to: 'P-CSCF / S-CSCF', description: 'Kamailio instructs RTPengine to proxy RTP voice streams for NAT traversal and transcoding', group: 'IMS', loopback: lo(ims.rtpEngineIp) });
    }
    if (ims.dnsIp) {
      add({ ip: ims.dnsIp, service: 'BIND9 (IMS DNS)', interface: 'DNS', protocol: 'UDP', port: '53', direction: 'server', connects_to: 'UE / Kamailio', description: 'IMS DNS — provides SRV and NAPTR records for IMS realm routing (pcscf, icscf, scscf FQDNs)', group: 'IMS', loopback: lo(ims.dnsIp) });
    }
  }

  // ── SMS (SGs) — osmo-hlr / osmo-msc, shared with the 2G/3G modules ──────────
  const sms = configs?._sms as { installed?: boolean; currentConfig?: { mscBindIp?: string; hlrBindIp?: string; mmeLocalIp?: string } } | null | undefined;
  if (sms?.installed && sms.currentConfig) {
    const { mscBindIp, hlrBindIp } = sms.currentConfig;
    if (hlrBindIp) add({ ip: hlrBindIp, service: 'osmo-hlr', interface: 'GSUP', protocol: 'TCP', port: '4222', direction: 'server', connects_to: 'osmo-msc, osmo-sgsn', description: 'Subscriber database shared by SMS-over-SGs, 2G CS/GPRS, and 3G — MSC and SGSN both query this over GSUP for auth vectors and subscriber profile', group: 'Shared', loopback: lo(hlrBindIp) });
    if (mscBindIp) add({ ip: mscBindIp, service: 'osmo-msc', interface: 'SGs-AP (via osmo-stp)', protocol: 'SCTP', port: '29118', direction: 'server', connects_to: 'MME', description: 'MME\'s SGs-AP peer — carries SMS-over-SGs and CSFB signaling between the 4G core and the 2G/3G MSC', group: '4G', loopback: lo(mscBindIp) });
  }

  // ── MMS (VectorCore MMSC) ────────────────────────────────────────────────────
  const mms = configs?._mms as { installed?: boolean; currentConfig?: { mm1PublicIp?: string } } | null | undefined;
  if (mms?.installed && mms.currentConfig?.mm1PublicIp) {
    add({ ip: mms.currentConfig.mm1PublicIp, service: 'VectorCore MMSC', interface: 'MM1 (via MSISDN proxy)', protocol: 'HTTP', port: '8002', direction: 'server', connects_to: 'UE (over GGSN/PGW data)', description: 'UEs POST MM1 PDUs here over their data APN — a small Go reverse proxy in front resolves sender MSISDN from the UE\'s Framed-Routing IP and injects it as X-MSISDN before forwarding to VectorCore', group: 'Shared', loopback: lo(mms.currentConfig.mm1PublicIp) });
  }

  // ── Voice Gateway (Asterisk / PSTN + real external SIP trunk) ───────────────
  const pstn = configs?._pstn as { installed?: boolean; currentConfig?: { asteriskIp?: string; externalTrunk?: { enabled?: boolean; bindIp?: string; bindPort?: number; providerHost?: string; providerPort?: number; providerCidr?: string } } } | null | undefined;
  if (pstn?.installed && pstn.currentConfig?.asteriskIp) {
    const asteriskIp = pstn.currentConfig.asteriskIp;
    add({ ip: asteriskIp, service: 'Voice Gateway (Asterisk)', interface: 'SIP internal trunk', protocol: 'UDP', port: '5060', direction: 'server', connects_to: 'S-CSCF, Asterisk-2G', description: 'S-CSCF\'s dispatcher forwards unregistered-number INVITEs here (via I-CSCF) for short-code/MSISDN calls; Asterisk-2G reaches this same trunk for Cross-RAN Calling', group: 'IMS', loopback: lo(asteriskIp) });
    const ext = pstn.currentConfig.externalTrunk;
    if (ext?.enabled && ext.bindIp) {
      add({ ip: ext.bindIp, service: 'Voice Gateway (Asterisk)', interface: 'SIP external trunk (real DID)', protocol: 'UDP', port: String(ext.bindPort || 5060), direction: 'server', connects_to: ext.providerHost || 'SIP provider', description: `Real external SIP trunk — carries real inbound DID calls (mapped to any subscriber, any RAN tech) and real outbound calls (subscriber's own MSISDN as caller ID); firewall-restricted to ${ext.providerCidr || 'the configured provider CIDR'} only`, group: 'IMS', loopback: lo(ext.bindIp) });
      if (ext.providerHost) {
        add({ ip: ext.providerHost, service: 'Voice Gateway (Asterisk)', interface: 'SIP client → external trunk', protocol: 'UDP', port: String(ext.providerPort || 5060), direction: 'client', connects_to: 'External SIP provider', description: 'Asterisk dials the provider\'s SIP endpoint for outbound calls to any number that isn\'t a known subscriber MSISDN or internal short code', group: 'IMS', loopback: lo(ext.providerHost) });
      }
    }
  }

  // ── Asterisk-2G (2G voice B2BUA, Cross-RAN Calling peer) ────────────────────
  const ast2g = configs?._asterisk2g as { installed?: boolean; bindIp?: string; bindPort?: number; sipConnPeer?: { ip: string; port: number } | null } | null | undefined;
  if (ast2g?.installed && ast2g.bindIp) {
    add({ ip: ast2g.bindIp, service: 'Asterisk-2G', interface: 'SIP (2G voice B2BUA)', protocol: 'UDP', port: String(ast2g.bindPort || 5060), direction: 'server', connects_to: 'osmo-sip-connector, Voice Gateway', description: 'Isolated Asterisk instance that loops a 2G call back through osmo-sip-connector so both legs get real TCH-assigned audio (osmo-msc\'s own built-in handler completes signaling but never bridges RTP); also the Cross-RAN Calling peer for the Voice Gateway trunk', group: 'Shared', loopback: lo(ast2g.bindIp) });
    if (ast2g.sipConnPeer?.ip) {
      add({ ip: ast2g.sipConnPeer.ip, service: 'Asterisk-2G', interface: 'SIP client → osmo-sip-connector', protocol: 'UDP', port: String(ast2g.sipConnPeer.port || 5060), direction: 'client', connects_to: 'osmo-sip-connector', description: 'Asterisk-2G dials osmo-sip-connector to page the second 2G phone via MNCC External mode', group: 'Shared', loopback: lo(ast2g.sipConnPeer.ip) });
    }
  }

  // ── 2G GSM (Osmocom: osmo-bsc/bts/pcu/sgsn/ggsn) ────────────────────────────
  const gsm = configs?._gsm as { installedOnDisk?: boolean; configured?: boolean; gprsEnabled?: boolean; bscMgwBindIp?: string; mscMgwBindIp?: string; mgwRtpBindIp?: string; sgsnGtpLocalIp?: string; ggsnGtpBindIp?: string; sip?: { configured?: boolean; localIp?: string; localPort?: number; remoteHost?: string; remotePort?: number } } | null | undefined;
  if (gsm?.installedOnDisk && gsm.configured) {
    if (gsm.bscMgwBindIp) add({ ip: gsm.bscMgwBindIp, service: 'GSM/2G (osmo-bsc MGW)', interface: 'MGCP (BSC media gateway)', protocol: 'UDP', port: '2427', direction: 'server', connects_to: 'osmo-bsc', description: 'Dedicated OsmoMGW instance switching TCH audio for 2G calls at the BSC side', group: 'Shared', loopback: lo(gsm.bscMgwBindIp) });
    if (gsm.mscMgwBindIp) add({ ip: gsm.mscMgwBindIp, service: 'GSM/2G (osmo-msc MGW)', interface: 'MGCP (MSC media gateway)', protocol: 'UDP', port: '2427', direction: 'server', connects_to: 'osmo-msc', description: 'Dedicated OsmoMGW instance switching TCH audio for 2G calls at the MSC side', group: 'Shared', loopback: lo(gsm.mscMgwBindIp) });
    if (gsm.mgwRtpBindIp) add({ ip: gsm.mgwRtpBindIp, service: 'GSM/2G (osmo-*-mgw)', interface: 'RTP media', protocol: 'UDP', port: '16384-16388', direction: 'server', connects_to: 'BTS / Asterisk-2G', description: 'RTP bearer address advertised by the 2G media gateways for real call audio', group: 'Shared', loopback: lo(gsm.mgwRtpBindIp) });
    if (gsm.gprsEnabled && gsm.sgsnGtpLocalIp) add({ ip: gsm.sgsnGtpLocalIp, service: 'osmo-sgsn', interface: 'Gn GTP (to GGSN)', protocol: 'UDP', port: '2123/2152', direction: 'client', connects_to: 'osmo-ggsn', description: '2G packet-switched (GPRS/EDGE) core — SGSN\'s own GTP address toward the GGSN', group: 'Shared', loopback: lo(gsm.sgsnGtpLocalIp) });
    if (gsm.gprsEnabled && gsm.ggsnGtpBindIp) add({ ip: gsm.ggsnGtpBindIp, service: 'osmo-ggsn', interface: 'Gn GTP-U', protocol: 'UDP', port: '2152', direction: 'server', connects_to: 'osmo-sgsn', description: '2G packet data gateway — terminates GPRS/EDGE PDP contexts and NATs UE data to the internet-facing interface', group: 'Shared', loopback: lo(gsm.ggsnGtpBindIp) });
    if (gsm.sip?.configured && gsm.sip.localIp) {
      add({ ip: gsm.sip.localIp, service: 'osmo-sip-connector', interface: 'SIP (MNCC External)', protocol: 'UDP', port: String(gsm.sip.localPort || 5060), direction: 'server', connects_to: 'osmo-msc, operator-chosen remote', description: 'Bridges osmo-msc\'s MNCC socket to real SIP once MNCC mode is set to External — required for any 2G call to carry real audio', group: 'Shared', loopback: lo(gsm.sip.localIp) });
      if (gsm.sip.remoteHost) add({ ip: gsm.sip.remoteHost, service: 'osmo-sip-connector', interface: 'SIP client → remote', protocol: 'UDP', port: String(gsm.sip.remotePort || 5060), direction: 'client', connects_to: 'Asterisk-2G (or operator-chosen SIP peer)', description: 'osmo-sip-connector dials this remote SIP peer to complete the second leg of a 2G call', group: 'Shared', loopback: lo(gsm.sip.remoteHost) });
    }
  }

  // ── 3G UMTS (OsmoHNBGW) ──────────────────────────────────────────────────────
  const hnbgw = configs?._hnbgw as { installedOnDisk?: boolean; configured?: boolean; iuhLocalIp?: string; iuhLocalPort?: number; mgwBindIp?: string; mgwRtpBindIp?: string } | null | undefined;
  if (hnbgw?.installedOnDisk && hnbgw.configured && hnbgw.iuhLocalIp) {
    add({ ip: hnbgw.iuhLocalIp, service: 'OsmoHNBGW', interface: 'Iuh (SCTP, HNBAP/RUA)', protocol: 'SCTP', port: String(hnbgw.iuhLocalPort || 29169), direction: 'server', connects_to: '3G femtocell (HNB)', description: 'A real or virtual Home NodeB (3G femtocell) dials this to register and carry IuCS/IuPS signaling, bridged onward to osmo-msc and osmo-sgsn over the existing osmo-stp', group: 'Shared', loopback: lo(hnbgw.iuhLocalIp) });
    if (hnbgw.mgwBindIp) add({ ip: hnbgw.mgwBindIp, service: 'OsmoHNBGW (dedicated MGW)', interface: 'MGCP', protocol: 'UDP', port: '2427', direction: 'server', connects_to: 'OsmoHNBGW', description: 'Third, dedicated OsmoMGW instance switching 3G call audio — own loopback, independent of the 2G module\'s MGW instances', group: 'Shared', loopback: lo(hnbgw.mgwBindIp) });
    if (hnbgw.mgwRtpBindIp) add({ ip: hnbgw.mgwRtpBindIp, service: 'OsmoHNBGW (dedicated MGW)', interface: 'RTP media', protocol: 'UDP', port: '16384-16388', direction: 'server', connects_to: 'HNB', description: 'RTP bearer address for 3G call audio', group: 'Shared', loopback: lo(hnbgw.mgwRtpBindIp) });
  }

  // ── VoWiFi (ePDG) ─────────────────────────────────────────────────────────────
  const vowifi = configs?._vowifi as { installedOnDisk?: boolean; configured?: boolean; epdgIp?: string | null; aaaListenIp?: string | null; aaaFqdn?: string | null } | null | undefined;
  if (vowifi?.installedOnDisk && vowifi.configured) {
    if (vowifi.epdgIp) add({ ip: vowifi.epdgIp, service: 'ePDG (VoWiFi)', interface: 'IKEv2/IPsec', protocol: 'UDP', port: '500/4500', direction: 'server', connects_to: 'UE (over Wi-Fi)', description: 'UEs on Wi-Fi dial this to establish an IPsec tunnel into the EPC — the VoWiFi equivalent of an eNodeB\'s S1 termination', group: 'IMS', loopback: lo(vowifi.epdgIp) });
    if (vowifi.aaaListenIp) add({ ip: vowifi.aaaListenIp, service: 'VoWiFi AAA', interface: 'Diameter S6b/SWm', protocol: 'SCTP', port: '3868', direction: 'server', connects_to: 'ePDG, SMF', description: `VoWiFi AAA server${vowifi.aaaFqdn ? ` (${vowifi.aaaFqdn})` : ''} — authenticates the UE's Wi-Fi attach and authorizes the PDN connection via SMF's S6b peer`, group: 'IMS', loopback: lo(vowifi.aaaListenIp) });
  }

  // ── Security Gateway (SecGW) ─────────────────────────────────────────────────
  const secgw = configs?._secgw as { installedOnDisk?: boolean; configured?: boolean; gatewayIp?: string | null; gatewayFqdn?: string | null; poolCidr?: string | null; activeTunnelCount?: number } | null | undefined;
  if (secgw?.installedOnDisk && secgw.configured && secgw.gatewayIp) {
    add({ ip: secgw.gatewayIp, service: 'SecGW', interface: 'IKEv2/IPsec', protocol: 'UDP', port: '500/4500', direction: 'server', connects_to: 'Radios (eNB/gNB)', description: `Radios establish an IPsec ESP tunnel here before their S1AP/NGAP/GTP traffic reaches the core${secgw.gatewayFqdn ? ` — advertised as ${secgw.gatewayFqdn}` : ''}${secgw.poolCidr ? `; per-radio tunnel addresses assigned from ${secgw.poolCidr}` : ''}${typeof secgw.activeTunnelCount === 'number' ? ` (${secgw.activeTunnelCount} active tunnel${secgw.activeTunnelCount === 1 ? '' : 's'})` : ''}`, group: 'Shared', loopback: lo(secgw.gatewayIp) });
  }

  // ── SigScale OCS (Diameter Gy/Ro charging) ───────────────────────────────────
  const ocs = configs?._ocs as { installed?: boolean; currentConfig?: { bindIp?: string; httpPort?: number; originHost?: string } } | null | undefined;
  if (ocs?.installed && ocs.currentConfig?.bindIp) {
    add({ ip: ocs.currentConfig.bindIp, service: 'SigScale OCS', interface: 'Diameter Gy/Ro', protocol: 'SCTP/TCP', port: '3868', direction: 'server', connects_to: 'SMF (Gy), S-CSCF (Ro)', description: `Real-time prepaid credit-control — SMF's native Gy client charges data sessions, S-CSCF's ims_charging module charges voice minutes, both over this one Diameter Application-Id 4 listener${ocs.currentConfig.originHost ? ` (Origin-Host ${ocs.currentConfig.originHost})` : ''}`, group: 'Shared', loopback: lo(ocs.currentConfig.bindIp) });
    if (ocs.currentConfig.httpPort) add({ ip: ocs.currentConfig.bindIp, service: 'SigScale OCS', interface: 'HTTP (Polymer GUI/REST)', protocol: 'HTTP', port: String(ocs.currentConfig.httpPort), direction: 'server', connects_to: 'Operator browser', description: 'OCS\'s own web GUI and REST API — rating plans, balances, and subscriber products are managed directly here, not reimplemented in this NMS', group: 'Shared', loopback: lo(ocs.currentConfig.bindIp) });
  }

  // deduplicate
  const seen = new Set<string>();
  return rows.filter(r => {
    const key = `${r.ip}|${r.service}|${r.interface}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ── buildConnectionPairs ──────────────────────────────────────────────────────

export function buildConnectionPairs(rows: IPRow[]): ConnectionPair[] {
  // Helper: find IP for a service+interface keyword
  // findIp returns undefined when there is no such row; ip() renders the dash.
  // Keeping those separate matters: ip() used to return '—' directly, and since
  // '—' is TRUTHY every `ip(a) || ip(b)` fallback below was dead code that could
  // only ever yield the dash.
  const findIp = (service: string, ifaceKeyword: string, dir?: 'server' | 'client'): string | undefined =>
    rows.find(r =>
      r.service === service &&
      r.interface.toLowerCase().includes(ifaceKeyword.toLowerCase()) &&
      (dir ? r.direction === dir : true)
    )?.ip;

  const ip = (service: string, ifaceKeyword: string, dir?: 'server' | 'client'): string =>
    findIp(service, ifaceKeyword, dir) ?? '—';

  // Helper: find ALL matching IPs (for multi-entry clients like SMF pfcp client upf)
  const ips = (service: string, ifaceKeyword: string, dir?: 'server' | 'client'): IPRow[] =>
    rows.filter(r =>
      r.service === service &&
      r.interface.toLowerCase().includes(ifaceKeyword.toLowerCase()) &&
      (dir ? r.direction === dir : true)
    );

  const pairs: ConnectionPair[] = [];
  const add = (p: ConnectionPair) => pairs.push(p);

  // ── Helper to add a pair only when both IPs exist ──
  const pair = (
    group: '4G' | '5G' | 'Shared' | 'IMS',
    iface: string,
    proto: string,
    port: string,
    clientSvc: string,
    clientIP: string,
    serverSvc: string,
    serverIP: string,
    desc: string,
  ) => {
    if (clientIP === '—' && serverIP === '—') return;
    add({ interface: iface, protocol: proto, port, clientService: clientSvc, clientIP, serverService: serverSvc, serverIP, description: desc, group });
  };

  // ═══════════════════════════════════════════════════════════════════
  // 4G EPC
  // ═══════════════════════════════════════════════════════════════════

  // S6a: MME ←→ HSS (Diameter)
  pair('4G', 'S6a Diameter', 'SCTP', '3868',
    'MME',  ip('MME',  's6a', 'client'),
    'HSS',  ip('HSS',  's6a', 'server'),
    'MME dials HSS to authenticate subscribers and download profiles (IMSI, keys, QoS)');

  // S11: MME ←→ SGW-C (GTPv2-C)
  pair('4G', 'S11 GTPv2-C', 'UDP', '2123',
    'SGW-C', ip('SGW-C', 's11', 'client'),
    'MME',   ip('MME',   's11', 'server'),
    'SGW-C dials MME — bearer setup/modify/release signaling for UE attach and handover');

  // S1-MME: eNodeB → MME (S1AP control plane)
  pair('4G', 'S1-MME (S1AP)', 'SCTP', '36412',
    'eNodeB', '(eNodeB IP)',
    'MME',    ip('MME', 's1ap', 'server'),
    'eNodeBs dial MME to attach, register, and control UEs — all 4G control plane signaling');

  // S5/S8c: SGW-C → SMF/PGW-C (GTPv2-C for bearer creation)
  pair('4G', 'S5/S8 GTPv2-C', 'UDP', '2123',
    'SGW-C',    findIp('SGW-C', 's5', 'client') ?? ip('SGW-C', 's11', 'client'),
    'SMF/PGW-C', ip('SMF/PGW-C', 's5', 'server'),
    'SGW-C dials PGW/SMF to create/modify/delete S5 bearers (PDN connection setup)');

  // Gx: SMF/PGW-C → PCRF (Diameter policy)
  pair('4G', 'Gx Diameter', 'SCTP', '3868',
    'SMF/PGW-C', ip('SMF/PGW-C', 'gtpc', 'server'),  // PGW-C src
    'PCRF',      ip('PCRF', 'gx', 'server'),
    'PGW/SMF dials PCRF to install QoS policies and charging rules per UE session');

  // Gxc/Sxa: SGW-C → SGW-U (PFCP)
  // Each SGW-U entry in SGW-C pfcp.client.sgwu is a separate connection
  ips('SGW-C', 'pfcp client', 'client').forEach(r => {
    const label = r.connects_to || 'SGW-U';
    const sgwuPfcpIP = r.ip;
    const sgwcPfcpIP = ip('SGW-C', 'pfcp server', 'server');
    add({
      interface: 'Gxc/Sxa PFCP', protocol: 'UDP', port: '8805',
      clientService: 'SGW-C', clientIP: sgwcPfcpIP,
      serverService: label,   serverIP: sgwuPfcpIP,
      description: `SGW-C programs ${label} with PDR/FAR session rules for each UE bearer`,
      group: '4G',
    });
  });

  // Sxa reverse: SGW-U → SGW-C (if sgwu has pfcp.client.sgwc)
  const sgwuSgwcClient = ip('SGW-U', 'pfcp client', 'client');
  if (sgwuSgwcClient && sgwuSgwcClient !== '—') {
    pair('4G', 'Gxc/Sxa PFCP (re-assoc)', 'UDP', '8805',
      'SGW-U', ip('SGW-U', 'pfcp server', 'server'),
      'SGW-C', sgwuSgwcClient,
      'SGW-U proactively dials SGW-C on startup to register and re-associate after restart');
  }

  // S1-U: eNodeB → SGW-U (GTP-U user plane)
  pair('4G', 'S1-U GTP-U', 'UDP', '2152',
    'eNodeB', '(eNodeB IP)',
    'SGW-U',  ip('SGW-U', 's1-u', 'server'),
    'eNodeBs send UE user data packets to SGW-U encapsulated in GTP — this is the S1-U endpoint on the eNodeB config');

  // S5-U: SGW-U → UPF/PGW-U (GTP-U user plane)
  pair('4G', 'S5/S8 GTP-U', 'UDP', '2152',
    'SGW-U',     ip('SGW-U',     's1-u', 'server'),
    'UPF/PGW-U', findIp('SMF/PGW-U', 's5', 'server') ?? ip('UPF', 'gtp-u', 'server'),
    'SGW-U relays UE GTP packets to the PGW-U/UPF over the S5/S8 interface for internet breakout');

  // SGs-AP: MME → MSC/VLR (if configured)
  const sgsap = rows.find(r =>
    r.service === 'MME' &&
    r.interface.toLowerCase().includes('sgs') &&
    // buildIPTable emits a placeholder row labelled 'SGs-AP (not configured)'
    // carrying the default 127.0.0.2. Matching on 'sgs' alone picked that up
    // and reported a configured SGs-AP link that does not exist.
    !r.interface.toLowerCase().includes('not configured') &&
    r.direction === 'server',
  )?.ip;
  if (sgsap) {
    pair('4G', 'SGs-AP', 'SCTP', '29118',
      'MSC/VLR', '(MSC IP)',
      'MME',     sgsap,
      'MSC/VLR dials MME for circuit-switched fallback (CSFB) voice call paging and location');
  }

  // ═══════════════════════════════════════════════════════════════════
  // 5G NR Core
  // ═══════════════════════════════════════════════════════════════════

  // N2: gNodeB → AMF (NGAP)
  pair('5G', 'N2 NGAP', 'SCTP', '38412',
    'gNodeB', '(gNodeB IP)',
    'AMF',    ip('AMF', 'ngap', 'server'),
    'gNodeBs dial AMF to register and control 5G UE sessions — registration, PDU sessions, handover, paging');

  // N11: AMF ↔ SMF
  pair('5G', 'N11 SBI (AMF→SMF)', 'HTTP/2', '7777',
    'AMF', ip('AMF', 'sbi server', 'server'),
    'SMF', ip('SMF', 'sbi server', 'server'),
    'AMF calls SMF (N11) to create/modify/release PDU sessions when UEs attach or switch slices');

  // N8: AMF → UDM
  pair('5G', 'N8 SBI (AMF→UDM)', 'HTTP/2', '7777',
    'AMF', ip('AMF', 'sbi server', 'server'),
    'UDM', ip('UDM', 'sbi server', 'server'),
    'AMF calls UDM (N8) to download subscriber data and Access and Mobility Subscription data');

  // N12: AMF → AUSF
  pair('5G', 'N12 SBI (AMF→AUSF)', 'HTTP/2', '7777',
    'AMF',  ip('AMF',  'sbi server', 'server'),
    'AUSF', ip('AUSF', 'sbi server', 'server'),
    'AMF calls AUSF (N12) to authenticate 5G UEs using 5G-AKA or EAP-AKA procedures');

  // N15: AMF → PCF
  pair('5G', 'N15 SBI (AMF→PCF)', 'HTTP/2', '7777',
    'AMF', ip('AMF', 'sbi server', 'server'),
    'PCF', ip('PCF', 'sbi server', 'server'),
    'AMF calls PCF (N15) to get AM (Access and Mobility) policies for UEs');

  // N7: SMF → PCF
  pair('5G', 'N7 SBI (SMF→PCF)', 'HTTP/2', '7777',
    'SMF', ip('SMF', 'sbi server', 'server'),
    'PCF', ip('PCF', 'sbi server', 'server'),
    'SMF calls PCF (N7) to get session management policies and QoS rules per PDU session');

  // N10: SMF → UDM
  pair('5G', 'N10 SBI (SMF→UDM)', 'HTTP/2', '7777',
    'SMF', ip('SMF', 'sbi server', 'server'),
    'UDM', ip('UDM', 'sbi server', 'server'),
    'SMF calls UDM (N10) to get Session Management Subscription data for the UE');

  // N13: AUSF → UDM
  pair('5G', 'N13 SBI (AUSF→UDM)', 'HTTP/2', '7777',
    'AUSF', ip('AUSF', 'sbi server', 'server'),
    'UDM',  ip('UDM',  'sbi server', 'server'),
    'AUSF calls UDM (N13) to get authentication vectors (5G HE AV) for UE authentication');

  // N35: UDM → UDR
  pair('5G', 'N35 SBI (UDM→UDR)', 'HTTP/2', '7777',
    'UDM', ip('UDM', 'sbi server', 'server'),
    'UDR', ip('UDR', 'sbi server', 'server'),
    'UDM calls UDR (N35) to read/write subscriber data from the Unified Data Repository');

  // N36: PCF → UDR
  pair('5G', 'N36 SBI (PCF→UDR)', 'HTTP/2', '7777',
    'PCF', ip('PCF', 'sbi server', 'server'),
    'UDR', ip('UDR', 'sbi server', 'server'),
    'PCF calls UDR (N36) to read policy data and subscriber policy profiles from the repository');

  // Nnssf: AMF → NSSF
  const nssfIP = ip('NSSF', 'sbi server', 'server');
  if (nssfIP && nssfIP !== '—') {
    pair('5G', 'Nnssf SBI (AMF→NSSF)', 'HTTP/2', '7777',
      'AMF',  ip('AMF', 'sbi server', 'server'),
      'NSSF', nssfIP,
      'AMF calls NSSF (Nnssf) to select the correct network slice for a UE based on requested NSSAI');
  }

  // Nbsf: PCF → BSF
  const bsfIP = ip('BSF', 'sbi server', 'server');
  if (bsfIP && bsfIP !== '—') {
    pair('5G', 'Nbsf SBI (PCF→BSF)', 'HTTP/2', '7777',
      'PCF', ip('PCF', 'sbi server', 'server'),
      'BSF', bsfIP,
      'PCF calls BSF (Nbsf) to register PCF bindings so other NFs can discover the right PCF for a UE');
  }

  // NRF registration: each NF → NRF
  const nrfIP = ip('NRF', 'sbi server', 'server');
  if (nrfIP && nrfIP !== '—') {
    // UPF is deliberately absent: it speaks PFCP and GTP-U only, has no `sbi`
    // section in upf.yaml, and so never registers with the NRF.
    const nfsWithNrf = ['AMF','SMF','AUSF','UDM','UDR','PCF','NSSF','BSF','SCP'];
    nfsWithNrf.forEach(nf => {
      const nfIP = findIp(nf, 'sbi server', 'server');
      if (nfIP) {
        add({
          interface: 'NRF Registration (Nnrf)', protocol: 'HTTP/2', port: '7777',
          clientService: nf, clientIP: nfIP,
          serverService: 'NRF', serverIP: nrfIP,
          description: `${nf} registers with NRF on startup and queries NRF to discover other NFs`,
          group: '5G',
        });
      }
    });
  }

  // N4: SMF → each UPF (PFCP)
  ips('SMF', 'pfcp client', 'client').forEach(r => {
    const label = r.connects_to || 'UPF';
    add({
      interface: 'N4 PFCP', protocol: 'UDP', port: '8805',
      clientService: 'SMF', clientIP: ip('SMF', 'pfcp server', 'server'),
      serverService: label, serverIP: r.ip,
      description: `SMF programs ${label} with PDR/FAR/URR session rules for every UE PDU session`,
      group: '5G',
    });
  });

  // N4 reverse: UPF → SMF (if upf has pfcp.client.smf)
  const upfSmfClient = ip('UPF', 'pfcp client', 'client');
  if (upfSmfClient && upfSmfClient !== '—') {
    pair('5G', 'N4 PFCP (UPF→SMF)', 'UDP', '8805',
      'UPF', ip('UPF', 'pfcp server', 'server'),
      'SMF', upfSmfClient,
      'UPF proactively dials SMF on startup to register PFCP association');
  }

  // N3: gNodeB → UPF (GTP-U user plane)
  const upfGtpuIP = ip('UPF', 'gtp-u', 'server');
  if (upfGtpuIP && upfGtpuIP !== '—') {
    pair('Shared', 'N3 GTP-U', 'UDP', '2152',
      'gNodeB', '(gNodeB IP)',
      'UPF',    upfGtpuIP,
      'gNodeBs send UE user data to UPF encapsulated in GTP-U — the N3 GTP-U address is configured on the gNodeB');
  }

  // ═══════════════════════════════════════════════════════════════════
  // IMS (VoLTE)
  // ═══════════════════════════════════════════════════════════════════

  const pCscfSipIp = ip('P-CSCF', 'sip (ue', 'server');
  if (pCscfSipIp && pCscfSipIp !== '—') {
    pair('IMS', 'SIP (UE→P-CSCF)', 'UDP/TCP', '5060',
      'UE', '(UE IMS IP)',
      'P-CSCF', pCscfSipIp,
      'UE SIP registration and call setup — first hop for all VoLTE IMS signaling');

    const pcrfAddr = ip('PCRF', 'gx', 'server');
    pair('IMS', 'Rx Diameter (P-CSCF→PCRF)', 'TCP', '3871',
      'P-CSCF', pCscfSipIp,
      'PCRF', pcrfAddr,
      'P-CSCF requests IMS bearer authorization and QoS policy from PCRF for each voice call');

    const iCscfIp = ip('I-CSCF', 'sip', 'server');
    if (iCscfIp && iCscfIp !== '—') {
      pair('IMS', 'SIP (P-CSCF→I-CSCF)', 'UDP/TCP', '5060',
        'P-CSCF', pCscfSipIp,
        'I-CSCF', iCscfIp,
        'P-CSCF forwards SIP REGISTER and initial INVITEs to I-CSCF for S-CSCF selection');

      const hssIp = ip('PyHSS', 'cx', 'server');
      pair('IMS', 'Cx Diameter (I-CSCF→HSS)', 'TCP', '3869',
        'I-CSCF', ip('I-CSCF', 'cx', 'client'),
        'PyHSS', hssIp,
        'I-CSCF queries HSS via UAR/LIR to assign and locate the S-CSCF for the subscriber');

      const sCscfIp = ip('S-CSCF', 'sip', 'server');
      if (sCscfIp && sCscfIp !== '—') {
        pair('IMS', 'SIP (I-CSCF→S-CSCF)', 'UDP/TCP', '5060',
          'I-CSCF', iCscfIp,
          'S-CSCF', sCscfIp,
          'I-CSCF routes SIP REGISTER to the assigned S-CSCF to anchor the registration');

        pair('IMS', 'Cx Diameter (S-CSCF→HSS)', 'TCP', '3870',
          'S-CSCF', ip('S-CSCF', 'cx', 'client'),
          'PyHSS', hssIp,
          'S-CSCF requests auth vectors (MAR) and confirms registration (SAR) with HSS');
      }
    }
  }

  // Metrics: each service → Prometheus
  rows.filter(r => r.interface.toLowerCase().includes('metrics') && r.direction === 'server').forEach(r => {
    add({
      interface: 'Prometheus Metrics scrape', protocol: 'HTTP', port: '9090',
      clientService: 'Prometheus', clientIP: '(Prometheus IP)',
      serverService: r.service, serverIP: r.ip,
      description: `Prometheus scrapes ${r.service} metrics endpoint — sessions, UEs, GTP tunnels, registrations`,
      group: r.group,
    });
  });

  // SCP: if configured, NFs → SCP instead of direct NRF
  const scpIP = ip('SCP', 'sbi server', 'server');
  if (scpIP && scpIP !== '—') {
    const nfsWithScp = ['AMF','SMF','AUSF','UDM','UDR','PCF','NSSF','BSF'];
    nfsWithScp.forEach(nf => {
      const nfIP = ip(nf, 'sbi server', 'server');
      if (nfIP && nfIP !== '—') {
        add({
          interface: 'SCP (indirect SBI routing)', protocol: 'HTTP/2', port: '7777',
          clientService: nf, clientIP: nfIP,
          serverService: 'SCP', serverIP: scpIP,
          description: `${nf} routes SBI calls through SCP for load balancing and NF discovery`,
          group: '5G',
        });
      }
    });
  }

  // Deduplicate by interface+clientService+serverService
  const seen = new Set<string>();
  return pairs.filter(p => {
    const key = `${p.interface}|${p.clientService}|${p.serverService}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
