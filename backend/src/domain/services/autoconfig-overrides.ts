/**
 * Auto-Configuration started from the NMS page rather than from `.env`.
 *
 * The page sends the routed (L3) settings as a JSON body. This turns that body
 * into the `AUTOCONFIG_*` variables a run reads, after checking every field
 * with the same validators the env path uses, so the two entry points cannot
 * disagree about what is acceptable. The result is merged over `.env` for one
 * run only; process.env is never written.
 *
 * Every L3 variable is defined by the body — a field left out is cleared, not
 * inherited — so a stale `AUTOCONFIG_TRANSIT_INTERFACE` in `.env` cannot leak
 * into a single-NIC run the operator set up on the page. The PLMN is the one
 * exception: left out, `.env`'s AUTOCONFIG_MCC/AUTOCONFIG_MNC still apply.
 * Everything else (module selection, the collision-check opt-out) comes from
 * `.env` as before.
 */

import { isValidIpv4 } from './autoconfig-plan';
import { parseCidr, networkOf, isValidOspfArea, IFACE_RE } from './autoconfig-l3';
import { readAutoconfigPlmn } from './autoconfig-plmn';

export interface AutoconfigOverrideBody {
  mode?: unknown;
  serviceSubnet?: unknown;
  managementInterface?: unknown;
  transitInterface?: unknown;
  transitAddress?: unknown;
  singleNic?: unknown;
  ospfArea?: unknown;
  ospfPriority?: unknown;
  ospfRouterId?: unknown;
  mcc?: unknown;
  mnc?: unknown;
}

const ALLOWED = new Set<keyof AutoconfigOverrideBody>([
  'mode', 'serviceSubnet', 'managementInterface', 'transitInterface', 'transitAddress', 'singleNic',
  'ospfArea', 'ospfPriority', 'ospfRouterId', 'mcc', 'mnc',
]);

/** The variables a page-started run always sets (cleared when the body leaves them out). */
export const L3_OVERRIDE_KEYS = [
  'AUTOCONFIG_MODE', 'AUTOCONFIG_SERVICE_SUBNET', 'AUTOCONFIG_INTERFACE', 'AUTOCONFIG_TRANSIT_INTERFACE',
  'AUTOCONFIG_TRANSIT_ADDRESS', 'AUTOCONFIG_L3_SINGLE_NIC', 'AUTOCONFIG_OSPF_AREA', 'AUTOCONFIG_OSPF_PRIORITY',
  'AUTOCONFIG_OSPF_ROUTER_ID',
] as const;

export type OverrideResult =
  | { ok: true; overrides: Record<string, string> }
  | { ok: false; errors: string[] };

function str(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  return v.trim();
}

/**
 * Strict: an unknown field, a wrong type or an invalid value is an error, and
 * nothing is returned unless every field passes.
 */
