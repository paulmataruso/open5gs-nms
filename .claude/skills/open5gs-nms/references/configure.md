# Configure the core and modules

**Go through the NMS, not the files.** Every change the UI can make has an API
route that writes the config, restarts only what it must, and keeps module
state JSON in step. Editing `/etc/open5gs/*.yaml` or a module's generated file
by hand is overwritten by the next Configure, and skips the validators.

API mounts worth knowing (all under `/api`): `config` (core 17), `subscribers`,
`subscriber-groups`, `apn-profiles`, `suci`, `services` (systemd control),
`ims`, `sms`, `vectorcore-smsc`, `mms`, `vowifi`, `pstn`, `asterisk-2g`, `gsm`,
`hnbgw`, `secgw`, `ocs`, `charging-plans`, `cdr`, `sip-trace`, `bind`, `chrony`,
`syslog`, `dhcp`, `frr`, `twamp`, `ip-plan`, `autoconfig`, `plmn-migration`,
`dns-migration`, `easycore`, `backup`, `genieacs`, `sas`, `modules`.
Route handlers live in `backend/src/interfaces/rest/<name>-controller.ts` — read
the handler for the exact body before calling it.

## Core 17 (nrf scp amf smf upf ausf udm udr pcf nssf bsf mme hss pcrf sgwc sgwu sepp1)

- Read: `GET /api/config` (all) or `GET /api/config/<service>`.
- Change: `POST /api/config/validate` then `POST /api/config/apply` with the
  edited documents. Apply refuses an edit that ADDS a validation error.
- Clone and mutate what you read; never build a document from scratch —
  `saveRaw()` deep-merges onto the file so unknown hand-added keys survive, but
  a rebuilt document still loses what you did not copy. Object keys cannot be
  deleted through a save (deep merge); arrays and scalars are replaced.
- Comments in the YAML do not survive a save (it re-serialises).
- EasyCore is strict: unknown keys / empty blocks / out-of-range values in
  `upf`/`sgwu.performance`, non-integer NAS timers and AMF T35xx=0 are fatal.
- After apply: confirm every restarted NF is `active` and its log is clean.

## Subscribers

- `GET/POST/PUT/DELETE /api/subscribers[/<imsi>]`, bulk `POST /api/subscribers/import`.
- Pipe keys (K/OPc) from a file into the request; never echo them.
- After adding subscribers, sync the modules that keep their own copy:
  `POST /api/ims/sync-subscribers`, `/api/sms/sync-subscribers`,
  `/api/mms/...`, and assign a charging plan
  (`POST /api/charging-plans/<id>/assign {"imsis":[...]}`) or set an OCS default
  offer — without an OCS product every 4G PDN fails Gy (5030/USER_UNKNOWN).

## Optional modules

Each module has the same lifecycle on its page and API:
`POST /api/<m>/install` (streamed apt/build output; slow) → `POST /api/<m>/configure`
→ `start|stop|restart` → `GET /api/<m>/status`. Install order matters where a
module depends on another (IMS before MMS/PSTN/VectorCore SMSC; GSM before
Asterisk-2G). Modules derive PLMN and domains from the live `mme.yaml`, so
Configure after a PLMN change re-derives them.

Cautions:
- IMS Configure restarts the CSCFs → a P-CSCF restart drops every UE's IPsec SA.
- NATPING interval change restarts P-CSCF (same cost).
- SIP tracing on/off needs no restart (`siptrace.status` over kamcmd).
- A static IMS template edit only reaches the host through a full IMS Configure.
- SecGW: every radio gets its own single-address pool entry; Baicells uses IKEv2
  CP, Nokia uses static endpoints — never apply one vendor's model to the other.
- 2G: a real BTS transmits on real spectrum; never enable one unattended.
- OCS: `smf.conf` has three independently owned `ConnectPeer` lines (Gx, S6b
  `aaa.*`, Gy `ocs.*`); each module rewrites only its own.

## Services

`POST /api/services/<nf>/<start|stop|restart|enable|disable>` for the core NFs
(`amf`, `smf`, ...; `POST /api/services/all/<action>` for all 17); module
daemons through their own `/api/<module>/<action>`.
Core restart order matters (NRF, SCP first); `backup-restore/service_control.sh`
encodes it.
