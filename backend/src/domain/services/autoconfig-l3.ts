/**
 * Auto-Configuration, layer-3 mode — the pure half.
 *
 * The routed design: the management NIC keeps its one management address and
 * gains nothing. Every service address is a /32 on its own dummy interface,
 * drawn deterministically from ONE operator-supplied subnet (a /24 in the
 * normal case), and advertised into OSPF over a separate transit interface.
 * That is the shape of this project's reference host.
 *
 * Everything here is pure: the orchestrator reads the host and feeds the
 * facts in. That is what lets the safety checks — the part that decides
 * whether a subnet may be claimed at all — be tested without a network.
 *
 * Why the address-safety model differs from flat (L2) mode. On a flat segment
 * an address is "in use" when something answers ARP or ICMP for it, so the L2
 * allocator probes. A routed /24 has no segment to probe: nothing on-link will
 * ever answer for it, and an address in it can be live three routers away.
 * The evidence that a routed block is already somebody's is ROUTING evidence,
 * so L3 mode refuses the whole block if any part of it is already in the
 * kernel route table, in OSPF's own route table, or on a local interface.
 */

import { ipToNum, numToIp, ipv4CidrOverlaps, cidrNetworkRange } from './ip-utils';
import {
  AUTOCONFIG_SERVICES, DEFAULT_SECGW_POOL_SIZE, isValidIpv4, type AutoconfigPlan, type PlanError,
} from './autoconfig-plan';

export type AutoconfigMode = 'l2' | 'l3';

/**
 * Dummy interface per service key — the names the reference host uses, so a
 * deployment built by Auto-Configuration looks exactly like one built by hand
 * and every page that already knows these names (FRR, Packet Capture) keeps
 * working. Three of them are also the names the module controllers create in
 * `interfaceMode: 'dummy'` (VoWiFi's `dummy-epdg`, SecGW's `dummy-secgw`,
 * PSTN's `dummy-pstn-ext`), which is what lets those modules own their own
 * interface without fighting this one over it.
 *
 * Names are capped at 15 characters by the kernel (IFNAMSIZ - 1).
 */
export const L3_DUMMY_NAMES: Readonly<Record<string, string>> = {
  amfNgap: 'dummy-amf',
  upfGtpu: 'dummy-upf',
  mmeS1ap: 'dummy-s1mme',
  sgwuGtpu: 'dummy-s1u',
  pcscf: 'dummy-ims',
  mmsc: 'dummy-mmsc',
  dns: 'dummy-dns',
  epdg: 'dummy-epdg',
  secgw: 'dummy-secgw',
  pstnTrunk: 'dummy-pstn-ext',
} as const;

/**
 * The SecGW per-radio pool's own interface.
 *
 * OSPF advertises interface prefixes, so without `redistribute` (which this
 * mode never uses) the only way to advertise the pool as ONE prefix is for an
 * interface to carry it. The pool's NETWORK address goes here with the pool's
 * own mask: `allocatePoolAddress()` never hands out a pool's network or
 * broadcast address, so this address can never collide with a radio's.
 *
 * A separate interface from `dummy-secgw` on purpose: SecGW's Configure
 * re-creates `dummy-secgw` (flushing every address on it) whenever the gateway
 * address is applied, which would silently drop the pool prefix.
 */
export const L3_SECGW_POOL_DUMMY = 'dummy-secgwpool';
export const L3_SECGW_POOL_KEY = 'secgwPool';

export const DEFAULT_OSPF_AREA = '0';
/**
 * 0 on purpose: a new host joining someone's existing transit segment must
 * never become DR or BDR there. It is a service endpoint, not a router that
 * should relay LSAs for every other speaker — and at FRR's default of 1 it can
 * win a BDR election against a DR whose other neighbours are all priority 0
 * (seen on the reference host).
 */
export const DEFAULT_OSPF_PRIORITY = 0;

export interface AutoconfigL3Env {
  serviceSubnet: string | null;
  transitInterface: string | null;
  /** `a.b.c.d/nn` — only used when the transit interface has no IPv4 address yet. */
  transitAddress: string | null;
  ospfArea: string;
  ospfPriority: string;
  /** Null means "use the transit address". */
  ospfRouterId: string | null;
  secgwPoolSize: number;
  skipIpCheck: boolean;
  /**
   * `AUTOCONFIG_L3_SINGLE_NIC=true`: OSPF runs on the management interface
   * itself, peering from its existing address. For a host with one NIC. The
   * service addresses still live on dummies; the management NIC still carries
   * only its management address — nothing is added to it or taken off it.
   */
  singleNic: boolean;
}

