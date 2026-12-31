// IMS config generators for the EasyCore stack.
//
// The EasyCore stack runs the EasyIMS-derived routing scripts in
// config/ims-templates/easycore/ (a port of the EasyIMS templates pinned at
// EASYIMS_REF, cross-checked against the configs rendered on the working
// EasyIMS reference deployment, with the NMS hooks re-added). Those scripts
// read a different set of defines from the generated include files than the
// legacy scripts do, so they get their own generators here.
//
// THE RULE (domain/services/easycore-stack.ts): nothing in this file is ever
// reached on a legacy host. ims-controller.ts selects between these and its own
// legacy generators on readStack() at each write site, and the legacy
// generators are untouched -- their goldens (__tests__/golden/ims and
// golden/ims-legacy) pin that. Everything here is pure: no host reads, so the
// easycore goldens are stable too.
//
// What was deliberately left out of the EasyIMS includes, and why:
//   * WITH_PROMETHEUS (xhttp_prom on 9161-9163): the NMS reads Kamailio's
//     counters over kamcmd (KamailioStatsMonitor) and nothing scrapes these
//     ports; not opening a listener nobody reads is the smaller blast radius.
//   * WITH_WIFI_POOL_CHECK / WITH_WIFI_QOS: EasyIMS settings with no NMS
//     equivalent; leaving them off keeps the legacy VoWiFi behaviour.
//   * WITH_PLAY_MEDIA / RINGBACK_NETWORK / VM_IP: need EasyIMS's own media
//     files and voicemail instance.
//   * The EasyIMS charging extensions that need its ims_charging patches
//     0025/0026/0040 (see WITH_RO_EASYIMS_PATCHES in kamailio_scscf.cfg);
//     RO_SETUP_CONTINUE, which needs dlg_set_timeout(); RO_ANNOUNCE and
//     RO_WARNING_TONE.
//   * The additional-home-domain machinery (cxdx_home_realms, EasyIMS
//     kamailio patches 0044-0046): the templates are the one-domain rendering,
//     and additional PLMNs get the same `alias=` lines the legacy includes
//     carry.
//   * kamailio_tas / MMTel and WITH_RTPPING (rtpping.so is not built).
//
// Every address is an IP, never a name (CLAUDE.md gotchas #6 and #18): cdp and
// the NFs resolve synchronously and die on a miss. The one FQDN that remains is
// a cdp <Peer> identity (OCS), which needs the BIND record ims-controller.ts's
// upsertOcsDnsRecord() already writes, exactly as on the legacy stack.
import { CAPTURE_PORTS } from '../../application/use-cases/sip-trace/sip-trace-store';
import type { ScscfIncludeParams } from './ims-controller';
import * as fs from 'fs';
import { MODULES_DIR as KAMAILIO_MODULES_DIR } from '../../application/use-cases/kamailio-source-build';

export type EasycoreCscfRole = 'pcscf' | 'icscf' | 'scscf';

const CSCF_LABEL: Record<EasycoreCscfRole, string> = { pcscf: 'P-CSCF', icscf: 'I-CSCF', scscf: 'S-CSCF' };

/** HEPv3 capture ids, the values EasyIMS uses (101/102/103). */
export const EASYCORE_HEP_CAPTURE_ID: Record<EasycoreCscfRole, number> = { pcscf: 101, icscf: 102, scscf: 103 };

// Same collector as the legacy stack: loopback only (HEP is unauthenticated),
// one port per CSCF (CAPTURE_PORTS) so the collector labels each message by
// the port it arrived on. The easycore templates additionally send HEPv3 with
// HEP_CAPTURE_ID, which the collector's parser accepts as well.
const HEP_COLLECTOR_BIND = '127.0.0.1';

/**
 * The capture defines for one CSCF.
 *
 * CAPTURE_NODE is unconditional for the same reason as on the legacy stack:
 * siptrace has to be resident from the first Configure so capture can be
 * switched over RPC, never by a restart (restarting P-CSCF drops every UE's
 * IPsec SA). Unlike the legacy generator there is no old-template fallback:
 * every easycore template understands CAPTURE_TRACE_ON.
 */
