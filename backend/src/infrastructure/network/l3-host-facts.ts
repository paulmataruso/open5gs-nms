/**
 * Read-only host facts for Auto-Configuration's L3 mode, plus the two writes
 * it owns (the transit address and the dummy interfaces go through existing
 * helpers; this file only adds the transit bind).
 *
 * Parsers are exported and pure so the safety check can be tested against
 * real captured output instead of a mocked host.
 */

import * as fs from 'fs';
import { nsenter } from './dummy-interface';
import { parseIpAddrShow, ipv4AssignmentsOf, ifaceName } from './ip-json';
import type {
  HostAddressFact, HostRouteFact, OspfRouteFact, L3HostFacts,
} from '../../domain/services/autoconfig-l3';

const IFACE_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,14}$/;
const IP_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Every IPv4 assignment on every interface, from `ip -j -4 addr show`. */
export function parseAllAddresses(stdout: string): HostAddressFact[] {
  const out: HostAddressFact[] = [];
  for (const entry of parseIpAddrShow(stdout)) {
    for (const a of ipv4AssignmentsOf(entry)) out.push({ iface: ifaceName(entry), ip: a.ip, prefix: a.prefix });
  }
  return out;
}

/** `ip -j -4 route show table main`. Entries without a usable `dst` are dropped. */
export function parseRoutes(stdout: string): HostRouteFact[] {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout || '[]'); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: HostRouteFact[] = [];
  for (const raw of parsed) {
    if (typeof raw !== 'object' || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.dst !== 'string') continue;
    // `ip -j` omits the prefix length on a /32 ("10.0.1.5") and writes
    // "default" for 0.0.0.0/0; the planner normalises both.
    out.push({
      dst: r.dst,
      ...(typeof r.dev === 'string' ? { dev: r.dev } : {}),
      ...(typeof r.gateway === 'string' ? { gateway: r.gateway } : {}),
      ...(typeof r.protocol === 'string' ? { protocol: r.protocol } : {}),
    });
  }
  return out;
}

/**
 * `vtysh -c 'show ip ospf route json'`: one key per prefix for network
 * routes (router routes are keyed by a bare router id and skipped). Each
 * next hop is either `directlyAttachedTo` an interface of this router or has
 * an `advertisedRouter`. Format checked against FRR 10.6.1's real output.
 */
export function parseOspfRoutes(stdout: string): OspfRouteFact[] | null {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const out: OspfRouteFact[] = [];
  for (const [prefix, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!prefix.includes('/')) continue;
    if (typeof raw !== 'object' || raw === null) continue;
    const hops = (raw as Record<string, unknown>).nexthops;
    const attached: string[] = [];
    const advertised: string[] = [];
    let unclassified = false;
    for (const h of Array.isArray(hops) ? hops : []) {
      if (typeof h !== 'object' || h === null) continue;
      const hop = h as Record<string, unknown>;
      if (typeof hop.directlyAttachedTo === 'string') attached.push(hop.directlyAttachedTo);
      else if (typeof hop.advertisedRouter === 'string') advertised.push(hop.advertisedRouter);
      else unclassified = true;
    }
    // A next hop we cannot attribute is somebody else's until proven ours.
    if (unclassified || (attached.length === 0 && advertised.length === 0)) advertised.push('(unknown)');
    out.push({ prefix, directlyAttachedTo: attached, advertisedBy: advertised });
  }
  return out;
}

/**
 * Reads everything the L3 safety check needs. Read-only: `ip` show commands
 * and `vtysh show`. The OSPF read is null when there is no OSPF to ask.
 */
export async function readL3HostFacts(): Promise<L3HostFacts> {
  const { stdout: addrs } = await nsenter('ip', ['-j', '-4', 'addr', 'show']);
  const { stdout: routes } = await nsenter('ip', ['-j', '-4', 'route', 'show', 'table', 'main']);
  const ospf = await nsenter('vtysh', ['-c', 'show ip ospf route json'], 15000)
    .then(r => parseOspfRoutes(r.stdout))
    .catch(() => null);
  return { addresses: parseAllAddresses(addrs), routes: parseRoutes(routes), ospfRoutes: ospf };
}

/** True when the interface exists in the host namespace. */
export async function interfaceExists(iface: string): Promise<boolean> {
  if (!IFACE_RE.test(iface)) return false;
  return nsenter('ip', ['-j', 'link', 'show', 'dev', iface]).then(() => true).catch(() => false);
}

/**
 * Brings the transit interface up and gives it its address, live. WITH the
 * prefix route (unlike an L2 secondary address): OSPF needs the connected
 * transit network to reach its neighbour.
 */
export async function bindTransitAddress(iface: string, ip: string, prefix: number): Promise<void> {
  if (!IFACE_RE.test(iface)) throw new Error(`Invalid interface name: ${iface}`);
  if (!IP_RE.test(ip)) throw new Error(`Invalid IP address: ${ip}`);
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) throw new Error(`Invalid prefix: ${prefix}`);
  await nsenter('ip', ['link', 'set', 'dev', iface, 'up']);
  await nsenter('ip', ['addr', 'add', `${ip}/${prefix}`, 'dev', iface]);
}

/** Brings an interface up without addressing it, so duplicate detection can send on it. */
export async function linkUp(iface: string): Promise<void> {
  if (!IFACE_RE.test(iface)) throw new Error(`Invalid interface name: ${iface}`);
  await nsenter('ip', ['link', 'set', 'dev', iface, 'up']);
}

/** The NAT-ed UE pools from smf.yaml, so the guard can prove none is advertised. */
export function readUePools(): string[] {
  try {
    const raw = fs.readFileSync('/proc/1/root/etc/open5gs/smf.yaml', 'utf-8');
    return [...raw.matchAll(/subnet:\s*["']?(\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2})/g)].map(m => m[1]);
  } catch {
    return [];
  }
}