/** `AUTOCONFIG_MODE`, defaulting to the flat design. Anything unrecognised is an error, not l2. */
export function readAutoconfigMode(env: Record<string, string | undefined>): { mode: AutoconfigMode; error?: string } {
  const raw = (env.AUTOCONFIG_MODE ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'l2') return { mode: 'l2' };
  if (raw === 'l3') return { mode: 'l3' };
  // Falling back to l2 on a typo would bind service addresses on the
  // management LAN of an operator who asked for the opposite design.
  return { mode: 'l2', error: `AUTOCONFIG_MODE must be "l2" or "l3", not "${env.AUTOCONFIG_MODE}"` };
}

export function readAutoconfigL3Env(env: Record<string, string | undefined>): AutoconfigL3Env {
  const size = Number(env.AUTOCONFIG_SECGW_POOL_SIZE);
  return {
    serviceSubnet: env.AUTOCONFIG_SERVICE_SUBNET?.trim() || null,
    transitInterface: env.AUTOCONFIG_TRANSIT_INTERFACE?.trim() || null,
    transitAddress: env.AUTOCONFIG_TRANSIT_ADDRESS?.trim() || null,
    ospfArea: env.AUTOCONFIG_OSPF_AREA?.trim() || DEFAULT_OSPF_AREA,
    ospfPriority: env.AUTOCONFIG_OSPF_PRIORITY?.trim() || String(DEFAULT_OSPF_PRIORITY),
    ospfRouterId: env.AUTOCONFIG_OSPF_ROUTER_ID?.trim() || null,
    secgwPoolSize: Number.isInteger(size) && size > 0 ? size : DEFAULT_SECGW_POOL_SIZE,
    skipIpCheck: env.AUTOCONFIG_SKIP_IP_CHECK?.trim().toLowerCase() === 'true',
    singleNic: env.AUTOCONFIG_L3_SINGLE_NIC?.trim().toLowerCase() === 'true',
  };
}

/**
 * The interface OSPF peers over. In single-NIC mode an empty
 * AUTOCONFIG_TRANSIT_INTERFACE means "the management interface"; in the
 * default two-NIC mode it stays empty, and empty is an error there.
 */
export function effectiveTransitInterface(env: AutoconfigL3Env, managementInterface: string): string | null {
  if (env.singleNic) return env.transitInterface ?? managementInterface;
  return env.transitInterface;
}

export const IFACE_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,14}$/;

/** Parses `a.b.c.d/nn`. */
export function parseCidr(s: string): { ip: string; prefix: number } | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(s.trim());
  if (!m || !isValidIpv4(m[1])) return null;
  const prefix = Number(m[2]);
  if (prefix < 0 || prefix > 32) return null;
  return { ip: m[1], prefix };
}

/** Network address of an address/prefix, as `a.b.c.d/nn`. */
export function networkOf(ip: string, prefix: number): string {
  return `${numToIp(cidrNetworkRange(`${ip}/${prefix}`).first)}/${prefix}`;
}

/**
 * An OSPF area as FRR accepts it: a decimal area id or a dotted quad.
 * Kept in the form the operator wrote, because ospfd renders it back in the
 * form it was entered and a normalised copy would read as a permanent change.
 */
export function isValidOspfArea(area: string): boolean {
  if (/^\d{1,10}$/.test(area)) return Number(area) <= 0xffffffff && String(Number(area)) === area;
  return isValidIpv4(area);
}

export interface TransitFacts {
  interfaceName: string;
  /** The address OSPF peers from, and the default router-id. */
  address: string;
  prefix: number;
  /** True when this run binds the address itself (the interface had none). */
  bindAddress: boolean;
}

/**
 * Decides which address the transit interface peers from.
 *
 * The NMS configures the transit address only on an interface that has NO
 * IPv4 address at all. On one that already has an address it never changes
 * it: that link may already carry an adjacency, and re-addressing it would
 * drop every route learned over it. So:
 *
 *   - no address, AUTOCONFIG_TRANSIT_ADDRESS set   -> bind that (after DAD)
 *   - no address, not set                          -> refuse
 *   - addresses, setting names one of them         -> use it
 *   - addresses, setting names a different one     -> refuse
 *   - exactly one address, no setting              -> use it
 *   - several, no setting                          -> refuse (ambiguous)
 */