export function easycoreCaptureDefines(role: EasycoreCscfRole, traceOn: boolean): string {
  return `
// NMS SIP tracing -- HEPv3 to the NMS collector on this instance's own port
// (${CSCF_LABEL[role]}). siptrace is always loaded; CAPTURE_TRACE_ON (and the
// $shv(trace_on) mirror, kept in step by the NMS over pv.shvSet) decides
// whether it is running.
#!define CAPTURE_NODE "sip:${HEP_COLLECTOR_BIND}:${CAPTURE_PORTS[role]}"
#!define HEP_CAPTURE_ID ${EASYCORE_HEP_CAPTURE_ID[role]}
${traceOn ? '#!define CAPTURE_TRACE_ON\n' : ''}`;
}

function isIpv4(a: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(a);
}

export interface EasycorePcscfIncludeParams {
  pcscfIp: string;
  pcscfPort: number;
  icscfIp: string;
  icscfPort: number;
  rtpEngineIp: string;
  imsDomain: string;
  epcDomain: string;
  additionalDomains?: string[];
  /** WITH_N5 (and WITH_N5_REG): Kamailio 6.0+ with the nghttp2 module. */
  http2N5Available: boolean;
  sipTracing?: boolean;
}

export function easycorePcscfIncludeCfg(p: EasycorePcscfIncludeParams): string {
  const extraAliases = (p.additionalDomains ?? []).map(d => `alias=pcscf.${d}`).join('\n');
  // tcp_source_ipv4 is the EasyIMS reference's: a TCP connection the P-CSCF
  // opens without a forced socket otherwise binds to its first TCP listener.
  const tcpSource = isIpv4(p.pcscfIp) ? `tcp_source_ipv4=${p.pcscfIp}\n` : '';
  return `# Open5GS NMS — P-CSCF include (generated by Configure, EasyCore stack)
listen=udp:${p.pcscfIp}:${p.pcscfPort}
listen=tcp:${p.pcscfIp}:${p.pcscfPort}
${tcpSource}
##!define WITH_PROMETHEUS

#!define IPSEC_LISTEN_ADDR "${p.pcscfIp}"
#!define IPSEC_CLIENT_PORT 5100
#!define IPSEC_SERVER_PORT 6100
#!define IPSEC_MAX_CONN 10
#!define IPSEC_DELETE_UNUSED_TUNNELS 1
// The P-CSCF's SIP port: a REGISTER received on any other port came over a
// UE's IPsec security association (route/register.cfg).
#!define PCSCF_SIP_PORT ${p.pcscfPort}
#!define IPSEC_FORWARD_FLAGS 897
#!define RX_IMS_REG_DIALOG_DIRECTION 3
#!define RX_AF_SIGNALING_IP "${p.pcscfIp}"
#!substdef "/N5_BIND_IP/${p.pcscfIp}/g"
#!substdef "/N5_BIND_PORT/7777/g"
#!substdef "/SCP_BIND_IP/127.0.0.200/g"
#!substdef "/SCP_BIND_PORT/7777/g"
#!substdef "/N5_QOS_REF_AUDIO//g"
#!substdef "/N5_QOS_REF_VIDEO//g"
##!define VIDEO_MAX_KBPS 0

alias=pcscf.${p.imsDomain}
${extraAliases}
// The I-CSCF, by address (never a name: CLAUDE.md gotcha #6).
#!define ICSCF_URI "sip:${p.icscfIp}:${p.icscfPort}"
// rtpengine control socket (listen-ng in /etc/rtpengine/rtpengine.conf).
#!define RTPENGINE_SOCK "1 == udp:${p.rtpEngineIp}:2223"
#!define MY_WS_PORT 80
#!define MY_WSS_PORT 443
#!define PCSCF_URL "sip:pcscf.${p.imsDomain}:${p.pcscfPort}"
#!define TCP_PROCESSES 8
#!substdef "/UE_REGISTRATION_EXPIRES/7200/g"
#!substdef "/CONTACT_DELETE_DELAY/120/g"
#!subst "/NETWORKNAME/${p.imsDomain}/g"
#!subst "/HOSTNAME/pcscf.${p.imsDomain}/g"
#!subst "/PCRF_REALM/${p.epcDomain}/g"
#!define DB_URL "mysql://pcscf:heslo@127.0.0.1/pcscf"
#!define SQLOPS_DBURL "pcscf=>mysql://pcscf:heslo@127.0.0.1/pcscf"

// Rx (4G, PCRF) and N5 (5G, PCF) together; Rx first, N5 on Rx failure.
// WITH_N5 needs Kamailio 6.0+ AND the nghttp2 module (the PCF's notification
// listener): without either, the N5 routes are a fatal config-parse error, so
// both N5 defines stay off and 5G calls keep the Rx-only limitation.
#!define WITH_RX
${p.http2N5Available ? '#!define WITH_N5' : '##!define WITH_N5 // off: Kamailio 6.0+ with nghttp2 not detected'}
${p.http2N5Available ? '#!define WITH_N5_REG' : '##!define WITH_N5_REG'}
##!define WITH_WIFI_QOS
##!define WITH_WIFI_POOL_CHECK
// The reg event: the P-CSCF subscribes to each UE's registration state at
// the S-CSCF, so a network-initiated de-registration reaches it.
#!define WITH_REGINFO
#!define WITH_NAT
#!define FORCE_RTPRELAY
#!define WITH_TCP
// Keepalive OPTIONS (interval: the IMS page's keepalive setting, written into
// kamailio_pcscf.cfg). NATPING_SKIP_IPSEC pings only UEs registered without
// IPsec: an IPsec UE is reached on its protected port and does not need a
// ping that would hold its radio out of idle.
#!define WITH_NATPING
#!define NATPING_SKIP_IPSEC
#!define WITH_IPSEC
#!define WITH_IMS_HDR_CACHE
#!define WITH_PING_UDP
#!define WITH_PING_TCP
${easycoreCaptureDefines('pcscf', p.sipTracing === true)}`;
}

