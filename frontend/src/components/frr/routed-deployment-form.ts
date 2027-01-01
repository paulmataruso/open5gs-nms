import type { RoutedDeploymentRequest } from '../../api/autoconfig';

/**
 * sessionStorage key another page sets to open the L3 Routing page on a given
 * tab. Lives here rather than in FRRPage so a linking page does not import
 * (and so eagerly load) the whole FRR page.
 */
export const FRR_INITIAL_TAB_KEY = 'frr-initial-tab';

/** What the New Routed Deployment form holds. Every field is the text the operator typed. */
export interface RoutedForm {
  managementInterface: string;
  serviceSubnet: string;
  singleNic: boolean;
  transitInterface: string;
  transitAddress: string;
  ospfArea: string;
  ospfPriority: string;
  ospfRouterId: string;
  mcc: string;
  mnc: string;
}

export const EMPTY_ROUTED_FORM: RoutedForm = {
  managementInterface: '', serviceSubnet: '', singleNic: true, transitInterface: '', transitAddress: '',
  ospfArea: '0', ospfPriority: '0', ospfRouterId: '', mcc: '', mnc: '',
};

const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function octetsOk(m: RegExpExecArray): boolean {
  return [m[1], m[2], m[3], m[4]].every(o => Number(o) <= 255);
}

/**
 * Quick checks so an obvious typo is caught before a round trip. The backend
 * validates everything again, strictly, and is the authority — this only
 * mirrors the cheap parts.
 */
export function validateRoutedForm(f: RoutedForm): Partial<Record<keyof RoutedForm, string>> {
  const e: Partial<Record<keyof RoutedForm, string>> = {};
  const sub = CIDR.exec(f.serviceSubnet.trim());
  if (!f.serviceSubnet.trim()) e.serviceSubnet = 'Required, e.g. 10.0.75.0/24';
  else if (!sub || !octetsOk(sub)) e.serviceSubnet = 'Give a network/prefix, e.g. 10.0.75.0/24';
  else if (Number(sub[5]) < 16 || Number(sub[5]) > 27) e.serviceSubnet = 'Use a /24 (anything from /16 to /27 works)';
  if (!f.singleNic && !f.transitInterface.trim()) e.transitInterface = 'Choose the interface facing your router';
  if (!f.singleNic && f.transitInterface && f.transitInterface === f.managementInterface) {
    e.transitInterface = 'This is the management interface; use the single-NIC option instead';
  }
  if (f.transitAddress.trim()) {
    const t = CIDR.exec(f.transitAddress.trim());
    if (!t || !octetsOk(t)) e.transitAddress = 'Give address/prefix, e.g. 192.168.253.251/24';
  }
  if (!/^\d{1,10}$/.test(f.ospfArea.trim()) && !IPV4.test(f.ospfArea.trim())) e.ospfArea = 'A number (0) or a dotted quad (0.0.0.0)';
  if (!/^\d{1,3}$/.test(f.ospfPriority.trim()) || Number(f.ospfPriority) > 255) e.ospfPriority = 'An integer from 0 to 255';
  if (f.ospfRouterId.trim()) {
    const r = IPV4.exec(f.ospfRouterId.trim());
    if (!r || !octetsOk(r)) e.ospfRouterId = 'A dotted quad, e.g. 10.255.0.1';
  }
  const mcc = f.mcc.trim(); const mnc = f.mnc.trim();
  if (mcc || mnc) {
    if (!/^\d{3}$/.test(mcc)) e.mcc = 'Exactly 3 digits';
    if (!/^\d{2,3}$/.test(mnc)) e.mnc = '2 or 3 digits, exactly as your SIMs carry it (01 and 001 differ)';
  }
  return e;
}

/** The request body. Empty optional fields are left out so the backend applies its defaults. */
export function toRoutedRequest(f: RoutedForm): RoutedDeploymentRequest {
  const opt = (v: string): string | undefined => (v.trim() ? v.trim() : undefined);
  const body: RoutedDeploymentRequest = {
    mode: 'l3',
    serviceSubnet: f.serviceSubnet.trim(),
    singleNic: f.singleNic,
    managementInterface: opt(f.managementInterface),
    transitInterface: f.singleNic ? undefined : opt(f.transitInterface),
    transitAddress: opt(f.transitAddress),
    ospfArea: opt(f.ospfArea),
    ospfPriority: opt(f.ospfPriority),
    ospfRouterId: opt(f.ospfRouterId),
    mcc: opt(f.mcc),
    mnc: opt(f.mnc),
  };
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) as unknown as RoutedDeploymentRequest;
}

/** Pre-fills the form from the settings a previous page run recorded in the manifest. */
export function formFromOverrides(o: Record<string, string> | undefined, base: RoutedForm): RoutedForm {
  if (!o) return base;
  return {
    ...base,
    managementInterface: o.AUTOCONFIG_INTERFACE || base.managementInterface,
    serviceSubnet: o.AUTOCONFIG_SERVICE_SUBNET || base.serviceSubnet,
    singleNic: o.AUTOCONFIG_L3_SINGLE_NIC ? o.AUTOCONFIG_L3_SINGLE_NIC === 'true' : base.singleNic,
    transitInterface: o.AUTOCONFIG_TRANSIT_INTERFACE || base.transitInterface,
    transitAddress: o.AUTOCONFIG_TRANSIT_ADDRESS || base.transitAddress,
    ospfArea: o.AUTOCONFIG_OSPF_AREA || base.ospfArea,
    ospfPriority: o.AUTOCONFIG_OSPF_PRIORITY || base.ospfPriority,
    ospfRouterId: o.AUTOCONFIG_OSPF_ROUTER_ID || base.ospfRouterId,
    mcc: o.AUTOCONFIG_MCC || base.mcc,
    mnc: o.AUTOCONFIG_MNC || base.mnc,
  };
}