export function resolveTransit(
  env: AutoconfigL3Env,
  existing: Array<{ ip: string; prefix: number }>,
): { ok: true; transit: TransitFacts } | { ok: false; errors: PlanError[] } {
  const field = 'AUTOCONFIG_TRANSIT_ADDRESS';
  const iface = env.transitInterface as string;
  const wanted = env.transitAddress ? parseCidr(env.transitAddress) : null;
  if (env.transitAddress && !wanted) {
    return { ok: false, errors: [{ field, message: `not an address/prefix: ${env.transitAddress} (e.g. 192.168.253.251/24)` }] };
  }
  if (wanted && (wanted.prefix < 8 || wanted.prefix > 30)) {
    return { ok: false, errors: [{ field, message: `/${wanted.prefix} is not a usable transit mask; use /8 to /30` }] };
  }
  if (env.singleNic) {
    // The management interface. Its address is the operator's way in, so it
    // is only ever READ here: never bound, never replaced, never persisted.
    if (existing.length === 0) {
      return {
        ok: false,
        errors: [{ field, message: `${iface} has no IPv4 address to peer from; single-NIC mode never configures the management interface` }],
      };
    }
    if (wanted) {
      const hit = existing.find(a => a.ip === wanted.ip);
      if (!hit) {
        return {
          ok: false,
          errors: [{ field, message: `${wanted.ip} is not on ${iface} (it has ${existing.map(a => `${a.ip}/${a.prefix}`).join(', ')}); single-NIC mode peers from an address the management interface already has` }],
        };
      }
      if (hit.prefix !== wanted.prefix) {
        return { ok: false, errors: [{ field, message: `${iface} has ${hit.ip}/${hit.prefix}, not /${wanted.prefix}` }] };
      }
      return { ok: true, transit: { interfaceName: iface, address: hit.ip, prefix: hit.prefix, bindAddress: false } };
    }
    if (existing.length > 1) {
      return {
        ok: false,
        errors: [{ field, message: `${iface} has ${existing.length} IPv4 addresses (${existing.map(a => `${a.ip}/${a.prefix}`).join(', ')}); set AUTOCONFIG_TRANSIT_ADDRESS to the one OSPF should peer from` }],
      };
    }
    return { ok: true, transit: { interfaceName: iface, address: existing[0].ip, prefix: existing[0].prefix, bindAddress: false } };
  }
  if (existing.length === 0) {
    if (!wanted) {
      return {
        ok: false,
        errors: [{
          field,
          message: `${iface} has no IPv4 address. Set AUTOCONFIG_TRANSIT_ADDRESS to the address it should peer from ` +
            '(e.g. 192.168.253.251/24), or configure the interface yourself.',
        }],
      };
    }
    return { ok: true, transit: { interfaceName: iface, address: wanted.ip, prefix: wanted.prefix, bindAddress: true } };
  }
  if (wanted) {
    const hit = existing.find(a => a.ip === wanted.ip);
    if (!hit) {
      return {
        ok: false,
        errors: [{
          field,
          message: `${iface} already has ${existing.map(a => `${a.ip}/${a.prefix}`).join(', ')}; ` +
            `Auto-Configuration will not re-address a transit link that may already carry an adjacency. ` +
            `Set AUTOCONFIG_TRANSIT_ADDRESS to one of those, or leave it empty.`,
        }],
      };
    }
    if (hit.prefix !== wanted.prefix) {
      return {
        ok: false,
        errors: [{ field, message: `${iface} has ${hit.ip}/${hit.prefix}, not /${wanted.prefix}. OSPF refuses an adjacency over a mask mismatch, so fix one or the other.` }],
      };
    }
    return { ok: true, transit: { interfaceName: iface, address: hit.ip, prefix: hit.prefix, bindAddress: false } };
  }
  if (existing.length > 1) {
    return {
      ok: false,
      errors: [{ field, message: `${iface} has ${existing.length} IPv4 addresses; set AUTOCONFIG_TRANSIT_ADDRESS to the one OSPF should peer from` }],
    };
  }
  return { ok: true, transit: { interfaceName: iface, address: existing[0].ip, prefix: existing[0].prefix, bindAddress: false } };
}

