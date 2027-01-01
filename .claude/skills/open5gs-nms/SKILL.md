---
name: open5gs-nms
description: Operate an open5gs-nms deployment end to end — deploy a fresh host, configure the core and optional modules, move a deployment (or just its subscribers) to a new host, change PLMN / addressing / L2→L3 routing / core stack, update the NMS, check health and troubleshoot. Use for any task that touches a running open5gs-nms host or its Open5GS core, not only code changes in this repo.
---

# open5gs-nms operations

open5gs-nms manages a **real, running** Open5GS LTE/5G core. The NMS itself runs
in Docker (backend :3001, nginx :80/:8888), but the 17 core network functions and
most module daemons are **host systemd units**, driven from the backend through
`nsenter -t 1 -m -u -i -p`. Read `CLAUDE.md` at the repo root before changing
code; this skill is the operator's playbook.

## Pick the task

| The ask | Read |
|---|---|
| New host, fresh install, "spin up", bootstrap, Auto-Configuration, L2 vs L3, PLMN at install | `references/deploy.md` |
| Change a setting, configure/start a module, add subscribers, apply core config | `references/configure.md` |
| Move to a new host, back up, restore, migrate only the subscribers | `references/move-host.md` |
| Change PLMN, re-address, L2→L3/OSPF, FQDN migration, EasyCore stack, update the NMS | `references/change.md` |
| Is it healthy, something broke after a restart, calls/data/attach failing | `references/troubleshoot.md` |
| Editing this repo: tests, gates, commits, PRs | `references/develop.md` |

## Tools in this skill

- `scripts/nms-api.py METHOD /path [json] [--out FILE] [--upload FILE]` — logged-in
  NMS API client (stdlib only). Env: `NMS_URL` (default `http://127.0.0.1:3001`),
  `NMS_USER` (default `admin`), `NMS_PASSWORD` (default: `FIRST_RUN_PASSWORD` from
  `NMS_ENV`, default `./.env`). Run it ON the host (or point `NMS_URL` at nginx
  `http://<host>:8888`). Long jobs (restore, autoconfig, migrations) are async:
  start, then poll the matching `/status`.
- `scripts/health-check.sh` — run as root on the host: the 17 core NFs **by name**,
  failed units, module services, containers, MongoDB, BIND, OSPF. Exit 1 on any
  problem.

## Rules that are not negotiable

- **Verify, never trust "success".** After any apply/restart/migrate, check
  `systemctl is-active` and the journal yourself; count core NFs by name (13/17
  "active" has looked healthy while 4G and 5G subscriber data were both down).
- **Confirm before anything destructive or outward**: factory-resetting a radio,
  deleting a VM, dropping a database, purging a package, restarting a live core
  that carries traffic, pushing or merging. Approval for one action does not
  cover the next.
- **Never `apt-get purge bind9`** or stop/disable bind9 from a module — BIND is
  shared by IMS, VoWiFi and the DNS migration; `bind-controller.ts` owns
  `named.conf.options`.
- **Restarting `kamailio-pcscf` drops every registered UE's IPsec SA**; every
  handset must re-register. Do it deliberately, not as a side effect.
- **FRR**: do not restart `frr` casually; incremental `vtysh` changes only.
- **Never `cp` over a live, mapped `.so`** — copy to a temp name in the same
  directory and `mv` it into place.
- **Private data**: never print SIM keys (K/OPc), SUCI private keys
  (`/etc/open5gs/hnet/*.key`) or `.env` secrets. Compare with checksums. Keep
  subscriber data and operator details out of external requests.
- **MNC width is load-bearing**: `01` ≠ `001`. IMSIs carry the real width; FQDNs
  always pad to 3 digits.
- **Don't change the operator's network to make a test pass** (no NIC changes,
  ad-hoc static routes, or advertising UE pools).
- **Rebuild AND restart** a container after changing its source:
  `docker compose build <svc> && docker compose up -d <svc>`.

## Fast facts

- Repo checkout on a host: wherever it was cloned (often `/opt/open5gs-nms`);
  `.env` there drives compose and Auto-Configuration.
- Core stack: `/etc/open5gs-nms/stack.json` → `easycore` (default) or `legacy`.
  Both install to stock paths and stock unit names (`open5gs-<nf>d`).
- MongoDB: the `mongodb` container (`mongo:4.4`, `mongo_docker/`), database
  `open5gs` (subscribers + every `nms_*` collection) and `genieacs`.
- Configs: `/etc/open5gs/*.yaml`, `/etc/freeDiameter/*.conf`, module state
  JSON in `/etc/open5gs/.<module>-config.json` and `/etc/open5gs-nms/`.
- Auto-Config manifest: `/etc/open5gs-nms/autoconfig-manifest.json` (pinned
  addresses — a re-run re-binds them rather than re-probing).
- Logs: `/var/log/open5gs/<nf>.log`; backend: `docker compose logs backend`.
