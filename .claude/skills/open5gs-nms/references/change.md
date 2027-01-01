# Change a running deployment

Every change below rewrites live config and restarts NFs. Confirm the change
window with the operator, take the tool's own backup first, and verify after.

## PLMN (MCC/MNC)

PLMN Migration wizard (UI: PLMN Migration; API `/api/plmn-migration`):

```bash
scripts/nms-api.py GET  "/api/plmn-migration/plan?mcc=001&mnc=01"   # dry run, read the warnings
scripts/nms-api.py POST /api/plmn-migration/backup '{"mcc":"001","mnc":"01"}'
for p in a b c d e; do scripts/nms-api.py POST /api/plmn-migration/apply/$p '{"mcc":"001","mnc":"01"}'; done
```

- a: PLMN IDs in mme/amf/nrf(/smf), SEPP serving, new BIND zones (the old
  zones keep serving until nothing uses them); b: Diameter identities
  and realms (mme/hss/pcrf/smf.conf) + OCS realign; c: SBI FQDNs;
  d: modules (IMS, SMS, VoWiFi, VectorCore SMSC, 2G, SecGW, OCS — each skipped
  with a note if absent); e: verify only.
- Read every phase's `details`; a phase that did not fully apply must say so.
- Rollback: `POST /api/plmn-migration/rollback/<backupId>`.
- Out of scope, do by hand: radios' broadcast PLMN (GenieACS), SAS, and the
  subscribers themselves (IMSIs carry their PLMN — the SIMs decide).
- Afterwards sweep: `grep -rlE "mnc0?<oldmnc>\.mcc<oldmcc>" /etc /opt/vectorcore /home/otp/releases`
  (ignore backups and source trees) and `grep "country code\|network code" /etc/osmocom/*.cfg`.
- A fresh install can do this itself: `AUTOCONFIG_MCC`/`AUTOCONFIG_MNC`.

## Addresses

- **IP Plan** (Auto-Configuration page, IP Plan tab; `/api/ip-plan`):
  `POST /api/ip-plan/propose {"subnet":...}` (pure preview) → review →
  `POST /api/ip-plan/apply` (async, `GET /api/ip-plan/apply/status`).
  Opt-in per row. SEPP and BIND rows are registry-only.
- Radios follow the S1/N2/SecGW addresses — re-addressing those is a RAN outage
  until radios are reprovisioned.

## L2 → L3 (OSPF)

- New host: `AUTOCONFIG_MODE=l3` (see deploy.md) — no L2 stage.
- Existing flat deployment: L3 Routing page → migration wizard (moves each
  service address from the L2 NIC onto a /32 dummy, brings up FRR/OSPF,
  advertises). Has rollback.
- FRR rules: apply `network`/area changes incrementally with
  `vtysh -c "configure terminal" ... -c end` + `write memory`; do not restart
  `frr` to apply a change. Add the new statement before removing the old one
  on the interface that carries the adjacency. OSPF: priority 0 (never DR)
  on the core; the peer's mask must match or OSPF refuses the adjacency.

## DNS / FQDN migration

`/api/dns-migration` (plan → backup → apply/a|b|c → rollback). Every 5GC NF
resolves its own advertise FQDN at startup and exits if it cannot — never run
phase C unless the zones answer: `dig @127.0.0.1 nrf.5gc.mnc<mnc3>.mcc<mcc>.3gppnetwork.org`.

## Core stack (legacy → EasyCore)

An NMS update migrates a legacy host automatically (staged build, short
cutover, automatic rollback), driven by the host unit
`open5gs-nms-easycore-migrate`; state in
`/var/lib/open5gs-nms/easycore-migrate/job.json`. `CORE_STACK=legacy` opts out.
Manual: `POST /api/easycore/migration/start`; status `GET /api/easycore/status`.
Details: `docs/easycore.md`. Never run the Easy* appliance installers.

## Update the NMS

```bash
cd <checkout> && git pull && docker compose build && docker compose up -d
```

Then watch `docker compose logs -f backend` for boot-time installers (Mongo
boot gate, DNS boot gate, EasyCore auto-migration) and run `health-check.sh`.
A module whose generated config is stale shows a "needs reconfiguration" prompt;
Configure it deliberately (IMS → P-CSCF restart cost).
