import type { PccRule, SubscriberSession } from '../../types';

/**
 * The QCI 1 (voice) and QCI 2 (video) PCC rules an ims session needs for a
 * VoLTE call to get its dedicated GBR bearers.
 *
 * The backend applies the same two rules to any ims session created without
 * rules (backend/src/domain/services/ims-pcc-defaults.ts), so a subscriber
 * provisioned through the REST API ends up identical to one added here. The
 * frontend is built separately and cannot import that file; the backend's
 * ims-pcc-defaults test reads this literal and fails if the two disagree, so
 * edit both together. Keep it a plain literal for that reason.
 */
export const IMS_DEFAULT_PCC_RULES: PccRule[] = [
  {
    qos: {
      index: 1,
      arp: { priority_level: 2, pre_emption_capability: 2, pre_emption_vulnerability: 2 },
      mbr: { downlink: { value: 128, unit: 1 }, uplink: { value: 128, unit: 1 } },
      gbr: { downlink: { value: 128, unit: 1 }, uplink: { value: 128, unit: 1 } },
    },
  },
  {
    qos: {
      index: 2,
      arp: { priority_level: 4, pre_emption_capability: 2, pre_emption_vulnerability: 2 },
      mbr: { downlink: { value: 128, unit: 1 }, uplink: { value: 128, unit: 1 } },
      gbr: { downlink: { value: 128, unit: 1 }, uplink: { value: 128, unit: 1 } },
    },
  },
];

export const IMS_SESSION_TEMPLATE: SubscriberSession = {
  name: 'ims',
  type: 1,
  ambr: { uplink: { value: 1530, unit: 1 }, downlink: { value: 3850, unit: 1 } },
  qos: { index: 5, arp: { priority_level: 1, pre_emption_capability: 1, pre_emption_vulnerability: 1 } },
  pcc_rule: IMS_DEFAULT_PCC_RULES,
};
