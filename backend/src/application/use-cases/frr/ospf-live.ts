// ── OSPF: reading the live process, and the vtysh argument shape ──────────
//
// Shared by every incremental OSPF writer: Auto-Configuration's L3 mode
// (autoconfig-ospf.ts on the autoconfig-l3-mode branch carries this same
// code and should import it from here on merge) and the module service-dummy
// advertiser (service-ospf.ts). Verbatim from that branch (474e287), so the
// two agree byte for byte about what the live config says.

export interface LiveOspf {
  /** Every `router <proto>` stanza present, in order. */
  protocols: string[];
  ospf: boolean;
  /** Explicit `ospf router-id`, if configured. */
  routerId: string | null;
  networks: Array<{ cidr: string; area: string }>;
  /** Per-interface OSPF settings that running-config renders. */
  interfaces: Map<string, { passive: boolean; priority: number | null }>;
}

/**
 * Reads what the incremental planner needs out of `show running-config`.
 * Indentation-insensitive: vtysh renders one space, frr.conf often has two.
 */
export function parseLiveOspf(runningConfig: string): LiveOspf {
  const out: LiveOspf = { protocols: [], ospf: false, routerId: null, networks: [], interfaces: new Map() };
  let section: 'none' | 'ospf' | 'iface' | 'other' = 'none';
  let iface = '';
  for (const raw of (runningConfig ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('!')) continue;
    const router = /^router\s+(\S+)/.exec(line);
    if (router && !raw.startsWith(' ')) {
      out.protocols.push(router[1]);
      section = router[1] === 'ospf' ? 'ospf' : 'other';
      if (router[1] === 'ospf') out.ospf = true;
      continue;
    }
    const ifm = /^interface\s+(\S+)/.exec(line);
    if (ifm && !raw.startsWith(' ')) {
      section = 'iface';
      iface = ifm[1];
      continue;
    }
    if (line === 'exit' || line === 'end') { section = 'none'; continue; }
    if (section === 'ospf') {
      const rid = /^ospf\s+router-id\s+(\S+)$/.exec(line);
      if (rid) out.routerId = rid[1];
      const net = /^network\s+(\S+)\s+area\s+(\S+)$/.exec(line);
      if (net) out.networks.push({ cidr: net[1], area: net[2] });
    } else if (section === 'iface') {
      const cur = out.interfaces.get(iface) ?? { passive: false, priority: null };
      if (line === 'ip ospf passive') cur.passive = true;
      const pr = /^ip\s+ospf\s+priority\s+(\d+)$/.exec(line);
      if (pr) cur.priority = Number(pr[1]);
      out.interfaces.set(iface, cur);
    }
  }
  return out;
}

/** Flattens commands into `vtysh -c a -c b ...` arguments. */
export function vtyshArgs(commands: string[]): string[] {
  return commands.flatMap(c => ['-c', c]);
}