export interface EasycoreIcscfIncludeParams {
  icscfIp: string;
  icscfPort: number;
  imsDomain: string;
  additionalDomains?: string[];
  sipTracing?: boolean;
}

export function easycoreIcscfIncludeCfg(p: EasycoreIcscfIncludeParams): string {
  const extraAliases = (p.additionalDomains ?? []).map(d => `alias=${d}`).join('\n');
  return `# Open5GS NMS — I-CSCF include (generated by Configure, EasyCore stack)
listen=udp:${p.icscfIp}:${p.icscfPort}
listen=tcp:${p.icscfIp}:${p.icscfPort}

##!define WITH_PROMETHEUS
alias=${p.imsDomain}
alias=icscf.${p.imsDomain}
${extraAliases}
#!define NETWORKNAME "${p.imsDomain}"
#!define HOSTNAME "icscf.${p.imsDomain}"
#!subst "/NETWORKNAME/${p.imsDomain}/"
#!substdef "/UE_REGISTRATION_EXPIRES/7200/g"
#!define DB_URL "mysql://icscf:heslo@127.0.0.1/icscf"
#!define WITH_TCP
#!define ENUM_SUFFIX "e164.arpa."
${easycoreCaptureDefines('icscf', p.sipTracing === true)}`;
}

/**
 * The easycore S-CSCF include takes everything the legacy one does (the SAME
 * ScscfIncludeParams, built by the same scscfParamsFromState(), so a feature
 * flag cannot exist on one stack and be forgotten on the other) plus the two
 * addresses the EasyIMS script needs that the legacy one did not.
 */
export interface EasycoreScscfExtras {
  icscfIp: string;
  icscfPort: number;
}

/** Realm of an OCS Origin-Host: everything after its first label. */
export function ocsRealmOf(originHost: string): string {
  const i = originHost.indexOf('.');
  return i > 0 ? originHost.slice(i + 1) : originHost;
}