export function parseAutoconfigOverrides(body: unknown): OverrideResult {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: ['the request body must be a JSON object'] };
  }
  const b = body as Record<string, unknown>;
  const errors: string[] = [];
  for (const k of Object.keys(b)) {
    if (!ALLOWED.has(k as keyof AutoconfigOverrideBody)) errors.push(`unknown field: ${k}`);
  }

  const typed = (k: keyof AutoconfigOverrideBody): string | null => {
    const v = b[k];
    if (v === undefined || v === null || v === '') return null;
    const s = str(v);
    if (s === null) errors.push(`${k} must be a string`);
    return s === '' ? null : s;
  };

  const mode = typed('mode');
  if (mode !== 'l3') errors.push('mode must be "l3" (the page starts routed deployments only; flat mode is configured in .env)');

  const subnet = typed('serviceSubnet');
  if (!subnet) errors.push('serviceSubnet is required (e.g. 10.0.75.0/24)');
  else {
    const c = parseCidr(subnet);
    if (!c) errors.push(`serviceSubnet is not a network/prefix: ${subnet}`);
    else if (c.prefix < 16 || c.prefix > 27) errors.push(`serviceSubnet /${c.prefix} is out of range; give a /24 (anything from /16 to /27 is accepted)`);
    else if (networkOf(c.ip, c.prefix) !== `${c.ip}/${c.prefix}`) {
      errors.push(`serviceSubnet ${subnet} is not a network address; did you mean ${networkOf(c.ip, c.prefix)}?`);
    }
  }

  const mgmt = typed('managementInterface');
  if (mgmt && !IFACE_RE.test(mgmt)) errors.push(`managementInterface is not an interface name: ${mgmt}`);
  const transit = typed('transitInterface');
  if (transit && !IFACE_RE.test(transit)) errors.push(`transitInterface is not an interface name: ${transit}`);

  let singleNic = false;
  if (b.singleNic !== undefined && b.singleNic !== null) {
    if (typeof b.singleNic !== 'boolean') errors.push('singleNic must be true or false');
    else singleNic = b.singleNic;
  }
  if (!singleNic && !transit) errors.push('transitInterface is required unless singleNic is true');
  if (singleNic && transit && mgmt && transit !== mgmt) {
    errors.push(`singleNic runs OSPF on the management interface; transitInterface must be empty or ${mgmt}`);
  }
  if (!singleNic && transit && mgmt && transit === mgmt) {
    errors.push('transitInterface is the management interface; set singleNic to run OSPF on it');
  }

  const transitAddress = typed('transitAddress');
  if (transitAddress) {
    const c = parseCidr(transitAddress);
    if (!c || c.prefix < 8 || c.prefix > 30) errors.push(`transitAddress must be an address/prefix from /8 to /30, not ${transitAddress}`);
  }

  const area = typed('ospfArea');
  if (area !== null && !isValidOspfArea(area)) errors.push(`ospfArea is not an OSPF area id: ${area}`);

  const priority = typed('ospfPriority');
  if (priority !== null && !(/^\d{1,3}$/.test(priority) && Number(priority) <= 255)) {
    errors.push(`ospfPriority must be an integer 0-255, not ${priority}`);
  }

  const routerId = typed('ospfRouterId');
  if (routerId !== null && !isValidIpv4(routerId)) errors.push(`ospfRouterId is not a dotted-quad router id: ${routerId}`);

  const mcc = typed('mcc');
  const mnc = typed('mnc');
  if (mcc !== null || mnc !== null) {
    const plmn = readAutoconfigPlmn({ AUTOCONFIG_MCC: mcc ?? '', AUTOCONFIG_MNC: mnc ?? '' });
    if (plmn.kind === 'invalid') errors.push(plmn.error.replace('AUTOCONFIG_MCC', 'mcc').replace('AUTOCONFIG_MNC', 'mnc'));
  }

  if (errors.length > 0) return { ok: false, errors };

  const overrides: Record<string, string> = Object.fromEntries(L3_OVERRIDE_KEYS.map(k => [k, '']));
  overrides.AUTOCONFIG_MODE = 'l3';
  overrides.AUTOCONFIG_SERVICE_SUBNET = subnet as string;
  if (mgmt) overrides.AUTOCONFIG_INTERFACE = mgmt;
  if (transit) overrides.AUTOCONFIG_TRANSIT_INTERFACE = transit;
  if (transitAddress) overrides.AUTOCONFIG_TRANSIT_ADDRESS = transitAddress;
  overrides.AUTOCONFIG_L3_SINGLE_NIC = singleNic ? 'true' : 'false';
  if (area !== null) overrides.AUTOCONFIG_OSPF_AREA = area;
  if (priority !== null) overrides.AUTOCONFIG_OSPF_PRIORITY = priority;
  if (routerId !== null) overrides.AUTOCONFIG_OSPF_ROUTER_ID = routerId;
  if (mcc !== null && mnc !== null) {
    overrides.AUTOCONFIG_MCC = mcc;
    overrides.AUTOCONFIG_MNC = mnc;
  }
  return { ok: true, overrides };
}

/** `.env` with the page's settings on top, as a new object. */
export function mergeOverrides(
  base: Record<string, string | undefined>,
  overrides: Record<string, string>,
): Record<string, string | undefined> {
  return { ...base, ...overrides };
}