export interface L3Interface {
  /** Service key, or L3_SECGW_POOL_KEY for the pool. */
  key: string;
  name: string;
  ip: string;
  prefix: number;
}

export interface L3PlanDetails {
  /** The block every service address comes from, as network/prefix. */
  serviceSubnet: string;
  interfaces: L3Interface[];
  transit: TransitFacts & { network: string };
  /** Present (true) only in single-NIC mode: the transit IS the management interface. */
  singleNic?: true;
  ospf: { routerId: string; area: string; priority: number };
  /** Every prefix this host advertises for its services: each /32 plus the pool. Never the transit. */
  advertised: string[];
}

export interface L3Plan extends AutoconfigPlan {
  mode: 'l3';
  l3: L3PlanDetails;
}

/**
 * Deterministic allocation from the service subnet.
 *
 * Services count UP from the first address after the network address, in
 * `AUTOCONFIG_SERVICES`' frozen order — so service N is always network + N,
 * and appending a service never moves an existing one.
 *
 * The SecGW pool takes the LAST aligned block of the subnet (a /29 of 8 is
 * .248-.255 in a /24). Putting it at the top rather than straight after the
 * services is what keeps that contract: a service appended later takes the
 * next address up from the bottom and can never land inside the pool.
 *
 * There is no skipping. In this mode the whole subnet must be free — see
 * `l3Conflicts()` — so an occupied address is a refusal, not a gap.
 */