export function easycoreScscfIncludeCfg(p: ScscfIncludeParams, x: EasycoreScscfExtras): string {
  const extraAliases = (p.additionalDomains ?? []).map(d => `alias=scscf.${d}`).join('\n');
  const blockImsSms = p.blockImsSms ? '#!define BLOCK_IMS_SMS\n' : '';
  // SMSC_SOURCE_IP: a MESSAGE that VectorCore itself sends (an MT SMS) is not
  // relayed back to it. Its source address is its SIP bind address.
  const routeSmsToVectorcore = p.routeSmsToVectorcore
    ? `#!define ROUTE_SMS_TO_VECTORCORE\n#!define VECTORCORE_SMSC_IP "${p.routeSmsToVectorcore.ip}"\n` +
      `#!define VECTORCORE_SMSC_PORT "${p.routeSmsToVectorcore.port}"\n#!define SMSC_SOURCE_IP "${p.routeSmsToVectorcore.ip}"\n`
    : '';
  // Ro to SigScale OCS by REALM routing (EasyIMS ADR-0031), not the legacy
  // stack's ro_forced_peer: RO_DEST_REALM is the OCS's realm, which
  // scscfDiameterXml's <Realm> entry routes to the OCS peer. Only the
  // originating leg is charged (legacy parity: "caller pays"), the identity is
  // the MSISDN (what Gy uses, so one account serves data and voice), and a
  // charging failure at setup rejects the call -- RO_SETUP_CONTINUE needs
  // dlg_set_timeout() and is left off.
  const voiceCharging = ((): string => {
    if (!p.voiceCharging) return '';
    const mcc = p.mcc.padStart(3, '0');
    const mnc = p.mnc.padStart(2, '0');
    // IMSI of this PLMN, for route[RO_IDENTITY] (EasyIMS's ChargingIMSIRe).
    const plmn = `${p.mcc}${p.mnc}`;
    const imsiRe = `^${plmn}[0-9]{${Math.max(15 - plmn.length, 1)}}$`;
    return [
      `#!define WITH_RO`,
      `#!define RO_CHARGE_ORIG`,
      `##!define WITH_RO_TERM`,
      `#!define RO_CHARGE_FORWARDED`,
      `#!define RO_CHARGE_CONFERENCE`,
      `##!define RO_IDENTITY_SIP`,
      `##!define RO_SETUP_CONTINUE`,
      `##!define RO_ANNOUNCE`,
      `##!define RO_WARNING_TONE`,
      `#!define RO_DEST_REALM "${ocsRealmOf(p.voiceCharging.ocsOriginHost)}"`,
      `#!define RO_MNC "${mnc}"`,
      `#!define RO_MCC "${mcc}"`,
      `#!define RO_ROOT "32260@3gpp.org"`,
      `#!define RO_EXT "ext"`,
      `#!define RO_RELEASE "8"`,
      `#!define RO_RESERVE 30`,
      `#!define RO_UPDATE 30`,
      `#!define RO_EARLY 5`,
      `#!define RO_VALIDITY 7200`,
      `#!define RO_VOICE_SI 1000`,
      `#!define RO_VOICE_RG 100`,
      `#!define RO_VIDEO_SI 1001`,
      `#!define RO_VIDEO_RG 200`,
      `#!define RO_MIDCALL_CONTINUE 0`,
      // EasyIMS's ims_charging refuses to load with a cap below 1 s (it is
      // the uncharged-continuation limit, read only when RO_MIDCALL_CONTINUE
      // is 1). 3600 = EasyIMS's own default of 60 minutes.
      `#!define RO_CAP_SECS 3600`,
      `#!define RO_REJECT_CODE "500"`,
      `#!define RO_REJECT_REASON "Server Internal Error - Charging system unreachable"`,
      `#!define RO_NOCREDIT_CODE "402"`,
      `#!define RO_NOCREDIT_REASON "Payment Required - Credit limit reached"`,
      `#!define RO_PROMPT_HDR "X-EasyIMS-Prompt: im-sorry&cannot-complete-as-dialed\\r\\n"`,
      `#!define RO_WARNING_SECS 0`,
      `#!define RO_TONE_FILE "/usr/share/asterisk/sounds/en/beep.wav"`,
      `#!define RO_RECORD_FILE "/var/lib/kamailio_scscf/charging-records.log"`,
      `#!define RO_RECORD_POLICY "reject"`,
      `#!define RO_IMSI_RE "${imsiRe}"`,
      // No TAS on this deployment: an empty address never matches $si.
      `#!define RO_TAS_IP ""`,
      ``,
    ].join('\n');
  })();
  const cdrAccounting = p.cdrAccounting ? '#!define WITH_CDR\n' : '';
  return `# Open5GS NMS — S-CSCF include (generated by Configure, EasyCore stack)
listen=udp:${p.scscfIp}:${p.scscfPort}
listen=tcp:${p.scscfIp}:${p.scscfPort}

##!define WITH_PROMETHEUS
// PSTN breakout: dispatcher set 1 (dispatcher.list, owned by the PSTN Gateway
// module once it is configured) is Asterisk. Always defined: the PSTN module
// can be switched on later without regenerating this file, and with an empty
// set the script answers 503 rather than misrouting.
#!define WITH_PSTN_GW
##!define RINGBACK_NETWORK
##!define WITH_PLAY_MEDIA
#!define ICSCF_URI "sip:${x.icscfIp}:${x.icscfPort}"
#!define NETWORKNAME "${p.imsDomain}"
#!define NETWORKNAME_ESC "${p.imsDomain}"
#!define HOSTNAME "scscf.${p.imsDomain}"
#!define HOSTNAME_ESC "scscf\\.${p.imsDomain}"
#!define URI "sip:scscf.${p.imsDomain}:${p.scscfPort}"
#!subst "/NETWORKNAME/${p.imsDomain}/"
alias=scscf.${p.imsDomain}
${extraAliases}
#!define ENUM_SUFFIX "e164.arpa."
#!define DB_URL "mysql://scscf:heslo@127.0.0.1/scscf"
#!define REG_AUTH_DEFAULT_ALG "HSS-Selected"
##!define REG_AUTH_ALLOW_AKAV2
#!define TCP_PROCESSES 3
#!substdef "/UE_REGISTRATION_EXPIRES/7200/g"
#!define WITH_TCP
${blockImsSms}${routeSmsToVectorcore}${voiceCharging}${cdrAccounting}${easycoreCaptureDefines('scscf', p.sipTracing === true)}`;
}

