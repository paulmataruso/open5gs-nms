// The PLMN an Auto-Configuration run puts the deployment on.
//
// A fresh host comes up on the Open5GS default PLMN (999/70), and every module
// Configure derives its own identities from whatever mme.yaml holds. Without a
// setting, an operator with subscribers on a real PLMN had to finish the run
// and then drive the PLMN Migration wizard by hand before any of them could
// attach. AUTOCONFIG_MCC/AUTOCONFIG_MNC name the target instead, and the run
// migrates to it as its last network step.
//
// The MNC is kept as the string it was written as: its width is load-bearing
// (an IMSI carries the real 2- or 3-digit MNC, so "01" and "001" are different
// networks), so it is never normalised here.

export type AutoconfigPlmn =
  | { kind: 'unset' }
  | { kind: 'set'; mcc: string; mnc: string }
  | { kind: 'invalid'; error: string };

export function readAutoconfigPlmn(env: Record<string, string | undefined>): AutoconfigPlmn {
  const mcc = (env.AUTOCONFIG_MCC ?? '').trim();
  const mnc = (env.AUTOCONFIG_MNC ?? '').trim();
  if (!mcc && !mnc) return { kind: 'unset' };
  if (!mcc || !mnc) {
    return { kind: 'invalid', error: 'AUTOCONFIG_MCC and AUTOCONFIG_MNC must be set together' };
  }
  if (!/^\d{3}$/.test(mcc)) return { kind: 'invalid', error: `AUTOCONFIG_MCC "${mcc}" must be exactly 3 digits` };
  if (!/^\d{2,3}$/.test(mnc)) return { kind: 'invalid', error: `AUTOCONFIG_MNC "${mnc}" must be 2 or 3 digits` };
  return { kind: 'set', mcc, mnc };
}

/** True when the live PLMN already is the target, so the migration can be skipped. */
export function plmnAlreadyApplied(live: { mcc: string; mnc: string }, target: { mcc: string; mnc: string }): boolean {
  return live.mcc === target.mcc && live.mnc === target.mnc;
}