export function planL3(
  env: AutoconfigL3Env,
  transit: TransitFacts,
  managementInterface: string,
): { ok: true; plan: L3Plan } | { ok: false; errors: PlanError[] } {
  const errors: PlanError[] = [];
  const subnet = env.serviceSubnet ? parseCidr(env.serviceSubnet) : null;
  if (!env.serviceSubnet) errors.push({ field: 'AUTOCONFIG_SERVICE_SUBNET', message: 'required when AUTOCONFIG_MODE=l3' });
  else if (!subnet) errors.push({ field: 'AUTOCONFIG_SERVICE_SUBNET', message: `not a network/prefix: ${env.serviceSubnet} (e.g. 10.0.71.0/24)` });
  else if (subnet.prefix < 16 || subnet.prefix > 27) {
    errors.push({ field: 'AUTOCONFIG_SERVICE_SUBNET', message: `/${subnet.prefix} is out of range; give a /24 (anything from /16 to /27 is accepted)` });
  } else if (networkOf(subnet.ip, subnet.prefix) !== `${subnet.ip}/${subnet.prefix}`) {
    // Refused rather than masked: a typo'd host address is more likely a
    // wrong subnet than a lazily-written right one.
    errors.push({
      field: 'AUTOCONFIG_SERVICE_SUBNET',
      message: `${env.serviceSubnet} is not a network address; did you mean ${networkOf(subnet.ip, subnet.prefix)}?`,
    });
  }

  if (!isValidOspfArea(env.ospfArea)) {
    errors.push({ field: 'AUTOCONFIG_OSPF_AREA', message: `not an OSPF area id: ${env.ospfArea} (a number, or a dotted quad)` });
  }
  const priority = /^\d{1,3}$/.test(env.ospfPriority) ? Number(env.ospfPriority) : NaN;
  if (!Number.isInteger(priority) || priority < 0 || priority > 255) {
    errors.push({ field: 'AUTOCONFIG_OSPF_PRIORITY', message: `must be an integer 0-255, not ${env.ospfPriority}` });
  }
  const routerId = env.ospfRouterId ?? transit.address;
  if (!isValidIpv4(routerId)) {
    errors.push({ field: 'AUTOCONFIG_OSPF_ROUTER_ID', message: `not a dotted-quad router id: ${routerId}` });
  }
  const transitIface = effectiveTransitInterface(env, managementInterface);
  if (!transitIface || !IFACE_RE.test(transitIface)) {
    errors.push({ field: 'AUTOCONFIG_TRANSIT_INTERFACE', message: transitIface ? `invalid interface name: ${transitIface}` : 'required when AUTOCONFIG_MODE=l3 (or set AUTOCONFIG_L3_SINGLE_NIC=true to run OSPF on the management interface)' });
  } else if (env.singleNic && transitIface !== managementInterface) {
    errors.push({
      field: 'AUTOCONFIG_TRANSIT_INTERFACE',
      message: `single-NIC mode runs OSPF on the management interface (${managementInterface}); leave AUTOCONFIG_TRANSIT_INTERFACE empty or set it to ${managementInterface}, not ${transitIface}`,
    });
  } else if (!env.singleNic && transitIface === managementInterface) {
    errors.push({
      field: 'AUTOCONFIG_TRANSIT_INTERFACE',
      message: `${transitIface} is the management interface. The routed design keeps OSPF off the management LAN; give the transit link its own interface, ` +
        'or set AUTOCONFIG_L3_SINGLE_NIC=true on a host with only one NIC.',
    });
  }
  if (env.singleNic && transit.bindAddress) {
    // resolveTransit never produces this; refusing here too means no caller
    // can hand planL3 a plan that would address the management NIC.
    errors.push({ field: 'AUTOCONFIG_TRANSIT_ADDRESS', message: 'single-NIC mode never configures an address on the management interface' });
  }
  if (errors.length > 0 || !subnet) return { ok: false, errors };

  const netNum = ipToNum(subnet.ip);
  const size = 2 ** (32 - subnet.prefix);
  const span = 2 ** Math.ceil(Math.log2(Math.max(4, env.secgwPoolSize)));
  const poolPrefix = 32 - Math.log2(span);
  const poolStart = netNum + size - span;
  const lastServiceNum = netNum + AUTOCONFIG_SERVICES.length;
  if (lastServiceNum >= poolStart) {
    return {
      ok: false,
      errors: [{
        field: 'AUTOCONFIG_SERVICE_SUBNET',
        message: `${AUTOCONFIG_SERVICES.length} service addresses and a ${span}-address SecGW pool do not fit in /${subnet.prefix}; ` +
          'widen the subnet or lower AUTOCONFIG_SECGW_POOL_SIZE.',
      }],
    };
  }

  const transitNet = networkOf(transit.address, transit.prefix);
  const serviceCidr = `${subnet.ip}/${subnet.prefix}`;
  if (ipv4CidrOverlaps(transitNet, serviceCidr)) {
    return {
      ok: false,
      errors: [{ field: 'AUTOCONFIG_SERVICE_SUBNET', message: `${serviceCidr} overlaps the transit network ${transitNet}` }],
    };
  }
  if (routerId !== transit.address && ipv4CidrOverlaps(`${routerId}/32`, serviceCidr)) {
    // A router-id is only an identifier, but one that looks like a service
    // address is a trap for whoever reads the LSDB next.
    return {
      ok: false,
      errors: [{ field: 'AUTOCONFIG_OSPF_ROUTER_ID', message: `${routerId} is inside the service subnet; pick an address outside it (the default is the transit address)` }],
    };
  }

  const services = AUTOCONFIG_SERVICES.map((svc, i) => ({
    key: svc.key, label: svc.label, ports: svc.ports, fqdnLabel: svc.fqdnLabel, ip: numToIp(netNum + 1 + i),
  }));
  const secgwPool = Array.from({ length: span }, (_, k) => numToIp(poolStart + k));
  const secgwPoolCidr = `${secgwPool[0]}/${poolPrefix}`;

  const interfaces: L3Interface[] = services.map(s => ({ key: s.key, name: L3_DUMMY_NAMES[s.key], ip: s.ip, prefix: 32 }));
  interfaces.push({ key: L3_SECGW_POOL_KEY, name: L3_SECGW_POOL_DUMMY, ip: secgwPool[0], prefix: poolPrefix });
  const missing = interfaces.filter(i => !i.name);
  if (missing.length > 0) {
    // A service appended to AUTOCONFIG_SERVICES without a dummy name here.
    throw new Error(`L3 mode has no dummy interface name for: ${missing.map(m => m.key).join(', ')}`);
  }

  return {
    ok: true,
    plan: {
      mode: 'l3',
      interfaceName: managementInterface,
      network: subnet.ip,
      prefix: 32,
      gateway: '',
      services,
      secgwPool,
      secgwPoolCidr,
      allAddresses: [...services.map(s => s.ip), ...secgwPool],
      skipped: [],
      l3: {
        serviceSubnet: serviceCidr,
        interfaces,
        transit: { ...transit, network: transitNet },
        ...(env.singleNic ? { singleNic: true as const } : {}),
        ospf: { routerId, area: env.ospfArea, priority },
        advertised: [...services.map(s => `${s.ip}/32`), secgwPoolCidr],
      },
    },
  };
}

