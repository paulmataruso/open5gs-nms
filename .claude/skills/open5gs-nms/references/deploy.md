# Deploy a fresh host

Target: Ubuntu 24.04, 8 cores, 12 GB RAM (or 8 GB + 4 GB swap), 60 GB+ disk.
A first install takes **1.5–4 hours** (bootstrap ~20–30 min, Auto-Configuration
~40–60 min with every module). Tell the operator up front.

## 1. Decide the addressing before touching the host

Ask for (do not invent) — every deployment's network is different:

- **Management address** (the only address on the management LAN).
- **Design**:
  - **L2 (flat)** — service addresses are secondary addresses on the
    management NIC: `AUTOCONFIG_MODE=l2`, `AUTOCONFIG_START_IP`, `AUTOCONFIG_GW`,
    `AUTOCONFIG_SUBNET`.
  - **L3 (routed)** — one subnet; each service gets a /32 on its own dummy
    interface, advertised into OSPF: `AUTOCONFIG_MODE=l3`,
    `AUTOCONFIG_SERVICE_SUBNET=<x.y.z.0/24>`, `AUTOCONFIG_TRANSIT_INTERFACE`,
    optional `AUTOCONFIG_TRANSIT_ADDRESS`, `AUTOCONFIG_OSPF_AREA` (0),
    `AUTOCONFIG_OSPF_PRIORITY` (0 = never DR), `AUTOCONFIG_OSPF_ROUTER_ID`.
    Services take network+1…+10 (AMF, UPF, S1-MME, S1-U, IMS, MMSC, DNS, ePDG,
    SecGW, PSTN-ext) and the SecGW radio pool is the top /29.
  - **L3 on one NIC** (only a management interface): add
    `AUTOCONFIG_L3_SINGLE_NIC=true` and leave `AUTOCONFIG_TRANSIT_INTERFACE`
    empty. OSPF runs on the management interface and peers from its existing
    address (also the default router-id); that address is never changed, and
    the /32s still go on dummies. The management LAN must have an OSPF router
    willing to peer (area/hello/dead must match), and `ospf passive` must not
    be set on that interface — the run refuses rather than editing it.
  - **From the UI instead of `.env`**: L3 Routing page → **New Routed
    Deployment** tab (or the Auto-Configuration page's header button): fill the
    management interface, service subnet, single-NIC, OSPF and PLMN fields,
    **Preview** (dry run, shows every address and the OSPF interface), then
    **Run**. API: `POST /api/autoconfig/plan` and `POST /api/autoconfig/start`
    with a body `{"mode":"l3","serviceSubnet":...,"singleNic":true,...}`; a
    field left out is cleared, not read from `.env` (except MCC/MNC). A run
    started from the UI is remembered in the manifest and the boot run then
    skips; `POST /api/autoconfig/start` with no body goes back to `.env`.
  - **Migrating an existing flat (L2) deployment** to routed: the
    **Migrate Flat Deployment** tab on the same page.
  - A subnet must be **unused everywhere** — check the routing table / OSPF
    database of an existing core (`vtysh -c "show ip ospf database"`) before
    picking one.
- **PLMN**: `AUTOCONFIG_MCC` / `AUTOCONFIG_MNC` (MNC exactly as on the SIMs).
  Without them the host stays on the Open5GS default 999/70.
- **Modules**: `ENABLE_*_MODULE` flags in `.env` (these also reach the backend
  container and decide what Auto-Configuration installs);
  `AUTOCONFIG_MODULES=enabled|all|<list>`.

Never put UE pools (`10.45.0.0/16`, `10.46.0.0/24`) into routing — they are
host-NATed. DHCP (Kea) must never listen on the real LAN NIC.

## 2. Install

```bash
git clone https://github.com/paulmataruso/open5gs-nms /opt/open5gs-nms
cd /opt/open5gs-nms
cp .env.example .env     # then set FIRST_RUN_PASSWORD, AUTOCONFIG_*, ENABLE_*
sudo ./backup-restore/bootstrap-fresh-host.sh -y
```

The bootstrap installs Docker, MongoDB (always the `mongo:4.4` container),
builds the EasyCore core from the pinned commits (`CORE_STACK=legacy` for stock),
writes the 17 systemd units and brings the compose stack up. It is idempotent —
re-run it if it stops partway.

With `AUTOCONFIG_ENABLED=true` the backend starts Auto-Configuration **after**
it is listening; the UI answers immediately. Watch it:

```bash
scripts/nms-api.py GET /api/autoconfig/status
```

Phases: detect-interface/allocate (L2) or l3-network (L3) → bind-addresses →
core-addresses → install-modules → configure-modules → retry-installs →
module-addresses → dns-listen → fqdn-migration → plmn → manifest. A failed
phase is named in `errors`; most are safe to fix and re-run with
`POST /api/autoconfig/start`. `GET /api/autoconfig/plan` previews allocation.

Known behaviour, not bugs:
- `fqdn-migration` and `plmn` are **skipped** when DNS could not be confirmed —
  migrating onto FQDNs without a resolver crash-loops every 5GC NF.
- Address probing (ICMP + ARP) cannot see a powered-off device; confirm a range
  is really free.
- The PSTN external trunk is "saved for later" until a real provider exists.

## 3. Verify (do all of it)

```bash
sudo .claude/skills/open5gs-nms/scripts/health-check.sh
```

Then check by hand what the script cannot judge:
- `cat /etc/open5gs-nms/stack.json`; `open5gs-amfd -v`.
- Each service listens on its planned address:
  `ss -lntup | grep -E ':(38412|36412|2152|5060|53|4500|3868) '`,
  SCTP: `ss -lnS`.
- The management NIC carries **only** the management address (`ip -4 addr`).
- L3: `vtysh -c "show ip ospf neighbor"` is Full; the peer's LSDB shows every
  /32 and the SecGW pool.
- `grep -rE "mnc0?70|mcc999" /etc/open5gs /etc/osmocom` is empty when a PLMN
  was set.
- Log in at `http://<mgmt>:8888` with the admin password.

Then move data in if this host replaces another: `references/move-host.md`.
