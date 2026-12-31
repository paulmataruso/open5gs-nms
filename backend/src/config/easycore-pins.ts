// Easy5GCore pins, mirrored from backup-restore/easycore/pins.env (the
// single source of truth, which the host-side build scripts source).
// easycore-pins-wiring.test.ts fails if these drift from pins.env.
// Always full 40-character commit shas.
export const EASYCORE_PINS = {
  CORE_REPO: 'https://github.com/Easy5GCore/EasyCore-gOpen5GS',
  CORE_REF: 'aa6f2e96e696288663559f8fc64aef240f0f05c0',
  CORE_FREEDIAMETER_REPO: 'https://github.com/Easy5GCore/freeDiameter',
  CORE_FREEDIAMETER_REF: '539ca5f2ded19413b756544ef8538755e9792877',
  CORE_PROMETHEUS_REPO: 'https://github.com/Easy5GCore/prometheus-client-c',
  CORE_PROMETHEUS_REF: 'a58ba25bf87a9b1b7c6be4e6f4c62047d620f402',
  DEFAULT_CONFIG_REF: 'c0ec755df8a769f9ae6ed190d741e1693463d393',
  EPDG_REPO: 'https://github.com/Easy5GCore/EasyCore-ePDG',
  EPDG_REF: '3f264d8dc12c9714b071115b3458c1df8158b2cf',
  EASYIMS_REPO: 'https://github.com/Easy5GCore/EasyIMS',
  EASYIMS_REF: '64348807b9198acfe6284f6b253b94053c501ab8',
  PYHSS_REPO: 'https://github.com/Easy5GCore/pyhss',
  PYHSS_REF: 'c2ac03b66dd0d64c5fb69ddaed7c9e04c600218f',
} as const;