// ── Safety: is any part of the subnet already somebody's? ───────────────────

export interface HostAddressFact { iface: string; ip: string; prefix: number }
export interface HostRouteFact { dst: string; dev?: string; gateway?: string; protocol?: string }
export interface OspfRouteFact {
  prefix: string;
  /** Interfaces it is directly attached to on THIS router (our own stub links). */
  directlyAttachedTo: string[];
  /** Routers that advertised it — anyone but us means the prefix is live elsewhere. */
  advertisedBy: string[];
}

export interface L3HostFacts {
  addresses: HostAddressFact[];
  routes: HostRouteFact[];
  /** Null when FRR/ospfd is not running, so there is no LSDB to read. */
  ospfRoutes: OspfRouteFact[] | null;
}

/**
 * Every reason the plan's service subnet may not be claimed. Empty means safe.
 *
 * Three sources, because each sees something the others cannot:
 *   - local interface addresses: an address already on this host;
 *   - the kernel's main route table: anything this host already routes
 *     somewhere, statically or learned;
 *   - OSPF's own route table: on a router with an inbound filter (the
 *     reference host has `ip protocol ospf route-map NMS_IN`), a prefix can
 *     be live in the area and still never reach the kernel.
 *
 * What is OURS is excluded, and only that:
 *   - an address sitting on exactly the dummy the plan gives it (an earlier,
 *     interrupted run created it), or any address recorded in the previous
 *     manifest;
 *   - a route whose device is one of our own dummies (the SecGW pool route);
 *   - an OSPF route directly attached to one of our own dummies, or
 *     advertised by our own router-id.
 * An address in the subnet on any other interface, even a dummy of the same
 * name carrying a different address that no manifest records, is a refusal:
 * that is the signature of a hand-built deployment, and re-addressing it
 * would move live services.
 *
 * The default route is ignored. Every address is "covered" by it, so it says
 * nothing. Any other covering route — a summary such as 10.0.0.0/8 — does
 * refuse: it means that block is already routed somewhere other than here.
 */
export function l3Conflicts(plan: L3Plan, facts: L3HostFacts, owned: ReadonlySet<string>): string[] {
  const subnet = plan.l3.serviceSubnet;
  const ourNames = new Set(plan.l3.interfaces.map(i => i.name));
  const planned = new Set(plan.l3.interfaces.map(i => `${i.name} ${i.ip}`));
  const out: string[] = [];

  for (const a of facts.addresses) {
    if (!ipv4CidrOverlaps(`${a.ip}/32`, subnet) && !ipv4CidrOverlaps(networkOf(a.ip, a.prefix), subnet)) continue;
    if (planned.has(`${a.iface} ${a.ip}`) || (ourNames.has(a.iface) && owned.has(a.ip))) continue;
    out.push(`${a.ip}/${a.prefix} is already configured on ${a.iface}`);
  }

  for (const r of facts.routes) {
    const dst = normaliseDst(r.dst);
    if (!dst || dst.endsWith('/0')) continue;
    if (!ipv4CidrOverlaps(dst, subnet)) continue;
    if (r.dev && ourNames.has(r.dev)) continue;
    out.push(`the kernel already routes ${dst}${r.gateway ? ` via ${r.gateway}` : ''}${r.dev ? ` dev ${r.dev}` : ''}` +
      `${r.protocol ? ` (${r.protocol})` : ''}`);
  }

  for (const r of facts.ospfRoutes ?? []) {
    const dst = normaliseDst(r.prefix);
    if (!dst || dst.endsWith('/0')) continue;
    if (!ipv4CidrOverlaps(dst, subnet)) continue;
    const foreign = r.advertisedBy.filter(id => id !== plan.l3.ospf.routerId);
    const attachedElsewhere = r.directlyAttachedTo.filter(n => !ourNames.has(n));
    if (foreign.length === 0 && attachedElsewhere.length === 0) continue;
    out.push(foreign.length > 0
      ? `OSPF already carries ${dst}, advertised by ${[...new Set(foreign)].join(', ')}`
      : `OSPF already carries ${dst} on ${attachedElsewhere.join(', ')}`);
  }
  return out;
}