// ── Diameter ────────────────────────────────────────────────────────────────
// P-CSCF's pcscf.xml is identical on both stacks (and keeps the PCRF <Peer>,
// CLAUDE.md #13), so ims-controller.ts's pcscfDiameterXml() serves both.

/** I-CSCF: the EasyIMS file. Tc 5 s rather than 30 (the HSS is local and back
 *  within seconds of a restart; every registration needs it). */
export function easycoreIcscfDiameterXml(p: { icscfIp: string; imsDomain: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<DiameterPeer
    FQDN="icscf.${p.imsDomain}"
    Realm="${p.imsDomain}"
    Vendor_Id="10415"
    Product_Name="Kamailio I-CSCF"
    AcceptUnknownPeers="0"
    DropUnknownOnDisconnect="1"
    Tc="5"
    Workers="1"
    QueueLength="32">
  <Acceptor port="3869" bind="${p.icscfIp}"/>
  <Auth id="16777216" vendor="10415"/>
  <Auth id="16777216" vendor="4491"/>
  <Auth id="16777216" vendor="13019"/>
  <Auth id="16777216" vendor="0"/>
  <SupportedVendor vendor="10415"/>
  <SupportedVendor vendor="4491"/>
  <SupportedVendor vendor="13019"/>
  <Peer FQDN="hss.${p.imsDomain}" port="3868"/>
  <DefaultRoute FQDN="hss.${p.imsDomain}" metric="10"/>
</DiameterPeer>
`;
}

/**
 * S-CSCF: the EasyIMS file. With voice charging on, the OCS is a <Peer> plus
 * a <Realm> route for its realm (RO_DEST_REALM), which is how the easycore
 * script addresses CCRs; Cx keeps the HSS default route.
 */
export function easycoreScscfDiameterXml(p: {
  scscfIp: string; imsDomain: string; ocsPeer?: { fqdn: string; port: number };
}): string {
  const tx = p.ocsPeer ? '\n    TransactionTimeout="5"' : '';
  const ocs = p.ocsPeer
    ? `\n  <!-- Online charging: SigScale OCS. -->\n  <Peer FQDN="${p.ocsPeer.fqdn}" port="${p.ocsPeer.port}"/>` +
      `\n  <Realm name="${ocsRealmOf(p.ocsPeer.fqdn)}">\n    <Route FQDN="${p.ocsPeer.fqdn}" metric="10"/>\n  </Realm>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<DiameterPeer
    FQDN="scscf.${p.imsDomain}"
    Realm="${p.imsDomain}"
    Vendor_Id="10415"
    Product_Name="Kamailio S-CSCF"
    AcceptUnknownPeers="0"
    DropUnknownOnDisconnect="1"
    Tc="5"
    Workers="1"${tx}
    QueueLength="32">
  <Acceptor port="3870" bind="${p.scscfIp}"/>
  <Auth id="16777216" vendor="10415"/>
  <Auth id="16777216" vendor="4491"/>
  <Auth id="16777216" vendor="13019"/>
  <Auth id="16777216" vendor="0"/>
  <Auth id="4" vendor="10415"/>
  <Acct id="4" vendor="10415"/>
  <SupportedVendor vendor="10415"/>
  <SupportedVendor vendor="4491"/>
  <SupportedVendor vendor="13019"/>
  <Peer FQDN="hss.${p.imsDomain}" port="3868"/>${ocs}
  <DefaultRoute FQDN="hss.${p.imsDomain}" metric="10"/>
</DiameterPeer>
`;
}

// ── pyHSS 2.0.2 ─────────────────────────────────────────────────────────────
// Derived FROM the legacy generators' output rather than written out a second
// time, so the two stacks cannot drift on anything but the values below. Each
// replacement must match exactly once, or the function throws (a legacy edit
// that moved one of these lines fails the easycore golden test loudly instead
// of shipping an unconverted file).

function replaceOnce(text: string, from: string, to: string, what: string): string {
  const n = text.split(from).length - 1;
  if (n !== 1) throw new Error(`easycore pyHSS: expected exactly one ${JSON.stringify(from)} in ${what}, found ${n}`);
  return text.replace(from, to);
}

/**
 * pyHSS config for the EasyCore pyHSS (2.0.2 + EasyIMS patches + NMS 0011):
 * the legacy file with three values changed to the EasyIMS reference's --
 * diameter_request_timeout 60 (3 s timed real Cx requests out under load),
 * send_dwr True, sqlalchemy_pool_recycle 300 (15 s churned the MariaDB pool for
 * nothing). Everything else stays the NMS's: provisioning unlocked with the
 * NMS key (the NMS provisions subscribers over the API), enable_insecure_auc
 * on (the NMS syncs K/OPc), metrics on 127.0.1.11:9191, and the config at
 * /opt/pyhss/config.yaml (the units set PYHSS_CONFIG to it).
 */
export function easycorePyhssConfigFromLegacy(legacyYaml: string): string {
  let y = legacyYaml;
  y = replaceOnce(y, '  diameter_request_timeout: 3\n', '  diameter_request_timeout: 60\n', 'config.yaml');
  y = replaceOnce(y, '  send_dwr: False\n', '  send_dwr: True\n', 'config.yaml');
  y = replaceOnce(y, '  sqlalchemy_pool_recycle: 15\n', '  sqlalchemy_pool_recycle: 300\n', 'config.yaml');
  return y;
}

/** The pyHSS venv interpreter build-pyhss.sh creates. */
export const EASYCORE_PYHSS_PYTHON = '/opt/pyhss/.venv/bin/python';

/** A pyHSS unit: the legacy unit (same name, ordering, dependencies and
 *  PYHSS_CONFIG) run by the venv interpreter instead of the system python. */
export function easycorePyhssUnitFromLegacy(legacyUnit: string): string {
  return replaceOnce(legacyUnit, 'ExecStart=/usr/bin/python3 ', `ExecStart=${EASYCORE_PYHSS_PYTHON} `, 'a pyHSS unit');
}

// ── Database schema (idempotent) ────────────────────────────────────────────

/**
 * pcscf_location as the EasyIMS ims_usrloc_pcscf (master) module expects it:
 * table version 10, which adds start_time/t_start_time and the
 * (aor, received_port) key over the legacy table's version 7. Kamailio refuses
 * to start on a version mismatch, so this is not optional on easycore.
 * Verbatim from EasyIMS packaging/kamailio/upstream/utils/kamctl/mysql/
 * ims_usrloc_pcscf-create.sql.
 */
export const EASYCORE_PCSCF_LOCATION_VERSION = 10;
export const EASYCORE_PCSCF_LOCATION_SQL = `CREATE TABLE \`pcscf_location\` (
    \`id\` INT(10) UNSIGNED AUTO_INCREMENT PRIMARY KEY NOT NULL,
    \`domain\` VARCHAR(64) NOT NULL,
    \`aor\` VARCHAR(255) NOT NULL,
    \`host\` VARCHAR(100) NOT NULL,
    \`port\` INT(10) NOT NULL,
    \`received\` VARCHAR(128) DEFAULT NULL,
    \`received_port\` INT(10) UNSIGNED DEFAULT NULL,
    \`received_proto\` INT(10) UNSIGNED DEFAULT NULL,
    \`path\` VARCHAR(512) DEFAULT NULL,
    \`rinstance\` VARCHAR(255) DEFAULT NULL,
    \`rx_session_id\` VARCHAR(256) DEFAULT NULL,
    \`reg_state\` TINYINT(4) DEFAULT NULL,
    \`expires\` DATETIME DEFAULT '2030-05-28 21:32:15',
    \`service_routes\` VARCHAR(2048) DEFAULT NULL,
    \`socket\` VARCHAR(64) DEFAULT NULL,
    \`public_ids\` VARCHAR(2048) DEFAULT NULL,
    \`security_type\` INT(11) DEFAULT NULL,
    \`protocol\` VARCHAR(5) DEFAULT NULL,
    \`mode\` VARCHAR(10) DEFAULT NULL,
    \`ck\` VARCHAR(100) DEFAULT NULL,
    \`ik\` VARCHAR(100) DEFAULT NULL,
    \`ealg\` VARCHAR(20) DEFAULT NULL,
    \`ialg\` VARCHAR(20) DEFAULT NULL,
    \`port_pc\` INT(11) UNSIGNED DEFAULT NULL,
    \`port_ps\` INT(11) UNSIGNED DEFAULT NULL,
    \`port_uc\` INT(11) UNSIGNED DEFAULT NULL,
    \`port_us\` INT(11) UNSIGNED DEFAULT NULL,
    \`spi_pc\` INT(11) UNSIGNED DEFAULT NULL,
    \`spi_ps\` INT(11) UNSIGNED DEFAULT NULL,
    \`spi_uc\` INT(11) UNSIGNED DEFAULT NULL,
    \`spi_us\` INT(11) UNSIGNED DEFAULT NULL,
    \`start_time\` INT(10) UNSIGNED DEFAULT NULL,
    \`t_security_type\` INT(11) DEFAULT NULL,
    \`t_mode\` VARCHAR(10) DEFAULT NULL,
    \`t_ck\` VARCHAR(100) DEFAULT NULL,
    \`t_ik\` VARCHAR(100) DEFAULT NULL,
    \`t_ealg\` VARCHAR(20) DEFAULT NULL,
    \`t_ialg\` VARCHAR(20) DEFAULT NULL,
    \`t_port_pc\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_port_ps\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_port_uc\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_port_us\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_spi_pc\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_spi_ps\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_spi_uc\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_spi_us\` INT(11) UNSIGNED DEFAULT NULL,
    \`t_start_time\` INT(10) UNSIGNED DEFAULT NULL,
    CONSTRAINT aor_port_idx UNIQUE (\`aor\`, \`received_port\`)
);`;

/**
 * acc/missed_calls columns the easycore S-CSCF's acc db_extra writes (EasyIMS
 * dbfixups.go, scscf_acc_extra). ADD COLUMN IF NOT EXISTS, so it is safe on
 * every Configure and a no-op for src_user/dst_user, which the legacy stack
 * already added (as VARCHAR(255) NULL -- kept as they are).
 */
export const EASYCORE_ACC_EXTRA_COLUMNS: ReadonlyArray<readonly [string, number]> = [
  ['src_user', 128], ['dst_user', 128], ['start_ts', 16],
  ['pani_a', 200], ['pani_b', 200], ['video_o', 1], ['video_a', 1],
  ['hist', 500], ['dir', 8],
];

/**
 * Every schema statement the easycore stack adds on top of the legacy schema,
 * in order, as [database, sql]. All idempotent except the pcscf_location
 * rebuild, which the caller runs only when the table's recorded version is not
 * EASYCORE_PCSCF_LOCATION_VERSION (see easycorePcscfLocationRebuildSql).
 */
export function easycoreSchemaStatements(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const t of ['acc', 'missed_calls']) {
    const cols = EASYCORE_ACC_EXTRA_COLUMNS
      .map(([n, size]) => `ADD COLUMN IF NOT EXISTS \`${n}\` VARCHAR(${size}) NOT NULL DEFAULT ''`)
      .join(', ');
    out.push(['scscf', `ALTER TABLE \`${t}\` ${cols};`]);
  }
  // The htable-backed tables the easycore P-CSCF saves N5 registration
  // sessions (n5_reg) and UE access records (ue_acc) to; ue_access uses the
  // stock `htable` table itself (htable-create.sql, sourced first).
  out.push(['pcscf', 'CREATE TABLE IF NOT EXISTS `n5_reg` LIKE `htable`;']);
  out.push(['pcscf', 'CREATE TABLE IF NOT EXISTS `ue_acc` LIKE `htable`;']);
  return out;
}

/** Drop and recreate pcscf_location at version 10 (registrations are lost;
 *  the UEs register again). Run only on a version mismatch. */
export function easycorePcscfLocationRebuildSql(): string {
  return [
    'DROP TABLE IF EXISTS pcscf_location;',
    "DELETE FROM version WHERE table_name='pcscf_location';",
    EASYCORE_PCSCF_LOCATION_SQL,
    `INSERT INTO version (table_name, table_version) VALUES ('pcscf_location','${EASYCORE_PCSCF_LOCATION_VERSION}');`,
  ].join('\n');
}

// ── EasyCore IMS software on a host that does not have it yet ───────────────
// A host migrated with migrate-host.sh already has the EasyCore Kamailio and
// pyHSS. A FRESH EasyCore host (bootstrap-fresh-host.sh builds only the core)
// does not, and IMS Install there skips the legacy Kamailio/pyHSS steps, so
// without this nothing would ever build them. Same scripts the migration
// used, so both kinds of host run identical builds.

export const EASYCORE_KAMAILIO_STAGE = '/opt/easycore-stage/kamailio';
export const EASYCORE_PYHSS_STAGE = '/opt/easycore-stage/pyhss';
export const EASYCORE_IMS_BACKUP_ROOT = '/etc/open5gs-nms/easycore-backups';
const EASYCORE_CSCF_UNITS = ['kamailio-pcscf', 'kamailio-icscf', 'kamailio-scscf', 'kamailio-smsc'];

/**
 * Pure: the host script that builds and installs whichever EasyCore IMS
 * component is missing. repoDir is the open5gs-nms checkout on the host.
 * Kamailio is installed with every CSCF stopped and by same-directory rename
 * (install-stage.sh via migrate-host.sh kamailio-install), never cp over a
 * mapped .so. An existing /opt/pyhss that is not the EasyCore build is moved
 * aside, never deleted.
 */
export function easycoreImsSoftwareScript(opts: { repoDir: string; needKamailio: boolean; needPyhss: boolean }): string {
  if (!/^\/[\w./-]+$/.test(opts.repoDir)) throw new Error(`easycoreImsSoftwareScript: unsafe repoDir ${JSON.stringify(opts.repoDir)}`);
  const ec = `${opts.repoDir}/backup-restore/easycore`;
  const lines = ['set -euo pipefail', `EC='${ec}'`, 'ts=$(date -u +%Y%m%dT%H%M%SZ)'];
  if (opts.needKamailio) {
    lines.push(
      'echo "==STEP:easycore_kamailio_build=="',
      `bash "$EC/kamailio/build-kamailio.sh" --stage ${EASYCORE_KAMAILIO_STAGE} --jobs 2`,
      `for u in ${EASYCORE_CSCF_UNITS.join(' ')}; do systemctl stop "$u" 2>/dev/null || true; done`,
      `backup=${EASYCORE_IMS_BACKUP_ROOT}/ims-install-kamailio-$ts`,
      'install -d -m 0700 "$backup"',
      `bash "$EC/migrate-host.sh" kamailio-install ${EASYCORE_KAMAILIO_STAGE} "$backup"`,
    );
  }
  if (opts.needPyhss) {
    lines.push(
      'echo "==STEP:easycore_pyhss_build=="',
      `bash "$EC/build-pyhss.sh" --stage ${EASYCORE_PYHSS_STAGE}`,
      'for u in $(cd /etc/systemd/system && ls pyhss-*.service 2>/dev/null | sed "s/\\.service$//"); do systemctl stop "$u" || true; done',
      'if [ -e /opt/pyhss ]; then mv /opt/pyhss "/opt/pyhss.pre-easycore-$ts"; echo "moved the previous /opt/pyhss to /opt/pyhss.pre-easycore-$ts"; fi',
      `cp -a ${EASYCORE_PYHSS_STAGE} /opt/pyhss`,
      `test -x ${EASYCORE_PYHSS_PYTHON}`,
      'echo "EasyCore pyHSS installed at /opt/pyhss"',
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * What, if anything, shows the installed Kamailio is not the EasyCore build:
 * the two things the EasyCore scripts need from it that the legacy build
 * lacks (the nghttp2 module, and ims_charging with EasyIMS patch 0025). An
 * empty list means ready.
 */
export function easycoreKamailioMissing(modulesDir = `/proc/1/root${KAMAILIO_MODULES_DIR}`): string[] {
  const missing: string[] = [];
  if (!fs.existsSync(`${modulesDir}/nghttp2.so`)) missing.push('no nghttp2.so');
  try {
    if (!fs.readFileSync(`${modulesDir}/ims_charging.so`).includes('ccfh_midcall')) {
      missing.push('ims_charging.so lacks the EasyIMS charging patches');
    }
  } catch {
    missing.push('no ims_charging.so');
  }
  return missing;
}
