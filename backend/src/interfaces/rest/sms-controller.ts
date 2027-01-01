import { Router, Request, Response } from 'express';
import { startStoppedDependents, restartUnitsAndVerify, describeFailedUnits, UnitsUpResult } from '../../domain/services/systemd-dependents';
import { exec, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import pino from 'pino';
import * as yaml from 'js-yaml';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { ISubscriberRepository } from '../../domain/interfaces/subscriber-repository';
import { requireAdmin } from './middleware/auth-middleware';
import { convertRepeatedMapKeysToArray } from '../../infrastructure/yaml/yaml-config-repository';
import { upsertVtyDirectives, OwnedDirective } from '../../domain/services/vty-config-ownership';
import { asyncRoute } from './middleware/async-route';

// Module-scope, for the config generators below, which run outside any one
// request handler's own logger scope (same idiom as gsm-controller's cfgLogger).
const cfgLogger = pino({ name: 'sms-osmocom-config' });

const execFileAsync = promisify(execFile);

const nsenter = async (cmd: string, args: string[] = [], timeoutMs = 15000): Promise<{ stdout: string; stderr: string }> =>
  execFileAsync('nsenter', ['-t', '1', '-m', '-u', '-i', '-p', cmd, ...args], {
    timeout: timeoutMs,
    encoding: 'utf-8',
    env: { ...process.env, DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/var/run/dbus/system_bus_socket' },
  });

const HOST_MME_YAML    = '/proc/1/root/etc/open5gs/mme.yaml';
const HOST_OSMOCOM_DIR = '/proc/1/root/etc/osmocom';

interface SmsConfigFile {
  path: string; label: string; group: string; language: string;
  restartServices: string[]; exists: boolean;
}

const SMS_CONFIG_MANIFEST: Omit<SmsConfigFile, 'exists'>[] = [
  { path: `${HOST_OSMOCOM_DIR}/osmo-stp.cfg`,      label: 'osmo-stp.cfg',  group: 'Osmocom',  language: 'ini',  restartServices: ['osmo-stp']      },
  { path: `${HOST_OSMOCOM_DIR}/osmo-hlr.cfg`,      label: 'osmo-hlr.cfg',  group: 'Osmocom',  language: 'ini',  restartServices: ['osmo-hlr']      },
  { path: `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`,      label: 'osmo-msc.cfg',  group: 'Osmocom',  language: 'ini',  restartServices: ['osmo-msc']      },
];

const SMS_ALLOWED_PATHS = new Set(SMS_CONFIG_MANIFEST.map(f => f.path));
const HOST_SGSAP_BAK   = '/proc/1/root/etc/open5gs/.sgsap.bak';
// Path as seen from the HOST (via nsenter), not via /proc/1/root:
const HOST_HLR_DB      = '/var/lib/osmocom/hlr.db';

// Standard Osmocom VTY telnet port for osmo-msc.
const MSC_VTY_PORT = 4254;

// Sends the VTY commands over a raw TCP socket entirely in Python argv — never
// interpolated into a shell string — so command/VTY injection isn't possible
// even from attacker-controlled `text`. Runs inside the host netns via nsenter
// since the VTY only binds a host-local IP unreachable from inside this container.
/**
 * Whether osmo-msc accepted a VTY `subscriber msisdn ... sms ... send` command.
 *
 * The osmo VTY answers every refusal on a line starting with `%` -- including
 * `% No subscriber found for msisdn N`, the usual answer for a subscriber that
 * is not attached (not in the VLR). The old check matched only three specific
 * `%` messages, so that one was reported as a successful send while nothing was
 * queued.
 */
export function vtySendSmsResult(output: string): { ok: boolean; error?: string } {
  const refusal = output.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith('%'));
  if (refusal) return { ok: false, error: refusal.replace(/^%\s*/, '') };
  if (/Connection refused|Traceback/i.test(output)) {
    return { ok: false, error: 'could not reach the osmo-msc VTY' };
  }
  return { ok: true };
}

const VTY_SEND_SMS_SCRIPT = `
import socket, sys, time
host, port, to, frm, text = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5]
s = socket.create_connection((host, port), timeout=5)
s.settimeout(2)
def drain():
    out = b''
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk: break
            out += chunk
    except socket.timeout:
        pass
    return out
drain()
s.sendall(b'enable\\r\\n')
time.sleep(0.3)
drain()
cmd = 'subscriber msisdn ' + to + ' sms sender msisdn ' + frm + ' send ' + text + '\\r\\n'
s.sendall(cmd.encode())
time.sleep(0.5)
print(drain().decode(errors='replace'))
s.close()
`;

// Registers/updates one SMPP ESME on the live osmo-msc VTY, then persists it
// to disk with the VTY's own `write` command — applies instantly with no
// osmo-msc restart (confirmed live: adding/removing an esme this way takes
// effect immediately, no SMS-service interruption), and `write` writes the
// running-config back to the same file osmo-msc was launched with, so a
// future restart (of osmo-msc itself, or the host) doesn't lose it. argv-only,
// same injection-safe pattern as VTY_SEND_SMS_SCRIPT above.
const VTY_UPSERT_ESME_SCRIPT = `
import socket, sys, time
host, port, name, password = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
# argv[5] (optional): '1' -> also set this ESME as osmo-msc's MO default-route
# (used by the VectorCore SMSC 2G<->4G bridge so every 2G MO SMS is handed to
# VectorCore for routing). Absent/'0' -> plain ESME, as SMS-over-SGs / MMS use.
defroute = len(sys.argv) > 5 and sys.argv[5] == '1'
s = socket.create_connection((host, port), timeout=5)
s.settimeout(2)
def drain():
    out = b''
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk: break
            out += chunk
    except socket.timeout:
        pass
    return out
drain()
cmds = ['enable', 'configure terminal', 'smpp', 'esme ' + name, 'password ' + password, 'dcs-transparent']
if defroute:
    cmds += ['default-route']
cmds += ['end', 'write']
for cmd in cmds:
    s.sendall((cmd + '\\r\\n').encode())
    time.sleep(0.3)
print(drain().decode(errors='replace'))
s.close()
`;

// ─── Config templates ──────────────────────────────────────────────────────────

export function osmostpCfg(): string {
  // `xua rkm routing-key-allocation dynamic-permitted` — found live (2G GSM
  // module bring-up): `accept-asp-connections dynamic-permitted` above only
  // lets a NEW ASP connect at all; it does NOT let that ASP dynamically
  // allocate its own routing-key/AS, which is a separate RKM (Routing Key
  // Management) policy. Without this, a new SIGTRAN client that doesn't have
  // a pre-defined `as`/routing-key entry here (e.g. osmo-bsc's A-interface
  // connection, auto-generated with routing context 1) gets rejected with
  // "RCTX 1 not found in configuration, and dynamic RKM allocation not
  // permitted" on every registration attempt, retried forever — confirmed
  // live via osmo-stp's own journal. Safe to enable unconditionally: SGs-SMS
  // (osmo-msc's only current consumer of this file) talks direct SCTP to
  // the MME and GSUP to osmo-hlr, neither through this STP at all, so
  // nothing about existing SMS-over-SGs behavior changes.
  //
  // point-code 0.24.1, not 0.23.1 — found live (2G GSM module bring-up,
  // real BSSMAP RESET testing): 0.23.1 is the conventional example "MSC"
  // point-code used throughout Osmocom's own docs/tutorials, and osmo-bsc's
  // auto-configuration (when its own cs7 instance isn't given explicitly)
  // defaults to assuming the MSC lives there. This file's own STP was
  // ALSO given 0.23.1 (presumably copied from the same convention without
  // registering that it's "the MSC's" address, not a generic STP one) —
  // meaning the STP and the real MSC (osmo-msc.cfg's own separately-set
  // `cs7 instance 0 / point-code 0.23.1`) were colliding on the identical
  // point-code. That's invalid SCCP topology (the STP needs its own
  // distinct address to route BSSAP messages *to* the MSC rather than
  // treating them as addressed to itself) and was silently swallowing
  // every real BSSAP message between osmo-bsc and osmo-msc — confirmed:
  // before this fix, no BSSMAP RESET ever completed between them despite
  // both sides showing a healthy SIGTRAN AS_ACTIVE state; after moving
  // only the STP to 0.24.1 (leaving osmo-msc.cfg's own real, hand-maintained
  // point-code untouched — it was already correct), a real "RESET ACK from
  // MSC" / "BSSMAP association is up" appeared immediately. Deliberately
  // fixed by moving the STP rather than editing osmo-msc.cfg itself — that
  // file carries real production config (SMPP/VectorCore, codec defaults,
  // SMSC retention policy) this module's own simplified config generator
  // does not model and must never overwrite.
  return `log stderr
 logging filter all 1
 logging print extended-timestamp 1
 logging print category 1
 logging print level 1
cs7 instance 0
 point-code 0.24.1
 xua rkm routing-key-allocation dynamic-permitted
 listen m3ua 2905
  accept-asp-connections dynamic-permitted
 listen sua 14001
  accept-asp-connections dynamic-permitted
line vty
 no login
`;
}

// Fresh-install fallback ONLY — configureSms() merges into the real on-disk
// osmo-hlr.cfg via upsertVtyDirectives() and never overwrites it wholesale.
//
// This function used to have zero callers anywhere in the codebase: nothing
// wrote osmo-hlr.cfg at all, even though POST /api/sms/configure accepts
// `hlrBindIp` and writes it into osmo-msc.cfg's `hlr remote-ip`. So changing
// hlrBindIp pointed MSC at an address OsmoHLR never bound, silently breaking
// SGs SMS — it only ever worked because nobody changed it off the 127.0.0.1
// default. It is wired up now, which also means the content below has to be
// genuinely complete rather than a sketch: the `ctrl` bind and the `ussd route`
// lines are both present in the real stock file this deployment runs and were
// both missing here.
// Note: osmo-hlr v1.5.0 only supports 'bind ip' under gsup — port is fixed at 4222
export function osmohlrCfg(hlrBindIp: string): string {
  return `log stderr
 logging filter all 1
 logging print extended-timestamp 1
 logging print category 1
 logging print level 1
hlr
 database /var/lib/osmocom/hlr.db
 gsup
  bind ip ${hlrBindIp}
 ussd route prefix *#100# internal own-msisdn
 ussd route prefix *#101# internal own-imsi
ctrl
 bind ${hlrBindIp}
line vty
 bind ${hlrBindIp}
 no login
`;
}

// Sidecar marker, not part of osmo-msc.cfg itself — see setMscMgwPeer() below
// for why this exists instead of a second module writing osmo-msc.cfg directly.
const HOST_MSC_MGW_MARKER = `${HOST_OSMOCOM_DIR}/.nms-msc-mgw.json`;

// The 2G GSM module (osmo-bsc, real A-interface voice) needs osmo-msc to have
// its own MGCP connection to an osmo-mgw for real voice bearers — SGs-SMS
// alone never needed one, so osmomscCfg() never wrote one. Rather than a
// second module writing osmo-msc.cfg directly (the exact class of bug
// CLAUDE.md's BIND9 shared-ownership lesson warns about — named.conf.options
// there, osmo-msc.cfg here), this module stays the *sole* writer of the
// file; other modules ask for something to be included via a small,
// targeted, persisted request instead. This marker is that request: any
// future configureSms() run — triggered from this module's own /configure,
// or from plmn-migration-usecase.ts, or anything else that calls it —
// re-reads it and keeps the mgw block included, so a GSM-module-unaware
// reconfigure (e.g. just changing MCC/MNC from the SMS page) can't silently
// drop it.
export function setMscMgwPeer(mgwBindIp: string | null): void {
  fs.mkdirSync(HOST_OSMOCOM_DIR, { recursive: true });
  if (mgwBindIp) fs.writeFileSync(HOST_MSC_MGW_MARKER, JSON.stringify({ mgwBindIp }), 'utf-8');
  else if (fs.existsSync(HOST_MSC_MGW_MARKER)) fs.unlinkSync(HOST_MSC_MGW_MARKER);
}

function readMscMgwPeer(): string | null {
  try {
    if (!fs.existsSync(HOST_MSC_MGW_MARKER)) return null;
    return JSON.parse(fs.readFileSync(HOST_MSC_MGW_MARKER, 'utf-8')).mgwBindIp ?? null;
  } catch { return null; }
}

export interface HlrSubscriberStatus {
  imsi: string;
  msisdn: string | null;
  hasAuthKeys: boolean;
  lastLuSeenCs: string | null;
  lastLuSeenPs: string | null;
}

// Read-only cross-module accessor (same pattern as readCurrentSmsConfig) —
// the 2G GSM module's own subscriber-status view needs this, but hlr.db
// stays solely written by this file, per the BIND9-style shared-ownership
// convention this project uses for every other shared config/DB.
export async function listHlrSubscriberStatus(): Promise<HlrSubscriberStatus[]> {
  try {
    const { stdout } = await nsenter('sqlite3', [
      HOST_HLR_DB,
      `SELECT s.imsi || '|' || COALESCE(s.msisdn,'') || '|' || ` +
      `(CASE WHEN a.subscriber_id IS NULL THEN '0' ELSE '1' END) || '|' || ` +
      `COALESCE(s.last_lu_seen,'') || '|' || COALESCE(s.last_lu_seen_ps,'') ` +
      `FROM subscriber s LEFT JOIN auc_3g a ON a.subscriber_id = s.id ORDER BY s.imsi;`,
    ]);
    return stdout.split('\n').map(l => l.trim()).filter(Boolean).map(line => {
      const [imsi, msisdn, hasKeys, luCs, luPs] = line.split('|');
      return {
        imsi,
        msisdn: msisdn || null,
        hasAuthKeys: hasKeys === '1',
        lastLuSeenCs: luCs || null,
        lastLuSeenPs: luPs || null,
      };
    });
  } catch {
    return [];
  }
}

export function osmomscCfg(mcc: string, mnc: string, mscBindIp: string, hlrBindIp: string, mgwBindIp?: string | null): string {
  // Note: osmo-msc v1.9.0 does not accept 'mncc-internal' under 'msc' — omit that line,
  // but 'assign-tmsi' alone under 'msc' is accepted fine (TMSI allocation for identity
  // privacy on the SGs link — was dropped along with the rejected mncc-internal line).
  //
  // Deliberately never writes an `smpp`/`esme` block to this file: osmo-msc's
  // own VTY `write` command strips the `password` line from any esme it
  // saves, and — confirmed the hard way, live, causing a real osmo-msc
  // crash-loop — re-adding a `password` line to the static config file makes
  // osmo-msc FATAL-error on startup ("Failed to parse the config file"). The
  // esme/password pair can only ever be set interactively over the VTY (see
  // upsertSmppEsme() below), never persisted to disk. This is a deliberate
  // upstream behavior (avoids a live secret sitting in a plaintext config
  // dump), not a gap to route around — any module needing SMPP (e.g. MMS)
  // must re-apply its ESME live after every osmo-msc process start, not rely
  // on it surviving in this file.
  const epcDomain = `epc.mnc${mnc.padStart(3, '0')}.mcc${mcc}.3gppnetwork.org`;
  // ports/field placement confirmed against osmo-msc 1.9.0's own
  // --vty-ref-xml output (config-msc node) and osmo-bsc's shipped default
  // config, which anchors its own mgw connection the same way — 2427 is
  // osmo-mgw's own default MGCP listen port.
  // endpoint-domain MUST be 'mgw', not this component's own name: osmo-mgw
  // itself has no explicit `domain` override in its own config, so it uses
  // its compiled-in default of 'mgw' for every endpoint it accepts. 'msc'
  // (and osmo-bsc.cfg's matching 'bsc') looked like a reasonable per-peer
  // label but was never actually valid — confirmed live 2026-09-13 via a
  // real call attempt: osmo-mgw rejected every MGCP CRCX for
  // "rtpbridge/*@msc" with "wrong domain name ... expecting mgw", so no
  // voice bearer could ever be created and every 2G call failed at the
  // MGCP layer regardless of MNCC mode. This one line is why 2G calling
  // never worked, even though attach/SMS/GPRS (which never touch MGW) were
  // fine.
  const mgwLines = mgwBindIp ? ` mgw remote-ip ${mgwBindIp}\n mgw remote-port 2427\n mgw local-port 2727\n mgw endpoint-domain mgw\n` : '';
  return `log stderr
 logging filter all 1
 logging print extended-timestamp 1
 logging print category 1
 logging print level 1
network
 network country code ${mcc}
 mobile network code ${mnc}
 mm info 1
msc
 assign-tmsi
${mgwLines}hlr
 remote-ip ${hlrBindIp}
 remote-port 4222
sgs
 local-ip ${mscBindIp}
 local-port 29118
 vlr-name vlr.${epcDomain}
line vty
 bind ${hlrBindIp}
 no login
`;
}

export interface SgsMapEntry { mcc: string; mnc: string; tac: number; }

// Build the sgsap YAML block indented under mme: (2-space indent). Open5GS
// expresses multiple TAI→LAI mappings (one per PLMN) as *repeated* `map:`
// sibling keys within the same client entry — non-standard YAML, but it's
// what Open5GS's own parser expects (see mme-context.c: it increments
// map_num on every `map:` key it encounters, building an array from
// duplicates rather than reading a `maps:` list). One block per entry here,
// matching that convention exactly.
export function sgsapYamlBlock(mscBindIp: string, mmeLocalIp: string, entries: SgsMapEntry[]): string {
  const localLine = mmeLocalIp ? `        local_address: ${mmeLocalIp}\n` : '';
  const mapBlocks = entries.map(({ mcc, mnc, tac }) => `        map:
          tai:
            plmn_id:
              mcc: ${mcc}
              mnc: ${mnc}
            tac: ${tac}
          lai:
            plmn_id:
              mcc: ${mcc}
              mnc: ${mnc}
            lac: ${tac}
`).join('');
  return `  sgsap:
    client:
      - address: ${mscBindIp}
${localLine}        port: 29118
${mapBlocks}`;
}

// Read back any existing sgsap.client[0] map entries (one per PLMN) so a
// /configure call for one PLMN doesn't silently delete another PLMN's SGs
// mapping — replaceSgsapSection() below does a full-section replace, so
// whatever we pass it here has to already include everything we want kept.
export function extractExistingMapEntries(raw: string): SgsMapEntry[] {
  const block = extractSgsapBlock(raw);
  if (!block) return [];
  // extractSgsapBlock() keeps the original 2-space indent (nested under
  // mme:) — dedent so `sgsap:` is top-level and parses standalone.
  const dedented = block.split('\n').map(l => l.startsWith('  ') ? l.slice(2) : l).join('\n');
  try {
    const converted = convertRepeatedMapKeysToArray(dedented);
    const doc = yaml.load(converted) as any;
    const maps = doc?.sgsap?.client?.[0]?.maps ?? [];

    // yaml.load() drops the leading zeros of a bare mcc/mnc (e.g. "070" ->
    // the number 70, and "01" -> 1), and the original width cannot be
    // recovered from the number — same bug class fixed in
    // yaml-config-repository.ts's saveRaw(). Regex-scan the raw text for the
    // real string values instead of trusting the parsed numbers. (Said "YAML
    // 1.1 octal" before 2026-11-26; measured false on js-yaml 4.3.1.) Each map entry has two mcc (tai + lai) and two mnc occurrences,
    // always identical by construction (see sgsapYamlBlock) — take the first
    // of each pair, indexed positionally by entry order.
    const mccMatches = [...dedented.matchAll(/^\s*mcc:\s*['"]?(\d+)['"]?/gm)].map(m => m[1]);
    const mncMatches = [...dedented.matchAll(/^\s*mnc:\s*['"]?(\d+)['"]?/gm)].map(m => m[1]);

    return maps
      .map((m: any, i: number) => ({
        mcc: mccMatches[i * 2] ?? (m?.tai?.plmn_id?.mcc != null ? String(m.tai.plmn_id.mcc) : undefined),
        mnc: mncMatches[i * 2] ?? (m?.tai?.plmn_id?.mnc != null ? String(m.tai.plmn_id.mnc) : undefined),
        tac: Number(m?.tai?.tac ?? 1),
      }))
      .filter((e: any): e is SgsMapEntry => e.mcc != null && e.mnc != null);
  } catch {
    return [];
  }
}

// Merge one PLMN's map entry into the existing set: update in place if that
// PLMN is already mapped, otherwise append — every other PLMN's entry passes
// through untouched.
export function mergeMapEntry(existing: SgsMapEntry[], next: SgsMapEntry): SgsMapEntry[] {
  const idx = existing.findIndex(e => e.mcc === next.mcc && e.mnc === next.mnc);
  if (idx === -1) return [...existing, next];
  const merged = [...existing];
  merged[idx] = next;
  return merged;
}

// Remove ALL sgsap: sections (at any indent level, handles duplicates) then append newBlock.
function replaceSgsapSection(raw: string, newBlock: string): string {
  const lines = raw.split('\n');
  const kept: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^( *)sgsap:/);
    if (m) {
      const sgsapIndent = m[1].length;
      i++;
      // Skip all children of this sgsap block (deeper indent or empty lines)
      while (i < lines.length) {
        if (lines[i].length > 0) {
          const lineIndent = (lines[i].match(/^( *)/) ?? ['', ''])[1].length;
          if (lineIndent <= sgsapIndent) break;
        }
        i++;
      }
      // i now points to the line after this sgsap block; loop continues to catch duplicates
    } else {
      kept.push(lines[i]);
      i++;
    }
  }
  return kept.join('\n').trimEnd() + '\n' + newBlock;
}

// Extract the sgsap block verbatim (used for backup before disable)
function extractSgsapBlock(raw: string): string {
  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^( *)sgsap:/);
    if (m) {
      const sgsapIndent = m[1].length;
      const block: string[] = [lines[i]];
      i++;
      while (i < lines.length) {
        if (lines[i].length > 0) {
          const lineIndent = (lines[i].match(/^( *)/) ?? ['', ''])[1].length;
          if (lineIndent <= sgsapIndent) break;
        }
        block.push(lines[i]);
        i++;
      }
      return block.join('\n') + '\n';
    }
    i++;
  }
  return '';
}

// ─── Configure (extracted for reuse by the PLMN Migration Wizard) ─────────────
// mcc/mnc/tac are deliberately NOT parameters here — this always re-reads them
// fresh from mme.yaml, same as the original route body. That's exactly why the
// PLMN migration use-case must call this AFTER mme.yaml's plmn_id has already
// been rewritten (its own Phase B), not before.
export interface SmsConfigureInput {
  mscBindIp: string;
  hlrBindIp: string;
  mmeLocalIp: string;
  // If provided and different from the newly-read mcc/mnc, that PLMN's sgsap map
  // entry is dropped rather than left stale alongside the new one — mergeMapEntry()
  // only ever adds/updates by (mcc,mnc) key, it never removes, so a primary-PLMN
  // replace would otherwise accumulate an orphaned entry for the old PLMN forever.
  previousMcc?: string;
  previousMnc?: string;
}

// Reads back the currently-configured bind IPs from the live host files, so the
// PLMN migration use-case can pass `{ ...readCurrentSmsConfig(), }` into
// configureSms() instead of an empty body — configureSms() has no internal
// defaults, so an empty/partial body would otherwise write '' for fields whose
// real value only ever lived in these on-disk configs (no .sms-config.json
// exists for this module, unlike IMS/VoWiFi).
export function readCurrentSmsConfig(): SmsConfigureInput | null {
  const mscCfgPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
  const hlrCfgPath = `${HOST_OSMOCOM_DIR}/osmo-hlr.cfg`;
  if (!fs.existsSync(mscCfgPath) || !fs.existsSync(hlrCfgPath)) return null;
  try {
    const mscRaw = fs.readFileSync(mscCfgPath, 'utf-8');
    const hlrRaw = fs.readFileSync(hlrCfgPath, 'utf-8');
    const mscBindIp = mscRaw.match(/^\s*local-ip\s+(\S+)/m)?.[1] ?? '127.0.0.2';
    const hlrBindIp = hlrRaw.match(/^\s*bind ip\s+(\S+)/m)?.[1] ?? '127.0.0.1';
    let mmeLocalIp = '';
    if (fs.existsSync(HOST_MME_YAML)) {
      const mmeRaw = fs.readFileSync(HOST_MME_YAML, 'utf-8');
      const block = extractSgsapBlock(mmeRaw);
      mmeLocalIp = block.match(/local_address:\s*(\S+)/)?.[1] ?? '';
    }
    return { mscBindIp, hlrBindIp, mmeLocalIp };
  } catch {
    return null;
  }
}

// Real, 2026-09-24 finding: like IMS's own sync-subscribers, this was only
// ever reachable via the manual button — backup-restart-usecase.ts's SMS
// reapply calls configureSms() alone, which never touches OsmoHLR's own
// sqlite at all. Every restore therefore brought back a fully-configured
// osmo-hlr/msc/stp stack with zero subscribers able to authenticate over
// 2G/3G/SGs — confirmed live the same session this was found for IMS.
// GSM (gsm-controller.ts) shares this exact same database and has no
// seeding of its own, so this one function covers both. Extracted
// unchanged from the route handler so backup-restart-usecase.ts can call
// it directly.
export async function syncHlrSubscribers(
  subscriberRepo: ISubscriberRepository,
  logger: pino.Logger,
): Promise<{ synced: number; failed: string[]; removed: number }> {
  const allSubs = await subscriberRepo.findAllFull();
  const toSync = allSubs.filter(s => (s.msisdn && s.msisdn.length > 0) || s.gsmEnabled === true);

  if (toSync.length === 0) {
    return { synced: 0, failed: [], removed: 0 };
  }

  await nsenter('systemctl', ['stop', 'osmo-hlr']).catch(() => {});

  let synced = 0;
  const failed: string[] = [];

  try {
    for (const sub of toSync) {
      const imsi   = sub.imsi;
      const msisdn = sub.msisdn?.[0];
      if (!/^\d+$/.test(imsi) || (msisdn && !/^\d+$/.test(msisdn))) {
        failed.push(imsi);
        continue;
      }
      try {
        let sql = `INSERT OR IGNORE INTO subscriber (imsi) VALUES ('${imsi}');`;
        if (msisdn) {
          sql +=
            ` UPDATE subscriber SET msisdn=NULL WHERE msisdn='${msisdn}' AND imsi!='${imsi}'; ` +
            `UPDATE subscriber SET msisdn='${msisdn}' WHERE imsi='${imsi}';`;
        }

        const k = sub.security?.k;
        const opc = sub.security?.opc;
        if (sub.gsmEnabled === true && k && opc && /^[0-9a-fA-F]{32}$/.test(k) && /^[0-9a-fA-F]{32}$/.test(opc)) {
          sql +=
            ` INSERT INTO auc_3g (subscriber_id, algo_id_3g, k, opc, sqn, ind_bitlen) ` +
            `SELECT id, 5, '${k.toLowerCase()}', '${opc.toLowerCase()}', 0, 5 FROM subscriber WHERE imsi='${imsi}' ` +
            `ON CONFLICT(subscriber_id) DO UPDATE SET algo_id_3g=excluded.algo_id_3g, k=excluded.k, opc=excluded.opc;`;
        }

        await nsenter('sqlite3', [HOST_HLR_DB, sql]);
        synced++;
      } catch (e) {
        failed.push(imsi);
        logger.warn({ imsi, err: String(e) }, 'HLR sync failed for subscriber');
      }
    }

    let removed = 0;
    try {
      const syncImsiSet = new Set(toSync.map(s => s.imsi));
      const { stdout } = await nsenter('sqlite3', [HOST_HLR_DB, 'SELECT imsi FROM subscriber;']);
      const hlrImsis = stdout.split('\n').map(l => l.trim()).filter(Boolean);
      const staleImsis = hlrImsis.filter(imsi => !syncImsiSet.has(imsi));

      for (const staleImsi of staleImsis) {
        try {
          await nsenter('sqlite3', [HOST_HLR_DB, `DELETE FROM subscriber WHERE imsi='${staleImsi}';`]);
          removed++;
        } catch (e) {
          logger.warn({ imsi: staleImsi, err: String(e) }, 'OsmoHLR stale subscriber cleanup failed');
        }
      }
    } catch (e) {
      logger.warn({ err: String(e) }, 'Could not query OsmoHLR subscriber list for cleanup — skipping');
    }

    try {
      await nsenter('sqlite3', [HOST_HLR_DB, 'DELETE FROM auc_3g WHERE subscriber_id NOT IN (SELECT id FROM subscriber);']);
    } catch (e) {
      logger.warn({ err: String(e) }, 'OsmoHLR auc_3g orphan cleanup failed');
    }

    return { synced, failed, removed };
  } finally {
    // Ensure OsmoHLR is restarted even if something above throws.
    await nsenter('systemctl', ['start', 'osmo-hlr']).catch(() => {});
  }
}

/** The Osmocom core SMS over SGs owns, in start order. */
export const SMS_SERVICES = ['osmo-stp', 'osmo-hlr', 'osmo-msc'] as const;

/**
 * Leaves SMS over SGs running after a Configure, the way the other modules'
 * Configure does: enable each unit for boot, restart it so the config just
 * written takes effect (or start it, on a fresh host where nothing had), and
 * then check it is really active. configureSms() itself does not do this
 * because the 2G module and PLMN migration call it as a step of their own
 * flows, which manage these units' restarts themselves.
 */
export async function startSmsServices(): Promise<UnitsUpResult> {
  return restartUnitsAndVerify([...SMS_SERVICES], (a) => nsenter('systemctl', a));
}

export async function configureSms(input: SmsConfigureInput): Promise<{ mcc: string; mnc: string; tac: number }> {
  const { mscBindIp, hlrBindIp, mmeLocalIp, previousMcc, previousMnc } = input;

  // Read MME config for mcc/mnc/tac
  let mcc = '001';
  let mnc = '01';
  let tac = 1;
  if (fs.existsSync(HOST_MME_YAML)) {
    const raw = fs.readFileSync(HOST_MME_YAML, 'utf-8');
    // Simple regex extraction — avoids yaml.dump round-trip issues
    const mccM = raw.match(/mcc:\s*['"]?(\d+)['"]?/);
    const mncM = raw.match(/mnc:\s*['"]?(\d+)['"]?/);
    const tacM = raw.match(/tac:\s*(\d+)/);
    if (mccM) mcc = mccM[1];
    if (mncM) mnc = mncM[1];
    if (tacM) tac = parseInt(tacM[1]);
  }

  // Write Osmocom config files.
  fs.mkdirSync(HOST_OSMOCOM_DIR, { recursive: true });

  // osmo-stp.cfg: osmostpCfg() is a fully static template (no parameters) —
  // there is never a legitimate reason to rewrite it once it exists (nothing
  // dynamic could have changed), so this only ever needs to happen once, on
  // first install. Confirmed live 2026-09-12 this template's own output is
  // already byte-identical to what's actually on disk on this host, but
  // "skip once present" removes the risk entirely rather than relying on
  // that staying true forever.
  const stpPath = `${HOST_OSMOCOM_DIR}/osmo-stp.cfg`;
  if (!fs.existsSync(stpPath)) fs.writeFileSync(stpPath, osmostpCfg(), 'utf-8');

  // osmo-msc.cfg: real incident, 2026-09-12 — this used to be a blind
  // fs.writeFileSync(path, osmomscCfg(...)) on every call, which silently
  // destroyed every bit of this host's real hand/VTY-maintained config
  // (SS7 point-code, A5/UEA ciphering, authentication policy, mncc
  // guard-timeouts + the external MNCC socket path osmo-sip-connector
  // depends on, and the entire smpp/esme block carrying live SMPP passwords
  // for the VectorCore MMSC and 2G-SMS-bridge integrations) the very first
  // time it ran for real. Now upserts only the specific directives this
  // function actually owns — everything else in the file, known or
  // unknown, passes through byte-for-byte untouched. See
  // vty-config-ownership.ts for the full incident writeup and the general
  // mechanism; see its test suite for verification against this exact
  // file's real content.
  const mscPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
  const mgwBindIp = readMscMgwPeer();
  const mscOwned: OwnedDirective[] = [
    { node: 'network', prefix: /^\s*network country code\s+/, line: ` network country code ${mcc}` },
    { node: 'network', prefix: /^\s*mobile network code\s+/, line: ` mobile network code ${mnc}` },
    { node: 'network', prefix: /^\s*mm info\s+/, line: ' mm info 1' },
    { node: 'msc', prefix: /^\s*assign-tmsi\s*$/, line: ' assign-tmsi' },
    { node: 'msc', prefix: /^\s*mgw remote-ip\s+/, line: mgwBindIp ? ` mgw remote-ip ${mgwBindIp}` : null },
    { node: 'msc', prefix: /^\s*mgw remote-port\s+/, line: mgwBindIp ? ' mgw remote-port 2427' : null },
    { node: 'msc', prefix: /^\s*mgw local-port\s+/, line: mgwBindIp ? ' mgw local-port 2727' : null },
    // Must be 'mgw' — osmo-mgw's own compiled-in default domain, not this
    // component's name. See mgwLines' comment above for the full incident.
    { node: 'msc', prefix: /^\s*mgw endpoint-domain\s+/, line: mgwBindIp ? ' mgw endpoint-domain mgw' : null },
    { node: 'hlr', prefix: /^\s*remote-ip\s+/, line: ` remote-ip ${hlrBindIp}` },
    { node: 'hlr', prefix: /^\s*remote-port\s+/, line: ' remote-port 4222' },
    { node: 'sgs', prefix: /^\s*local-ip\s+/, line: ` local-ip ${mscBindIp}` },
    { node: 'sgs', prefix: /^\s*local-port\s+/, line: ' local-port 29118' },
    { node: 'sgs', prefix: /^\s*vlr-name\s+/, line: ` vlr-name vlr.epc.mnc${mnc.padStart(3, '0')}.mcc${mcc}.3gppnetwork.org` },
    { node: 'line vty', prefix: /^\s*bind\s+/, line: ` bind ${hlrBindIp}` },
    { node: 'line vty', prefix: /^\s*no login\s*$/, line: ' no login' },
  ];
  const currentMsc = fs.existsSync(mscPath) ? fs.readFileSync(mscPath, 'utf-8') : '';
  fs.writeFileSync(mscPath, upsertVtyDirectives(currentMsc, mscOwned, osmomscCfg(mcc, mnc, mscBindIp, hlrBindIp, mgwBindIp)), 'utf-8');

  // osmo-hlr.cfg — the counterpart to the `hlr remote-ip` line just written
  // into osmo-msc.cfg. Nothing wrote this file before, so an operator changing
  // hlrBindIp moved MSC's target without moving what OsmoHLR actually binds.
  //
  // Ownership-merge, never a template overwrite: the real stock file carries
  // `ussd route` entries and a full logging block that a wholesale write would
  // destroy — the same class of incident as configureSms()'s own osmo-msc.cfg
  // wipe (see vty-config-ownership.ts's header).
  //
  // `bind ip` lives in a `gsup` sub-block nested inside `hlr`.
  // upsertVtyDirectives is deliberately one level deep, which is fine here —
  // it keeps `hlr`'s body as raw lines, so the nested `bind ip` is matched and
  // replaced in place. But that also means it would APPEND `bind ip` to the
  // end of `hlr` if no gsup block existed, landing it outside gsup where
  // osmo-hlr would reject it. So that one directive is only merged when a
  // gsup block is actually present.
  const hlrPath = `${HOST_OSMOCOM_DIR}/osmo-hlr.cfg`;
  const currentHlr = fs.existsSync(hlrPath) ? fs.readFileSync(hlrPath, 'utf-8') : '';
  const hlrHasGsup = /^\s*gsup\s*$/m.test(currentHlr);
  const hlrOwned: OwnedDirective[] = [
    ...(hlrHasGsup || !currentHlr.trim()
      ? [{ node: 'hlr', prefix: /^\s*bind ip\s+/, line: `  bind ip ${hlrBindIp}` }]
      : []),
    { node: 'ctrl', prefix: /^\s*bind\s+/, line: ` bind ${hlrBindIp}` },
    { node: 'line vty', prefix: /^\s*bind\s+/, line: ` bind ${hlrBindIp}` },
  ];
  if (currentHlr.trim() && !hlrHasGsup) {
    cfgLogger.warn({ hlrPath },
      'osmo-hlr.cfg has no gsup block — leaving its GSUP bind address alone rather than ' +
      'appending bind ip outside gsup, which osmo-hlr would reject. Set it by hand.');
  }
  fs.writeFileSync(hlrPath, upsertVtyDirectives(currentHlr, hlrOwned, osmohlrCfg(hlrBindIp)), 'utf-8');

  // Update MME sgsap section — preserve any other PLMN's existing map
  // entry (e.g. a roaming PLMN configured separately) rather than
  // wiping the whole section down to just this one PLMN. Only write +
  // restart the MME when the file content actually changes: this function
  // is also called as a side effect of the 2G GSM module's Configure
  // (shared osmo-stp/hlr/msc foundation), and an unconditional MME restart
  // there drops S1AP on every 4G eNB for ~10-30s every time — a real,
  // user-visible "my 4G radios vanished" with no actual sgsap change.
  let mmeChanged = false;
  if (fs.existsSync(HOST_MME_YAML)) {
    const raw     = fs.readFileSync(HOST_MME_YAML, 'utf-8');
    let existing = extractExistingMapEntries(raw);
    if (previousMcc && previousMnc && (previousMcc !== mcc || previousMnc !== mnc)) {
      existing = existing.filter(e => !(e.mcc === previousMcc && e.mnc === previousMnc));
    }
    const entries  = mergeMapEntry(existing, { mcc, mnc, tac });
    const block    = sgsapYamlBlock(mscBindIp, mmeLocalIp, entries);
    const newRaw   = replaceSgsapSection(raw, block);
    if (newRaw !== raw) {
      fs.writeFileSync(HOST_MME_YAML, newRaw, 'utf-8');
      mmeChanged = true;
    }
  }

  // Restart MME only if its sgsap config actually changed.
  if (mmeChanged) await nsenter('systemctl', ['restart', 'open5gs-mmed']);

  return { mcc, mnc, tac };
}

// Registers (or updates) one SMPP ESME on osmo-msc — this is the "SGs
// delivery path" primitive: any module that needs to submit MT messages
// (incl. binary/UDH WAP Push) through osmo-msc's SMSC calls this to get
// itself authenticated, rather than editing osmo-msc.cfg directly. Requires
// SMS (SGs) to already be configured (osmo-msc.cfg must exist).
function requireEsmeName(name: string): void {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
    throw new Error('esme name must be 1-32 characters, alphanumeric/underscore/hyphen only');
  }
}

// Reads the osmo-msc VTY bind address out of the live osmo-msc.cfg. Throws if
// SMS (SGs) hasn't been configured yet — every SMPP primitive in this file
// requires that to already exist.
function getMscVtyHost(): string {
  const mscCfgPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
  if (!fs.existsSync(mscCfgPath)) {
    throw new Error('osmo-msc.cfg not found — configure SMS (SGs) before enabling SMPP');
  }
  const raw = fs.readFileSync(mscCfgPath, 'utf-8');
  return raw.match(/line vty[\s\S]*?\n\s*bind\s+(\S+)/)?.[1] ?? '127.0.0.1';
}

// Flips osmo-msc's MNCC (Mobile Network Call Control) handler between
// 'internal' (osmo-msc/osmo-mgw route calls themselves — plain 2G<->2G
// calling, no external dependency) and 'external <path>' (hands EVERY call,
// including a local 2G<->2G one, to osmo-sip-connector's Unix socket — see
// gsm-controller.ts's SIP tab). Real incident, 2026-09-13: this line was
// found stuck at `mncc external ...` on this host as a leftover from an
// earlier, since-rolled-back 2G<->IMS voice-interop pass. configureSms()'s
// ownership-merge correctly treats `mncc` as unmanaged/opaque and preserves
// whatever's already there (right call — this is the SIP tab's directive,
// not the SMS/2G core's), so nothing ever reset it back to internal, and
// EVERY 2G call — including two local subscribers calling each other, with
// no 4G/IMS involved at all — was being handed to a socket with no working
// route out. Per the official VTY reference, this needs an actual osmo-msc
// restart to take effect (no live-VTY-only path like upsertSmppEsme's).
export async function setMscMnccMode(mode: 'internal' | 'external', mnccSocketPath: string): Promise<void> {
  const mscCfgPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
  if (!fs.existsSync(mscCfgPath)) return; // SMS/2G core not configured yet — nothing to flip
  const raw = fs.readFileSync(mscCfgPath, 'utf-8');
  const desired = mode === 'external' ? ` mncc external ${mnccSocketPath}` : ' mncc internal';
  const mnccLine = /^ mncc (internal|external\b.*)$/m;
  // If the line is genuinely absent, osmo-msc's own compiled-in default
  // (internal) already applies — only ever insert when we're forcing
  // external, right after the node's `mncc guard-timeout` line stays put.
  const next = mnccLine.test(raw)
    ? raw.replace(mnccLine, desired)
    : (mode === 'external' ? raw.replace(/^(msc\n)/m, `$1${desired}\n`) : raw);
  if (next === raw) return;
  fs.writeFileSync(mscCfgPath, next, 'utf-8');
  await nsenter('systemctl', ['restart', 'osmo-msc']);
}

// Live read counterpart to setMscMnccMode() — reads the actual file rather
// than any cached state, so the UI can never drift from what osmo-msc is
// really doing. Absent line -> osmo-msc's own compiled-in default (internal).
export function getMscMnccMode(): 'internal' | 'external' {
  const mscCfgPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
  if (!fs.existsSync(mscCfgPath)) return 'internal';
  const raw = fs.readFileSync(mscCfgPath, 'utf-8');
  return /^ mncc external\b/m.test(raw) ? 'external' : 'internal';
}

export async function upsertSmppEsme(
  name: string,
  password: string,
  opts: { defaultRoute?: boolean } = {},
): Promise<{ success: boolean; output: string }> {
  requireEsmeName(name);
  // Max 8: SMPP 3.4's bind PDU password field is capped at 8 characters by
  // the protocol spec itself — osmo-msc's VTY will accept a longer string
  // with no complaint (it isn't SMPP-PDU-encoded at that point), but any real
  // SMPP client's bind attempt then fails at the wire level ("Data length is
  // invalid"), confirmed live. Enforce the real limit here instead of only
  // discovering it later via a mysteriously-never-connecting ESME.
  if (!/^[A-Za-z0-9_-]{4,8}$/.test(password)) {
    throw new Error('esme password must be 4-8 characters (SMPP 3.4 bind PDU limit), alphanumeric/underscore/hyphen only');
  }
  const vtyHost = getMscVtyHost();

  // Real, 2026-09-22 fresh-host finding: a caller re-configuring right after
  // osmo-msc itself was just restarted (e.g. MMS's own Configure, which
  // runs immediately after SMS-over-SGs's own reapply in the restore-
  // restart sequence) can hit this before osmo-msc's VTY listener has
  // finished binding — a real, reproduced `ConnectionRefusedError`, not a
  // config problem. Retry only that specific case (a genuine config error
  // like "Unknown command" retrying wouldn't fix, and shouldn't be masked
  // by one) — a few seconds of grace covers a normal VTY startup delay
  // without meaningfully slowing down the common case where it's already up.
  let stdout = '', stderr = '', output = '', success = false;
  for (let attempt = 1; attempt <= 5; attempt++) {
    ({ stdout, stderr } = await nsenter(
      'python3',
      ['-c', VTY_UPSERT_ESME_SCRIPT, vtyHost, String(MSC_VTY_PORT), name, password, opts.defaultRoute ? '1' : '0'],
      10000,
    ));
    output = (stdout + stderr).trim();
    success = !/% ?Unknown command|%Command incomplete|Connection refused|Traceback/i.test(output);
    if (success || !/Connection refused/i.test(output) || attempt === 5) break;
    await new Promise(r => setTimeout(r, 2000));
  }

  // Stale-comment correction (2026-09-13): this WAS believed to be live-VTY-
  // only and lost on restart, but VTY_UPSERT_ESME_SCRIPT's own last command is
  // 'write' (see its comment above) — confirmed live against the real
  // osmo-msc.cfg on this host, which has both esme blocks including their
  // passwords in cleartext. It persists to disk and survives a normal
  // osmo-msc restart AND configureSms()'s ownership-merge rewrite (smpp is an
  // unmanaged/opaque node to that merge — see vty-config-ownership.ts). The
  // one case this does NOT survive: osmo-msc.cfg being (re)created from
  // scratch with no prior file to merge against (e.g. a genuinely first-ever
  // install) — that's why callers still re-apply this defensively (see
  // isSmppEsmeActive()'s self-heal usage) rather than treating one Configure-
  // time apply as permanent.
  return { success, output };
}

const VTY_CHECK_ESME_SCRIPT = `
import socket, sys, time
host, port, name = sys.argv[1], int(sys.argv[2]), sys.argv[3]
s = socket.create_connection((host, port), timeout=5)
s.settimeout(2)
def drain():
    out = b''
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk: break
            out += chunk
    except socket.timeout:
        pass
    return out
drain()
s.sendall(b'enable\\r\\n')
time.sleep(0.3)
drain()
s.sendall(b'show running-config\\r\\n')
time.sleep(0.3)
out = drain().decode(errors='replace')
lines = [l.strip() for l in out.splitlines()]
print('ESME_FOUND' if ('esme ' + name) in lines else 'ESME_MISSING')
s.close()
`;

// Checks whether an ESME is CURRENTLY bound-capable on the live osmo-msc VTY.
// upsertSmppEsme() does persist across ordinary restarts/reconfigures (see its
// updated comment) — this exists to guard the one case that doesn't: osmo-
// msc.cfg being (re)created from scratch with no prior smpp/esme block to
// carry forward (e.g. a first-ever install, or a hand-deleted config). Any
// module relying on SMPP should poll this and re-call upsertSmppEsme() if it
// comes back false, rather than assuming a one-time Configure-time apply
// covers every possible state osmo-msc.cfg could be in.
export async function isSmppEsmeActive(name: string): Promise<boolean> {
  requireEsmeName(name);
  let vtyHost: string;
  try {
    vtyHost = getMscVtyHost();
  } catch {
    return false;
  }
  try {
    const { stdout } = await nsenter(
      'python3',
      ['-c', VTY_CHECK_ESME_SCRIPT, vtyHost, String(MSC_VTY_PORT), name],
      10000,
    );
    return stdout.includes('ESME_FOUND');
  } catch {
    return false;
  }
}

const VTY_REMOVE_ESME_SCRIPT = `
import socket, sys, time
host, port, name = sys.argv[1], int(sys.argv[2]), sys.argv[3]
s = socket.create_connection((host, port), timeout=5)
s.settimeout(2)
def drain():
    out = b''
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk: break
            out += chunk
    except socket.timeout:
        pass
    return out
drain()
for cmd in ['enable', 'configure terminal', 'smpp', 'no esme ' + name, 'end', 'write']:
    s.sendall((cmd + '\\r\\n').encode())
    time.sleep(0.3)
print(drain().decode(errors='replace'))
s.close()
`;

// Removes an ESME from osmo-msc, live, no restart — the uninstall-time
// counterpart to upsertSmppEsme().
export async function removeSmppEsme(name: string): Promise<{ success: boolean; output: string }> {
  requireEsmeName(name);
  const vtyHost = getMscVtyHost();
  const { stdout, stderr } = await nsenter(
    'python3',
    ['-c', VTY_REMOVE_ESME_SCRIPT, vtyHost, String(MSC_VTY_PORT), name],
    10000,
  );
  const output = (stdout + stderr).trim();
  const success = !/% ?Unknown command|%Command incomplete|Connection refused|Traceback/i.test(output);
  return { success, output };
}

// ─── Router ───────────────────────────────────────────────────────────────────

export function createSmsRouter(
  subscriberRepo: ISubscriberRepository,
  logger: pino.Logger,
  auditLogger: IAuditLogger,
): Router {
  const router = Router();

  // GET /api/sms/status
  router.get('/status', asyncRoute(async (_req: Request, res: Response) => {
    try {
      const { stdout: whichOut } = await nsenter('which', ['osmo-msc']).catch(() => ({ stdout: '', stderr: '' }));
      const installed = whichOut.trim().length > 0;

      const [stpRes, hlrRes, mscRes] = await Promise.allSettled([
        nsenter('systemctl', ['is-active', 'osmo-stp']),
        nsenter('systemctl', ['is-active', 'osmo-hlr']),
        nsenter('systemctl', ['is-active', 'osmo-msc']),
      ]);
      const svcActive = (r: PromiseSettledResult<{ stdout: string; stderr: string }>) =>
        r.status === 'fulfilled' && r.value.stdout.trim() === 'active';

      let hlrSubscribers = 0;
      try {
        const { stdout } = await nsenter('sqlite3', [HOST_HLR_DB, 'SELECT COUNT(*) FROM subscriber;']);
        hlrSubscribers = parseInt(stdout.trim()) || 0;
      } catch { /* DB doesn't exist yet */ }

      const allSubs = await subscriberRepo.findAll();
      const open5gsSubscribers = allSubs.filter(s => s.msisdn && s.msisdn.length > 0).length;

      let mmeSgsConfigured = false;
      let currentConfig = { mscBindIp: '127.0.0.2', hlrBindIp: '127.0.0.1', mmeLocalIp: '' };
      try {
        if (fs.existsSync(HOST_MME_YAML)) {
          const raw = fs.readFileSync(HOST_MME_YAML, 'utf-8');
          mmeSgsConfigured = /sgsap:/m.test(raw);
          // Read back mme local SGs IP if configured
          const localAddrM = raw.match(/local_address:\s*(\S+)/);
          if (localAddrM) currentConfig.mmeLocalIp = localAddrM[1];
          // Read back MSC bind IP from sgsap.client.address
          const sgsapAddrM = raw.match(/sgsap:[\s\S]*?address:\s*(\S+)/);
          if (sgsapAddrM) currentConfig.mscBindIp = sgsapAddrM[1];
        }
        const mscCfgPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
        if (fs.existsSync(mscCfgPath)) {
          const raw = fs.readFileSync(mscCfgPath, 'utf-8');
          const m = raw.match(/local-ip\s+(\S+)/);
          if (m) currentConfig.mscBindIp = m[1];
        }
        const hlrCfgPath = `${HOST_OSMOCOM_DIR}/osmo-hlr.cfg`;
        if (fs.existsSync(hlrCfgPath)) {
          const raw = fs.readFileSync(hlrCfgPath, 'utf-8');
          const m = raw.match(/bind ip\s+(\S+)/);
          if (m) currentConfig.hlrBindIp = m[1];
        }
      } catch { /* ignore */ }

      const hasSavedConfig = fs.existsSync(HOST_SGSAP_BAK);
      res.json({
        success: true,
        installed,
        services: {
          stp: svcActive(stpRes),
          hlr: svcActive(hlrRes),
          msc: svcActive(mscRes),
        },
        hlrSubscribers,
        open5gsSubscribers,
        mmeSgsConfigured,
        smsEnabled: mmeSgsConfigured,
        hasSavedConfig,
        currentConfig,
      });
    } catch (err) {
      logger.error({ err: String(err) }, 'sms status error');
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/install — streaming apt install
  router.post('/install', requireAdmin, (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.flushHeaders();
    const child = exec(
      `nsenter -t 1 -m -u -i -p -- bash -c 'DEBIAN_FRONTEND=noninteractive apt-get install -y osmo-stp osmo-hlr osmo-msc sqlite3'`
    );
    child.stdout?.on('data', (d: Buffer) => res.write(d.toString()));
    child.stderr?.on('data', (d: Buffer) => res.write(d.toString()));
    child.on('close', async (code) => {
      const ok = code === 0;
      await auditLogger.log({ action: 'sms_install', user, details: `exit code ${code}`, success: ok });
      res.write(ok ? '\n✅ Osmocom packages installed.\n' : `\n❌ Install failed (exit ${code}).\n`);
      res.end();
    });
  });

  // POST /api/sms/configure
  // Body: { mscBindIp?, hlrBindIp?, mmeLocalIp? }
  //   mscBindIp  — IP OsmoMSC binds SGs on; MME connects here     (default: 127.0.0.2)
  //   hlrBindIp  — IP OsmoHLR binds GSUP on; OsmoMSC connects here (default: 127.0.0.1)
  //   mmeLocalIp — MME's local SCTP bind for the SGs link           (default: '' = OS picks)
  router.post('/configure', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const mscBindIp  = (req.body.mscBindIp  as string) || '127.0.0.2';
      const hlrBindIp  = (req.body.hlrBindIp  as string) || '127.0.0.1';
      const mmeLocalIp = (req.body.mmeLocalIp as string) || '';

      const { mcc, mnc, tac } = await configureSms({ mscBindIp, hlrBindIp, mmeLocalIp });
      const { failed, dependentsStarted } = await startSmsServices();
      if (failed.length > 0) {
        const error = `Osmocom configs written, but not every service is running: ${describeFailedUnits(failed)}`;
        await auditLogger.log({ action: 'sms_configure', user, details: error, success: false });
        return res.status(500).json({ success: false, error, mcc, mnc, tac });
      }

      await auditLogger.log({
        action: 'sms_configure', user,
        details: `mcc=${mcc} mnc=${mnc} tac=${tac} mscBindIp=${mscBindIp} hlrBindIp=${hlrBindIp}; ${SMS_SERVICES.join('/')} running`,
        success: true,
      });
      res.json({ success: true, message: 'Osmocom configs written and services running.', mcc, mnc, tac, dependentsStarted });
    } catch (err) {
      await auditLogger.log({ action: 'sms_configure', user, details: String(err), success: false });
      logger.error({ err: String(err) }, 'sms configure error');
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/sync-subscribers
  router.post('/sync-subscribers', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const result = await syncHlrSubscribers(subscriberRepo, logger);
      await auditLogger.log({ action: 'sms_sync_subscribers', user, details: `synced=${result.synced} failed=${result.failed.length} removed=${result.removed}`, success: true });
      res.json({ success: true, ...result });
    } catch (err) {
      logger.error({ err: String(err) }, 'sms sync-subscribers error');
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/send-test — sends a CLI-originated SMS via the osmo-msc VTY,
  // per the osmo-msc reference manual: `subscriber msisdn <to> sms sender msisdn
  // <from> send <text>`. Useful for testing the SMS-over-SGs path without a real
  // handset — the message is injected directly at the MSC, not sent from a UE.
  router.post('/send-test', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    const { to, from, text } = req.body as { to?: string; from?: string; text?: string };

    if (!to || !/^\d{5,16}$/.test(to)) {
      return res.status(400).json({ success: false, error: 'to (recipient MSISDN) must be 5-16 digits' });
    }
    if (!from || !/^\d{5,16}$/.test(from)) {
      return res.status(400).json({ success: false, error: 'from (sender MSISDN) must be 5-16 digits' });
    }
    if (!text || text.length === 0 || text.length > 160) {
      return res.status(400).json({ success: false, error: 'text is required and must be 1-160 characters' });
    }
    if (/[\r\n]/.test(text)) {
      return res.status(400).json({ success: false, error: 'text must not contain newlines' });
    }

    try {
      const mscCfgPath = `${HOST_OSMOCOM_DIR}/osmo-msc.cfg`;
      let vtyHost = '127.0.0.1';
      if (fs.existsSync(mscCfgPath)) {
        const raw = fs.readFileSync(mscCfgPath, 'utf-8');
        const m = raw.match(/line vty[\s\S]*?\n\s*bind\s+(\S+)/);
        if (m) vtyHost = m[1];
      }

      const { stdout, stderr } = await nsenter(
        'python3',
        ['-c', VTY_SEND_SMS_SCRIPT, vtyHost, String(MSC_VTY_PORT), to, from, text],
        10000,
      );
      const output = (stdout + stderr).trim();
      const { ok, error } = vtySendSmsResult(output);

      await auditLogger.log({
        action:  'sms_send_test',
        user,
        details: `to=${to} from=${from} len=${text.length} ok=${ok}`,
        success: ok,
      });
      res.json(ok ? { success: true, output } : { success: false, error, output });
    } catch (err) {
      await auditLogger.log({ action: 'sms_send_test', user, details: String(err), success: false });
      logger.error({ err: String(err) }, 'sms send-test error');
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/start
  router.post('/start', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      // `enable --now`, not plain `start` — same boot-persistence gap found in
      // the 2G module (see gsm-controller.ts's /start comment). These three
      // currently survive a reboot only by accident, pulled in as dependencies
      // of osmo-hnbgw and osmo-sip-connector, both of which belong to other
      // optional modules. Uninstall either one and SGs SMS would silently stop
      // coming back after a reboot.
      for (const svc of ['osmo-stp', 'osmo-hlr', 'osmo-msc']) {
        await nsenter('systemctl', ['enable', '--now', svc]);
      }
      // Stop took osmo-hnbgw / osmo-sip-connector down with them (Requires=).
      const dependents = await startStoppedDependents(['osmo-stp', 'osmo-hlr', 'osmo-msc'], (a) => nsenter('systemctl', a));
      await auditLogger.log({ action: 'sms_start', user, details: `osmocom services started + enabled at boot${dependents.length ? `; restarted ${dependents.join(', ')}` : ''}`, success: true });
      res.json({ success: true, message: 'Osmocom services started.', dependentsStarted: dependents });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/stop
  router.post('/stop', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      // Counterpart to /start's `enable --now`: a plain stop on an enabled unit
      // would silently come back at the next reboot.
      for (const svc of ['osmo-msc', 'osmo-hlr', 'osmo-stp']) {
        await nsenter('systemctl', ['disable', '--now', svc]);
      }
      await auditLogger.log({ action: 'sms_stop', user, details: 'osmocom services stopped + disabled at boot', success: true });
      res.json({ success: true, message: 'Osmocom services stopped.' });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/disable — save sgsap block, remove from MME, stop Osmocom services
  router.post('/disable', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      if (fs.existsSync(HOST_MME_YAML)) {
        const raw = fs.readFileSync(HOST_MME_YAML, 'utf-8');
        const block = extractSgsapBlock(raw);
        if (block) fs.writeFileSync(HOST_SGSAP_BAK, block, 'utf-8');
        const newRaw = replaceSgsapSection(raw, '');
        fs.writeFileSync(HOST_MME_YAML, newRaw, 'utf-8');
      }
      await nsenter('systemctl', ['restart', 'open5gs-mmed']);
      for (const svc of ['osmo-msc', 'osmo-hlr', 'osmo-stp']) {
        await nsenter('systemctl', ['disable', '--now', svc]).catch(() => {});
      }
      await auditLogger.log({ action: 'sms_disable', user, details: 'sgsap removed, osmocom stopped + disabled at boot', success: true });
      res.json({ success: true });
    } catch (err) {
      await auditLogger.log({ action: 'sms_disable', user, details: String(err), success: false });
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/enable — restore saved sgsap block, start Osmocom services
  router.post('/enable', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      if (!fs.existsSync(HOST_SGSAP_BAK)) {
        return res.status(400).json({ success: false, error: 'No saved config — use Configure first.' });
      }
      const block = fs.readFileSync(HOST_SGSAP_BAK, 'utf-8');
      if (fs.existsSync(HOST_MME_YAML)) {
        const raw = fs.readFileSync(HOST_MME_YAML, 'utf-8');
        fs.writeFileSync(HOST_MME_YAML, replaceSgsapSection(raw, block), 'utf-8');
      }
      fs.unlinkSync(HOST_SGSAP_BAK);
      await nsenter('systemctl', ['restart', 'open5gs-mmed']);
      for (const svc of ['osmo-stp', 'osmo-hlr', 'osmo-msc']) {
        await nsenter('systemctl', ['enable', '--now', svc]).catch(() => {});
      }
      await auditLogger.log({ action: 'sms_enable', user, details: 'sgsap restored, osmocom started', success: true });
      res.json({ success: true });
    } catch (err) {
      await auditLogger.log({ action: 'sms_enable', user, details: String(err), success: false });
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // POST /api/sms/uninstall — completely removes SMS-over-SGs: stops+disables osmo-stp/
  // osmo-hlr/osmo-msc, removes the sgsap block from mme.yaml (restarting MME), deletes
  // Osmocom config files and the HLR database, and purges the osmo-* packages (not
  // sqlite3 — a generic system utility, not SMS-specific, left alone on purpose).
  router.post('/uninstall', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    const write = (s: string) => { res.write(s.endsWith('\n') ? s : s + '\n'); };

    try {
      write('=== Stopping and disabling Osmocom services ===');
      for (const svc of ['osmo-msc', 'osmo-hlr', 'osmo-stp']) {
        await nsenter('systemctl', ['disable', '--now', svc]).catch(() => {});
      }
      write('osmo-msc, osmo-hlr, osmo-stp stopped and disabled.');

      write('\n=== Removing sgsap block from mme.yaml ===');
      if (fs.existsSync(HOST_MME_YAML)) {
        const raw = fs.readFileSync(HOST_MME_YAML, 'utf-8');
        fs.writeFileSync(HOST_MME_YAML, replaceSgsapSection(raw, ''), 'utf-8');
        await nsenter('systemctl', ['restart', 'open5gs-mmed']).catch(() => {});
        write('sgsap block removed, open5gs-mmed restarted.');
      } else {
        write('mme.yaml not found — skipping.');
      }
      if (fs.existsSync(HOST_SGSAP_BAK)) {
        fs.unlinkSync(HOST_SGSAP_BAK);
        write('Removed saved sgsap backup (.sgsap.bak).');
      }

      // Everything below this point is SHARED with the 2G GSM and 3G UMTS
      // modules -- osmo-stp, osmo-hlr and osmo-msc are the same three daemons
      // for all three, and hlr.db holds the auc_3g MILENAGE rows UMTS AKA
      // depends on. Real defect found in the 2026-10-10 readiness audit: this
      // handler had no sibling check at all, so uninstalling SMS-over-SGs
      // deleted all three configs, removed hlr.db, and apt-purged the packages
      // out from under a live 2G and/or 3G deployment. This file's own comment
      // further up already noted "GSM shares this exact same database".
      //
      // Lazy `await import()` rather than a static one: gsm-controller.ts
      // statically imports THIS file, so importing it back statically would be
      // a real load-time circular dependency (CLAUDE.md pattern #16).
      const { isGsmInstalled } = await import('./gsm-controller');
      const { isHnbgwInstalled } = await import('./hnbgw-controller');
      const gsmPresent = isGsmInstalled();
      const hnbgwPresent = isHnbgwInstalled();
      const sharedOwners = [gsmPresent ? '2G GSM' : null, hnbgwPresent ? '3G UMTS' : null]
        .filter(Boolean).join(' and ');

      if (sharedOwners) {
        write(`\n=== Keeping shared Osmocom stack — ${sharedOwners} still installed ===`);
        write('osmo-stp.cfg / osmo-hlr.cfg / osmo-msc.cfg, hlr.db and the');
        write('osmo-stp/osmo-hlr/osmo-msc packages are shared with that module,');
        write('so they are deliberately left in place. The SGs-specific parts');
        write('(mme.yaml sgsap block, SGs config state) have been removed above,');
        write('which is all that is actually SMS-over-SGs-owned.');
        await auditLogger.log({
          action: 'sms_uninstall', user,
          details: `sgsap unconfigured; shared Osmocom stack retained (${sharedOwners} still installed)`,
          success: true,
        });
        write('\n✅ SMS-over-SGs removed (shared Osmocom stack retained).');
      } else {
        write('\n=== Removing Osmocom config files ===');
        for (const f of SMS_CONFIG_MANIFEST) {
          if (fs.existsSync(f.path)) {
            fs.unlinkSync(f.path);
            write(`Removed: ${f.label}`);
          }
        }

        write('\n=== Removing OsmoHLR database ===');
        await nsenter('bash', ['-c', `rm -f ${HOST_HLR_DB} ${HOST_HLR_DB}-shm ${HOST_HLR_DB}-wal`]).catch(() => {});
        write('Removed hlr.db (and -shm/-wal if present).');

        write('\n=== Purging osmo-stp, osmo-hlr, osmo-msc ===');
        const purge = spawn('nsenter', ['-t', '1', '-m', '-u', '-i', '-p', '--',
          'bash', '-c', 'DEBIAN_FRONTEND=noninteractive apt-get purge -y osmo-stp osmo-hlr osmo-msc 2>&1 && apt-get autoremove -y 2>&1'],
          { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise<void>(resolve => {
          purge.stdout.on('data', (d: Buffer) => write(d.toString()));
          purge.stderr.on('data', (d: Buffer) => write(d.toString()));
          purge.on('close', () => resolve());
        });

        await auditLogger.log({ action: 'sms_uninstall', user, details: 'osmo-stp/hlr/msc removed, sgsap unconfigured', success: true });
        write('\n✅ SMS-over-SGs fully removed.');
      }
      res.end();
    } catch (err) {
      await auditLogger.log({ action: 'sms_uninstall', user, details: String(err), success: false });
      write(`\n❌ Uninstall error: ${String(err)}`);
      res.end();
    }
  }));

  // POST /api/sms/restart
  router.post('/restart', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      for (const svc of ['osmo-stp', 'osmo-hlr', 'osmo-msc']) {
        await nsenter('systemctl', ['restart', svc]);
      }
      await auditLogger.log({ action: 'sms_restart', user, details: 'osmocom services restarted', success: true });
      res.json({ success: true, message: 'Osmocom services restarted.' });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  }));

  // GET /api/sms/configs — list of editable config files
  router.get('/configs', requireAdmin, (_req: Request, res: Response) => {
    const files: SmsConfigFile[] = SMS_CONFIG_MANIFEST.map(f => ({ ...f, exists: fs.existsSync(f.path) }));
    res.json({ success: true, files });
  });

  // GET /api/sms/configs/content?path=...
  router.get('/configs/content', requireAdmin, (req: Request, res: Response) => {
    const filePath = req.query.path as string;
    if (!SMS_ALLOWED_PATHS.has(filePath)) return res.status(403).json({ success: false, error: 'Path not allowed' });
    const exists = fs.existsSync(filePath);
    const content = exists ? fs.readFileSync(filePath, 'utf-8') : '';
    res.json({ success: true, content, exists });
  });

  // PUT /api/sms/configs/content
  router.put('/configs/content', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    const { path: filePath, content } = req.body as { path: string; content: string };
    if (!SMS_ALLOWED_PATHS.has(filePath)) return res.status(403).json({ success: false, error: 'Path not allowed' });
    fs.mkdirSync(filePath.substring(0, filePath.lastIndexOf('/')), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
    await auditLogger.log({ action: 'sms_config_save', user, details: filePath, success: true });
    res.json({ success: true });
  }));

  // POST /api/sms/configs/restart
  router.post('/configs/restart', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    const { services } = req.body as { services: string[] };
    const results: string[] = [];
    for (const svc of services) {
      try {
        await nsenter('systemctl', ['restart', svc]);
        results.push(`✓ ${svc} restarted`);
      } catch (err) {
        results.push(`✗ ${svc} failed — ${String(err).split('\n')[0]}`);
      }
    }
    await auditLogger.log({ action: 'sms_config_restart', user, details: services.join(', '), success: true });
    res.json({ success: true, results });
  }));

  return router;
}