function normaliseDst(dst: string): string | null {
  const d = dst.trim();
  if (d === 'default') return '0.0.0.0/0';
  if (isValidIpv4(d)) return `${d}/32`;
  return parseCidr(d) ? d : null;
}

/**
 * The routing stanza the plan asks for, in frr.conf syntax. For the preview
 * and the log — the apply path builds its commands from the same plan.
 *
 * Exactly: the router-id, one `network` per service /32 and one for the SecGW
 * pool, the transit network, `ip ospf priority` on the transit interface, and
 * `ip ospf passive` on each of our dummies (a dummy has no neighbour to find,
 * so a hello there is pure noise — the reference host marks them the same
 * way). Never `redistribute`, never `default-information`, and never a UE
 * pool: UE pools are host-NATed on this project and advertising one as well
 * would give replies two return paths.
 */
export function l3OspfStanza(plan: L3Plan): string[] {
  const { ospf, transit, advertised, interfaces } = plan.l3;
  const lines: string[] = [];
  for (const i of interfaces) lines.push(`interface ${i.name}`, ' ip ospf passive', 'exit');
  lines.push(`interface ${transit.interfaceName}`, ` ip ospf priority ${ospf.priority}`, 'exit');
  lines.push('router ospf', ` ospf router-id ${ospf.routerId}`);
  for (const p of advertised) lines.push(` network ${p} area ${ospf.area}`);
  lines.push(` network ${transit.network} area ${ospf.area}`, 'exit');
  return lines;
}

export function describeL3Plan(plan: L3Plan): string {
  const { l3 } = plan;
  const lines = [
    `Auto-Configuration plan (L3) — ${l3.interfaces.length} dummy interfaces from ${l3.serviceSubnet}`,
    l3.singleNic
      ? `  single NIC: OSPF on the management interface ${l3.transit.interfaceName} ` +
        `${l3.transit.address}/${l3.transit.prefix} (address unchanged)`
      : `  management ${plan.interfaceName ?? '(auto-detected)'} (unchanged)   transit ${l3.transit.interfaceName} ` +
        `${l3.transit.address}/${l3.transit.prefix}${l3.transit.bindAddress ? ' (will be configured)' : ''}`,
    `  OSPF router-id ${l3.ospf.routerId}, area ${l3.ospf.area}, transit priority ${l3.ospf.priority}`,
  ];
  for (const s of plan.services) {
    lines.push(`  ${`${s.ip}/32`.padEnd(18)} ${L3_DUMMY_NAMES[s.key].padEnd(16)} ${s.label} (${s.ports})`);
  }
  lines.push(`  ${plan.secgwPoolCidr.padEnd(18)} ${L3_SECGW_POOL_DUMMY.padEnd(16)} SecGW per-radio pool ` +
    `(${plan.secgwPool[1]}-${plan.secgwPool[plan.secgwPool.length - 2]} for radios)`);
  return lines.join('\n');
}

/** The L3 part of the request, for the manifest: a change to any of it re-plans. */
export interface L3Request {
  serviceSubnet: string;
  transitInterface: string;
  transitAddress: string;
  ospfArea: string;
  ospfPriority: number;
  ospfRouterId: string;
  /**
   * Only ever written as `true`. Absent means two-NIC, so every manifest
   * written before single-NIC mode existed still compares equal and a boot
   * on an unchanged deployment still skips.
   */
  singleNic?: true;
}

export function l3RequestOf(plan: L3Plan): L3Request {
  return {
    ...(plan.l3.singleNic ? { singleNic: true as const } : {}),
    serviceSubnet: plan.l3.serviceSubnet,
    transitInterface: plan.l3.transit.interfaceName,
    transitAddress: `${plan.l3.transit.address}/${plan.l3.transit.prefix}`,
    ospfArea: plan.l3.ospf.area,
    ospfPriority: plan.l3.ospf.priority,
    ospfRouterId: plan.l3.ospf.routerId,
  };
}

export function isL3Plan(plan: AutoconfigPlan): plan is L3Plan {
  return plan.mode === 'l3' && !!plan.l3;
}
