// UI module toggles — controlled via .env (ENABLE_SMS_MODULE / ENABLE_IMS_MODULE /
// ENABLE_VALIDATION_MODULE), baked in at build time like the other VITE_* vars
// in this app (see frontend/Dockerfile). Requires a frontend rebuild to take effect.
// Defaults to enabled unless explicitly set to 'false' — EXCEPT `pstn`, which
// defaults to *disabled* (opt-in via ENABLE_PSTN_MODULE=true): it's the first
// module where a bug/misconfiguration can cause real-world billing on a linked
// SIP trunk account, not just a broken lab feature.
export const FEATURES = {
  sms: import.meta.env.VITE_ENABLE_SMS !== 'false',
  ims: import.meta.env.VITE_ENABLE_IMS !== 'false',
  validation: import.meta.env.VITE_ENABLE_VALIDATION !== 'false',
  vowifi: import.meta.env.VITE_ENABLE_VOWIFI !== 'false',
  dnsMigration: import.meta.env.VITE_ENABLE_DNS_MIGRATION !== 'false',
  pcap: import.meta.env.VITE_ENABLE_PCAP !== 'false',
  pstn: import.meta.env.VITE_ENABLE_PSTN === 'true',
  // Same opt-in-by-default posture as pstn: MMS depends on a from-source-built
  // third-party binary (VectorCore MMSC) running as a host service, not just a
  // config toggle — defaults off until explicitly enabled.
  mms: import.meta.env.VITE_ENABLE_MMS === 'true',
  // Same opt-in-by-default posture as mms — also a from-source-built
  // third-party binary (VectorCore SMSC) running as a host service.
  vectorcoreSmsc: import.meta.env.VITE_ENABLE_VECTORCORE_SMSC === 'true',
  // Same opt-in-by-default posture as pstn/mms — misconfiguring this module risks
  // a live radio's real S1/N2 backhaul, a bigger blast radius than a broken lab
  // feature, so it stays off until explicitly enabled.
  secgw: import.meta.env.VITE_ENABLE_SECGW === 'true',
  // Opt-in like secgw — real 2G GSM radio access (BSC/BTS) on top of the
  // sms module's already-running osmo-hlr/osmo-msc/osmo-stp. Same posture:
  // misconfiguring live radio (and, for a real BTS, actual spectrum
  // transmission) is a bigger blast radius than a broken lab feature.
  gsm: import.meta.env.VITE_ENABLE_GSM === 'true',
  // Opt-in like gsm itself — a second, isolated Asterisk instance (own config
  // tree, own systemd unit, own loopback IP) dedicated to real 2G-to-2G
  // internal voice, shown as its own tab on the GSM page. Never touches the
  // separate Asterisk instance the pstn module owns.
  asterisk2g: import.meta.env.VITE_ENABLE_ASTERISK_2G === 'true',
  // Opt-in like gsm/secgw — 3G/UMTS via OsmoHNBGW, a new source-built daemon
  // (not an apt package) plus new/extended config on osmo-sgsn.cfg (a new
  // cs7/IuPS block). Same posture as every other real-RAN module: not
  // default-on.
  hnbgw: import.meta.env.VITE_ENABLE_HNBGW === 'true',
  ocs: import.meta.env.VITE_ENABLE_OCS === 'true',
  // Own flag, not piggybacked on ocs — Phase 3 (Kamailio acc module wiring)
  // touches a live core IMS component, same risk posture as pstn/gsm/secgw.
  cdr: import.meta.env.VITE_ENABLE_CDR === 'true',
  // Opt-in like pstn/mms/secgw (not default-on like sms/ims) — not yet meant for
  // general/public deployments, only for hosts that explicitly enable it.
  rfPlanning: import.meta.env.VITE_ENABLE_RF_PLANNING === 'true',
  // Opt-in like mms/secgw/vectorcoreSmsc — compiles a small Go program
  // against a third-party module (github.com/ncode/twamp) at Install time.
  twamp: import.meta.env.VITE_ENABLE_TWAMP === 'true',
  // Defaults to enabled like sms/ims/validation (not opt-in like rfPlanning/
  // secgw/twamp) — new, community-contributed "UE Signal" page, but already
  // fully working and shown by default; set ENABLE_UE_SIGNAL_MODULE=false to
  // hide it. Native connector is Baicells-specific; other vendors need the
  // generic JSON connector, which isn't a drop-in for every radio's own
  // metrics API.
  ueSignal: import.meta.env.VITE_ENABLE_UE_SIGNAL !== 'false',
  // Opt-in like pstn/mms/secgw/twamp/rfPlanning — installs snmpd (a real
  // host service) and opens UDP/161, not just a config toggle.
  snmp: import.meta.env.VITE_ENABLE_SNMP === 'true',
  // Opt-in like snmp/pstn/secgw — installs Kea (a real host service) and binds
  // UDP/67, which a careless subnet could hand addresses out on a live segment.
  // Bigger blast radius than a display toggle, so it is never default-on.
  dhcp: import.meta.env.VITE_ENABLE_DHCP === 'true',

  // Cell Broadcast drives public emergency alerting (ETWS/CMAS) once a
  // compatible MME is in place, and it is inert without one -- showing it
  // unconditionally would advertise a page that cannot work on a stock
  // deployment. Opt-in, like every other optional module.
  cellBroadcast: import.meta.env.VITE_ENABLE_CELL_BROADCAST === 'true',

  // High Availability is an inventory of every configured core plus UE
  // relocation between MMEs. Relocation needs an MME build Open5GS upstream
  // does not ship, and a second core to relocate to, so on a stock single-core
  // deployment the page can only repeat what the RAN page already shows.
  highAvailability: import.meta.env.VITE_ENABLE_HA === 'true',
};
