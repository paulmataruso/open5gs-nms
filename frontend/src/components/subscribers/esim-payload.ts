// Pure helpers that map the eSIM form state to the Simlessly request body.
// Kept out of EsimGeneratorModal.tsx so that file exports only components and
// Vite Fast Refresh keeps working.

import type { Subscriber } from '../../types';

export interface EsimFormState {
  iccid: string;
  imsi: string;
  ki: string;
  configName: string;
  opc: string;
  msisdn: string;
  hplmnList: string;
  ehplmnList: string;
  oplmnList: string;
  fplmnList: string;
  spn: string;
  pnn: string;
  impi: string;
  impu: string;
  needAcLink: boolean;
  pin1: string;
  pin2: string;
  puk1: string;
  puk2: string;
  adm1: string;
  smsp: string;
}

export function emptyForm(): EsimFormState {
  return {
    iccid: '', imsi: '', ki: '', configName: '',
    opc: '', msisdn: '', hplmnList: '', ehplmnList: '', oplmnList: '', fplmnList: '',
    spn: '', pnn: '', impi: '', impu: '',
    needAcLink: false,
    pin1: '', pin2: '', puk1: '', puk2: '', adm1: '', smsp: '',
  };
}

export function fromSubscriber(sub: Subscriber): EsimFormState {
  return {
    ...emptyForm(),
    iccid: sub.iccid ?? '',
    imsi: sub.imsi ?? '',
    ki: sub.security?.k ?? '',
    opc: sub.security?.opc ?? '',
    msisdn: sub.msisdn?.[0] ?? '',
  };
}

export function splitList(value: string): string[] {
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

// Maps our form state to the exact request-body shape documented for
// Simlessly's Single Generate AC endpoint (POST /api/v2/ac/generate).
// Optional fields are omitted entirely when empty rather than sent as
// empty strings/arrays, matching the schema's "fully optional" semantics.
// encryptionMode is intentionally never sent — Simlessly defaults to 1
// (plaintext) when the field is omitted, which is always what we want.
export function buildSimlesslyJson(form: EsimFormState): Record<string, unknown> {
  const json: Record<string, unknown> = {
    iccid: form.iccid,
    imsi: form.imsi,
    ki: form.ki,
    configName: form.configName,
  };

  if (form.opc) json.opc = form.opc;
  if (form.msisdn) json.msisdn = form.msisdn;

  const hplmnList = splitList(form.hplmnList);
  if (hplmnList.length) json.hplmnList = hplmnList;
  const ehplmnList = splitList(form.ehplmnList);
  if (ehplmnList.length) json.ehplmnList = ehplmnList;
  const oplmnList = splitList(form.oplmnList);
  if (oplmnList.length) json.oplmnList = oplmnList;
  const fplmnList = splitList(form.fplmnList);
  if (fplmnList.length) json.fplmnList = fplmnList;

  if (form.spn) json.spn = form.spn;
  if (form.pnn) json.pnn = form.pnn;
  if (form.impi) json.impi = form.impi;
  const impu = splitList(form.impu);
  if (impu.length) json.impu = impu;
  if (form.needAcLink) json.needAcLink = true;
  if (form.pin1) json.pin1 = form.pin1;
  if (form.pin2) json.pin2 = form.pin2;
  if (form.puk1) json.puk1 = form.puk1;
  if (form.puk2) json.puk2 = form.puk2;
  if (form.adm1) json.adm1 = form.adm1;
  if (form.smsp) json.smsp = form.smsp;

  return json;
}
