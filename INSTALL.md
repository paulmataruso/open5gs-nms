# Installation Guide — Open5GS NMS

Complete step-by-step installation instructions for deploying the Open5GS Network Management System.

---

## Table of Contents

1. [System Requirements](#system-requirements)
2. [Prerequisites](#prerequisites)
   - [1. Install Required System Packages](#1-install-required-system-packages)
   - [2. Install Docker](#2-install-docker)
   - [3. Install MongoDB](#3-install-mongodb)
   - [4. Install Open5GS](#4-install-open5gs)
   - [5. Configure DNS Resolution](#5-configure-dns-resolution)
3. [Installation Steps](#installation-steps)
4. [Post-Installation Configuration](#post-installation-configuration)
5. [Upgrading an Existing Deployment](#upgrading-an-existing-deployment)
6. [Verification](#verification)
7. [Troubleshooting](#troubleshooting)
8. [Next Steps](#next-steps)

---

## System Requirements

### Tested Platform

- **Operating System:** Ubuntu 24.04 LTS (x86_64)
- **Kernel:** Linux 5.15+ recommended

### Hardware Requirements

Sizing follows which optional modules you install, not subscriber count.

**Core only** — the 17 Open5GS NFs plus the NMS stack, no optional modules:
- CPU: 2 cores
- RAM: 4 GB
- Disk: 20 GB free space

**Every optional module installed** — IMS/VoLTE, PSTN, 2G/3G, VoWiFi, SecGW,
OCS, MMS/SMSC, TWAMP:
- CPU: 4 cores
- RAM: 12 GB, **or** 8 GB with at least 4 GB of swap
- Disk: 60 GB free space

> **Swap matters on an 8 GB host.** This script creates none, and several
> modules compile on the host: the Kamailio 6.0.8 rebuild, FRR, rtpengine's
> kernel module, strongSwan for SecGW, the Osmocom builds, and Open5GS itself
> on a CPU without AVX. A compile wants about 2.5 GB free while it runs; with
> every module up there is less than that, and the OOM killer stops the
> compiler without writing anything to the build log — the build just ends
> mid-file. The NMS refuses to start a from-source build below that threshold
> and tells you what to free; stopping the three IMS CSCFs releases roughly
> 3 GB and the build stops them anyway before installing.

### Network Requirements

- Static IP address or DHCP reservation recommended
- DNS resolution must be working
- Internet access for Docker builds (npm registry)
- Open ports:
  - `8888/tcp` — NMS web interface
  - `3001/tcp` — Backend API and WebSocket (internal, proxied by nginx)

---

## Prerequisites

> **Automating all of this**: `backup-restore/bootstrap-fresh-host.sh` runs every step in
> this Prerequisites section plus Open5GS install end-to-end on a fresh Ubuntu 24.04 host —
> `sudo ./backup-restore/bootstrap-fresh-host.sh`. Idempotent, safe to re-run. See the
> script's own header comment for environment overrides. Read on if you'd rather do it by
> hand, or want to understand what the script is actually doing.

### 1. Install Required System Packages

```bash
sudo apt update
sudo apt install -y iptables-persistent conntrack tshark python3 python3-pip chrony frr frr-pythontools
```

- **`iptables-persistent`** — Saves and restores iptables NAT rules across reboots.
- **`conntrack`** — Connection tracking tools required by Open5GS UPF and SGW-U.
- **`tshark`** — Network packet analyser (retained as fallback).
- **`python3` / `python3-pip`** — Required for pysim/suci-keytool.
- **`chrony`** — NTP daemon managed by the NMS Time Server page. Provides accurate time sync to radios and UEs.
- **`frr` / `frr-pythontools`** — FRRouting daemon suite required by the L3 Routing page for EIGRP/OSPF/BGP. `frr-pythontools` is needed for `frr-reload.py`.

> **Note:** FRR 8.4.x eigrpd has a known bug where `distribute-list` is silently dropped. The NMS works around this using zebra-level `ip protocol eigrp route-map` filtering. If you need full outbound route filtering, consider using OSPF or BGP instead.

---

### 2. Install Docker

```bash
# Install Docker using the official script
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh

# Add current user to the docker group (logout/login required)
sudo usermod -aG docker $USER

# Install Docker Compose v2
sudo apt install -y docker-compose-plugin

# Verify installation
docker --version
docker compose version
```

### 3. Install MongoDB

```bash
# Install prerequisites
sudo apt update
sudo apt install -y gnupg

# Add MongoDB repo key
curl -fsSL https://pgp.mongodb.com/server-8.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor

# Add MongoDB repo to system
echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg] \
  https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/8.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list

# Update packages and install
sudo apt update
sudo apt install -y mongodb-org

# Enable and start MongoDB
sudo systemctl enable mongod
sudo systemctl start mongod

# Verify MongoDB is running
sudo systemctl status mongod
```

> **MongoDB AVX Workaround**
>
> Starting with MongoDB 5.0, AVX CPU support is required. Many older/virtualized hosts (some hypervisors don't pass AVX through to guests) don't have it — check with `grep avx /proc/cpuinfo` (no output = no AVX). If your machine does not have AVX, you have two options:
>
> - **Recommended:** Run MongoDB in Docker instead of installing it on the host. In the root of this repo (**not** inside `backend/` or `frontend/`) is a `mongo_docker/` folder with its own Compose files — from there run:
>   ```bash
>   cd mongo_docker
>   docker compose -f docker-compose-basic.yaml up -d
>   ```
>   (Use `docker-compose-mongoexp.yaml` instead of the default file if you also want Mongo Express, a direct document-editing UI, exposed at `http://<host-ip>:8081/`.)
>
>   Because MongoDB is no longer installed on the host, **`apt install open5gs` will hang** waiting on its own MongoDB dependency check — the packaged `.deb` expects a local `mongod`. You must build Open5GS from source instead: skip straight to [Building Open5GS from Source](#building-open5gs-from-source) below (do **not** run the `apt install -y open5gs` step). That section's `meson setup` command already passes `--sysconfdir=/etc`, which is what makes Open5GS install its YAML configs to `/etc/open5gs` instead of `/usr/etc/open5gs` (meson's default when `sysconfdir` isn't set explicitly) — this NMS assumes `/etc/open5gs` everywhere, so don't drop that flag.
>
> - **Alternative:** Find and install an older version of MongoDB that does not require AVX (you will also need a compatible version of `libssl`). This lets you keep using the packaged `apt install open5gs` path with no source build needed.

### 4. Install Open5GS

> **Which core?** `backup-restore/bootstrap-fresh-host.sh` installs the
> **EasyCore** build of Open5GS by default (`CORE_STACK=legacy` selects the
> stock packages instead). The manual steps below install the stock Open5GS
> packages. See [docs/easycore.md](docs/easycore.md) for the difference. A
> host installed with the stock packages is moved onto EasyCore automatically
> when the NMS starts, unless `.env` sets `CORE_STACK=legacy`.

```bash
# Note: If MongoDB is running in Docker, either build Open5GS from source,
# or install MongoDB on the host (then disable it) to avoid apt dependency errors.

# Add Open5GS PPA repository
sudo add-apt-repository ppa:open5gs/latest
sudo apt update

# Install all Open5GS components
sudo apt install -y open5gs

# Enable services
sudo systemctl enable open5gs-nrfd
sudo systemctl enable open5gs-amfd
sudo systemctl enable open5gs-smfd
sudo systemctl enable open5gs-upfd
# ... (repeat for all 17 services, or use the backup-restore/service_control.sh script below)

# Start services
sudo systemctl start open5gs-nrfd
sudo systemctl start open5gs-amfd
# ... (or start all with: sudo systemctl start open5gs-*)
```

> **Quick Service Control**
>
> A helper script is included in the project folder:
> ```bash
> chmod +x backup-restore/service_control.sh
> ./backup-restore/service_control.sh start|stop|restart
> ```

#### Building Open5GS from Source

```bash
# Install build dependencies
sudo apt update && sudo apt install -y \
  build-essential git meson ninja-build pkg-config cmake \
  libglib2.0-dev libgnutls28-dev libgcrypt-dev libidn11-dev \
  libmongoc-dev libbson-dev libyaml-dev libmicrohttpd-dev \
  libnghttp2-dev libsctp-dev lksctp-tools flex bison libssl-dev \
  libtalloc-dev libcurl4-openssl-dev uuid-dev liblz4-dev

# Clone repository (skip if you already have it)
[ -d open5gs ] || git clone https://github.com/open5gs/open5gs
cd open5gs

# Configure and build
meson setup build \
  --prefix=/usr \
  --sysconfdir=/etc \
  --localstatedir=/var

ninja -C build
sudo ninja -C build install
sudo ldconfig

# Verify installation
ls /usr/bin/open5gs-*
ls /etc/open5gs/*

# Create systemd service files for open5gs and start the services.
chmod +x ./backup-restore/generate_open5gs_systemd.sh
./backup-restore/generate_open5gs_systemd.sh
./backup-restore/service_control.sh start
```

### 5. Configure DNS Resolution

If you are on a fresh Ubuntu install, verify DNS is working:

```bash
# Test DNS resolution
nslookup registry.npmjs.org

# If DNS fails, add nameservers manually:
sudo nano /etc/resolv.conf
# Add:
# nameserver 8.8.8.8
# nameserver 8.8.4.4
# nameserver 1.1.1.1

# Restart systemd-resolved
sudo systemctl restart systemd-resolved
```

---

## Installation Steps

### Step 1: Clone the Repository

```bash
cd /opt
sudo git clone https://github.com/paulmataruso/open5gs-nms
sudo chown -R $USER:$USER open5gs-nms
cd open5gs-nms
```

### Step 2: Configure Environment

Copy the example file and review it before deploying:

```bash
cp .env.example .env
nano .env
```

**Authentication settings (review before first deploy):**

```bash
# Set a password for the initial admin account.
# If left empty, a random password is generated and printed to container logs.
FIRST_RUN_PASSWORD=your-secure-password-here

# Session lifetime in seconds (default: 24 hours)
SESSION_MAX_AGE=86400

# Set to 'true' ONLY if you are serving over HTTPS.
# Leave as 'false' for plain HTTP deployments — setting this wrong silently breaks login.
COOKIE_SECURE=false
```

**Other settings (defaults work for most deployments):**

```bash
NODE_ENV=production
PORT=3001
MONGODB_URI=mongodb://127.0.0.1:27017/open5gs
CONFIG_PATH=/etc/open5gs
BACKUP_PATH=/etc/open5gs/backups/config
MONGO_BACKUP_PATH=/etc/open5gs/backups/mongodb
LOG_LEVEL=info
HOST_SYSTEMCTL_PATH=/usr/bin/systemctl
```

**Auto-Configuration (optional) — address the whole deployment from `.env`:**

If you have a free block of addresses on this host's existing LAN, you can have the
deployment address and configure itself instead of doing it by hand afterwards:

```bash
AUTOCONFIG_ENABLED=true
AUTOCONFIG_START_IP=172.16.0.100    # allocation walks upward from here
AUTOCONFIG_GW=172.16.0.1            # your existing gateway; never allocated
AUTOCONFIG_SUBNET=255.255.255.0
```

> **⚠ This takes 1.5–4 hours on a first install. Plan for it.**
>
> Enabling this means the first start installs and compiles a complete mobile
> core. Measured end to end on 8 cores / 12 GB, on a CPU without AVX (so
> Open5GS and MongoDB take the source-build path described below):
>
> | Stage | Time | What dominates it |
> |---|---|---|
> | Host bootstrap | ~20 min | Open5GS compiled from source, Docker images built |
> | Auto-Configuration run | ~60 min | 13 module installs — four are source builds (VoWiFi, Security Gateway, Osmocom, Kamailio modules) plus the srsRAN test image |
> | **Total to ready-for-service** | **~1.5 hr** | |
> | A later re-run | ~13 min | everything cached |
>
> On fewer cores, a slower disk, or a slow link to the package mirrors, budget
> **2–4 hours**. A CPU **with** AVX installs Open5GS from apt instead of
> compiling it, which removes a large part of the bootstrap.
>
> The run does **not** block the NMS — it happens in the background, so the web
> interface answers within seconds of `docker compose up` and reports which
> module is installing. You can watch it, log in, and use the rest of the NMS
> while it works.
>
> If you would rather not wait, leave `AUTOCONFIG_ENABLED=false` and configure
> only the modules you actually need from their own pages. Nothing else in the
> NMS depends on this feature.

On `docker compose up` this confirms each address is free (ICMP **and** ARP, skipping
anything already in use), binds the free ones as secondary addresses on the interface
that owns your default route, persists them in a netplan drop-in, writes them into all
17 core NFs and every module, installs the modules, and migrates the core onto FQDNs.

It needs one address per service plus the Security Gateway pool — **18 free addresses**
at the default pool size of 8. See `.env.example` for the full service list and for
`AUTOCONFIG_MODULES`, `AUTOCONFIG_INTERFACE`, `AUTOCONFIG_SECGW_POOL_SIZE` and
`AUTOCONFIG_SKIP_IP_CHECK`.

Before enabling it, you can see exactly what it would do without changing anything:

```bash
curl -s localhost:3001/api/autoconfig/plan | python3 -m json.tool
```

and once it is running:

```bash
curl -s localhost:3001/api/autoconfig/status | python3 -m json.tool
```

The run happens in the background, so the NMS is reachable and reporting progress
throughout — on a host that has to build from source it takes well over an hour.

That is the flat design, with every service address on one NIC on a shared layer-2
segment. For the **routed design** — only the management address on the management
subnet, every service address a /32 on its own dummy interface, advertised into OSPF over
a transit interface — set `AUTOCONFIG_MODE=l3` and give it one subnet:

```bash
AUTOCONFIG_ENABLED=true
AUTOCONFIG_MODE=l3
AUTOCONFIG_SERVICE_SUBNET=10.0.71.0/24
AUTOCONFIG_TRANSIT_INTERFACE=ens19
AUTOCONFIG_TRANSIT_ADDRESS=192.168.253.251/24   # only if ens19 has no address yet
```

The subnet must be entirely unused; the run checks the route table, OSPF and every local
interface, and refuses it otherwise. OSPF area and priority default to 0, and the
router-id to the transit address. `/api/autoconfig/plan` shows the exact interfaces and
OSPF statements before you enable it. Details: `docs/features.md`, "Routed (L3) mode".

### Step 3: Create Backup Directories

```bash
sudo mkdir -p /etc/open5gs/backups/config
sudo mkdir -p /etc/open5gs/backups/mongodb
sudo chmod 755 /etc/open5gs/backups
```

### Step 4: The CBRS SAS (EasySASBench) — nothing to do

The Spectrum Access System is [EasySASBench](https://github.com/paulmataruso/EasySASBench),
which runs as one of this stack's containers. There is nothing to clone and no
flag to set: the `sasbench` service builds from a remote git context pinned to
the EasySASBench revision this release was tested against, so Step 5 brings the SAS
up along with everything else.

Pinning to a commit rather than tracking a branch is deliberate — real radios
hold grants from this SAS, so every deployment runs the same revision instead
of whatever the branch happened to be on the day it was built. The SAS page
shows the pinned revision and reports when upstream has moved past it. To take
a newer EasySASBench later, use *Update to latest* on the SAS page (admin): it
writes the new pin into `.env`, rebuilds only the EasySASBench container and
rolls the pin back if the build fails. *Return to release version* on the same
page removes the override.

To build from a local working copy instead — only useful if you are developing
EasySASBench itself — set `SASBENCH_CONTEXT` to a checkout path:

```bash
sudo git clone https://github.com/paulmataruso/EasySASBench.git /opt/sasbench
echo "SASBENCH_CONTEXT=/opt/sasbench" >> .env
```

EasySASBench binds the SAS-CBSD protocol ports itself — `SAS_HTTP_PORT` (8899) and
`SAS_HTTPS_PORT` (8443) — plus its own admin UI and REST API on
`SASBENCH_UI_PORT` (8094). nginx is not involved in the SAS path at all.

Point each radio's SAS server URL at one of those two ports. EasySASBench builds
its own PKI on first start; a radio that verifies the SAS server certificate
needs EasySASBench's CA installed, available from its Certificates page or
`GET /api/v1/trust-bundle`.

### Step 5: Build and Deploy

```bash
# Build Docker images (this may take 5–10 minutes)
docker compose build --no-cache

# Start all services
docker compose up -d

# View logs to confirm everything started correctly
docker compose logs -f
```

**Expected output:**

```
open5gs-nms-nginx       | ... nginx started
open5gs-nms-backend     | ... HTTP server started
open5gs-nms-backend     | ... Authenticated WebSocket upgrade handler registered
open5gs-nms-frontend    | ... Frontend server ready
open5gs-prometheus      | ... Starting Prometheus Server
open5gs-grafana         | ... HTTP Server Listen
```

Press `Ctrl+C` to exit log view.

### Step 6: Configure Firewall

```bash
# Allow NMS web interface
sudo ufw allow 8888/tcp

# Allow DNS (if needed)
sudo ufw allow 53/udp
sudo ufw allow 53/tcp

# Reload and verify
sudo ufw reload
sudo ufw status
```

---

## Post-Installation Configuration

### First Login

The NMS requires authentication. On first startup, an admin account is created automatically.

**If you set `FIRST_RUN_PASSWORD` in your `.env`:**
- Log in with username `admin` and the password you set.
- Remove or clear `FIRST_RUN_PASSWORD` from `.env` after your first login.

**If you left `FIRST_RUN_PASSWORD` empty:**
- A random password is generated and printed **once** to the backend container logs.
- Retrieve it before logging in:

```bash
docker logs open5gs-nms-backend 2>&1 | grep -A4 "FIRST RUN"
```

Expected output:
```
════════════════════════════════════════════════════
  FIRST RUN — Admin account created
  Username : admin
  Password : Xk7mQ2pL9nRv4wYa
  Change this password after first login!
════════════════════════════════════════════════════
```

> **Note:** This password is only printed once. If you miss it, delete the auth database and restart:
> ```bash
> docker compose down
> rm -f ./data/auth.db
> docker compose up -d
> docker logs open5gs-nms-backend 2>&1 | grep -A4 "FIRST RUN"
> ```

### Grafana Login

Grafana (`http://YOUR_SERVER_IP:3000`) has its own `admin` account.

**If you set `GF_ADMIN_PASSWORD` in your `.env`:** log in with that password.

**If you left it empty:** a random password is generated on the first start and printed once:

```bash
docker logs open5gs-monitoring-init 2>&1 | grep -A4 "GRAFANA FIRST RUN"
```

It is also stored in `monitoring/grafana_data/.nms-admin-password`. Grafana applies this password only when it first creates its database, so changing `GF_ADMIN_PASSWORD` later has no effect on a running deployment — change the password in Grafana itself instead.

### Access the Web Interface

Open your browser and navigate to:

```
http://YOUR_SERVER_IP:8888
```

You should see the Open5GS NMS dashboard.

### Initial Configuration Wizard (Optional)

For quick setup of a basic 4G/5G network:

1. Click **Auto Config** in the sidebar.
2. Enter your network parameters:
   - PLMN ID (MCC/MNC)
   - Control plane IP addresses
   - User plane IP addresses
   - Session pool subnets
3. Preview the configuration changes.
4. Click **Apply Configuration**.

### Create Your First Subscriber

1. Navigate to the **Subscribers** page.
2. Click **Add Subscriber**, or use the **SIM Generator**:
   - Select country (MCC) and enter MNC.
   - Set the number of SIMs to generate.
   - Check **Auto-provision to Open5GS database** to add them automatically.
   - Click **Generate SIM Data**.
3. For manual creation:
   - Enter IMSI (15 digits).
   - Generate or enter K and OPc keys (32 hex characters each).
   - Configure AMBR, slices, and sessions.
   - Click **Create**.

### Configure Network Topology

The network topology will automatically populate once your services are configured and running.

1. Navigate to the **Topology** page.
2. View your network function status.
   - **Green** = service active
   - **Red** = service inactive

### Configure Time Server (NTP)

The NMS manages Chrony directly to provide NTP to your radios and UEs.

1. Navigate to the **Time Server** page.
2. Verify Chrony is running and synced to an upstream reference.
3. Add your upstream NTP servers/pools if needed.
4. Add your radio and UE subnets to **Allowed Client Networks** (e.g. `10.0.1.0/24`).
5. Click **Save & Restart**.

> Accurate time sync is critical for CBRS radios — GPS-locked radios require the server clock to be within a few hundred milliseconds.

### Migrate to L3 Routing (Optional)

If you want to move from flat L2 service IPs to a fully routed L3 design using FRR:

1. Navigate to the **L3 Routing** page.
2. Read the **Pre-flight Requirements & Architecture Overview** accordion before starting — it covers the 3 required interfaces, router-side prerequisites, and known FRR limitations.
3. Follow the step-by-step migration wizard (Phases 0–6).
4. A full backup is taken at Phase 0 and rollback is available at every step.

> **Requires:** 3 separate network interfaces (management, current service interface, L3 transit uplink) and a pre-configured upstream router.

### Enable Voice / SMS / UE Validation (Optional)

These are optional modules, each installed on-demand from its own page — no manual `apt install` needed beyond what the page's own "Install" button runs for you. See **[docs/requirements.md](docs/requirements.md#optional-module-software)** for exactly what each one installs, and **[docs/features.md](docs/features.md)** for full usage detail.

- **IMS / VoLTE** *(⚠️ alpha, not production-ready — real-phone VoLTE is unconfirmed and will likely need manual configuration beyond this page)* — Navigate to the **IMS** page, click **Install**, then **Configure**. The Diameter HSS (PyHSS) is installed automatically as part of this step — no separate manual install needed.
- **SMS over SGs** — Navigate to the **SMS** page, click **Install**, then **Configure** with your OsmoMSC/OsmoHLR bind IPs.
- **VoWiFi** *(⚠️ alpha, highly experimental — real handsets unconfirmed)* — Navigate to the **VoWiFi** page, click **Install**, then **Configure**. This builds `osmo-epdg` and `strongswan-epdg` from source (heaviest optional install, see [docs/requirements.md](docs/requirements.md#optional-module-software)).
- **UE Validation** — Navigate to the **Validation** page and start a 4G or 5G test session. First run will pull/build the required Docker images (`free5gc/ueransim` and a locally-built `srsran4g-noavx` image), which needs internet access.
- **Syslog Forwarding** — On the **Logs** page, click **Syslog Forwarding**, install rsyslog if prompted, then enter your syslog server's host/port/protocol.

> These modules can be hidden from the UI entirely at build time via `.env` (`ENABLE_SMS_MODULE`, `ENABLE_IMS_MODULE`, `ENABLE_VALIDATION_MODULE`, `ENABLE_VOWIFI_MODULE`) if you don't want them available at all — requires `docker compose build frontend && docker compose up -d frontend` to take effect. SEPP and DNS (BIND9)/FQDN Migration are core NMS features, not optional modules — no install step or flag needed.

---

## Upgrading an Existing Deployment

```bash
git pull
docker compose build
docker compose up -d
```

On a host still running the stock Open5GS packages, the upgraded backend
then moves the core to EasyCore by itself: it builds and checks everything
while the stock core keeps serving, switches over in one short window (the
core NFs are down for about two minutes), and removes the stock packages. A
switch-over that fails rolls itself back to the stock core. Follow it at
`GET /api/easycore/status` or in `/var/log/open5gs-nms/easycore-migrate.log`
on the host. To stay on the stock packages, set `CORE_STACK=legacy` in `.env`
before upgrading. Details: [docs/easycore.md](docs/easycore.md).

That is the whole upgrade, including onto a host that ran the NMS's own
built-in SAS module before it was replaced by EasySASBench. Three things that used
to need doing by hand are handled by the compose file now:

- **The SAS needs nothing cloned.** The `sasbench` service builds from a remote
  git context pinned to a commit, so there is no directory to create and no
  Compose profile to switch on. An earlier release required both, and a
  `COMPOSE_PROFILES=sas` line left in your `.env` is harmless — it now matches
  no profile and is simply ignored.
- **nginx releases port 8443 by itself.** The old module terminated SAS TLS at
  nginx on 8443; that vhost is gone, and EasySASBench needs the port. nginx's config
  is mounted as a directory rather than as two single files, so a replaced file
  is actually seen by the container — and because that mount changed, `up -d`
  recreates nginx once, which is what frees the port. (A single-file bind mount
  pins the file's inode, so `git pull` never reached the running container and
  `nginx -s reload` re-read the same stale inode. That is how an upgraded
  deployment went on serving a deleted vhost.)
- **The SAS starts after nginx**, so it cannot lose 8443 to the nginx container
  it is about to replace.

Afterwards, confirm the SAS is serving:

```bash
curl -s http://127.0.0.1:8094/api/v1/health
```

`{"status":"ok", ... "listeners":{"http":true,"https":true}}` means both
protocol listeners are up.

### The three SAS ports, and re-pointing the radios

EasySASBench binds all three itself (`network_mode: host`); nginx serves none of
them and must not be put in front of any of them — it would hide every radio's
real source address, which EasySASBench reads from the socket and has no
`X-Forwarded-For` handling for.

| Port | Variable | Serves |
|---|---|---|
| 8899 | `SAS_HTTP_PORT` | SAS-CBSD protocol, plain HTTP |
| 8443 | `SAS_HTTPS_PORT` | SAS-CBSD protocol, HTTPS / mutual TLS |
| 8094 | `SASBENCH_UI_PORT` | EasySASBench's admin UI and REST API |

8094 is deliberately not EasySASBench's own default of 8080, and not 8090–8093
either — on a full deployment PyHSS holds 8080, VectorCore MMSC 8090, the ePDG
8091, the SMSC 8092 and SigScale OCS 8093. Check before you start:

```bash
ss -lntp | grep -E ':(8899|8443|8094) '
```

Anything still listening there that is not EasySASBench is a conflict to resolve
first. On an upgrade, 8443 belongs to nginx until `docker compose up -d`
recreates it, which happens in the same command.

**Radios pointed at the old NMS-served SAS path keep their URL but need the port
changed.** The old module answered on the nginx vhosts (`:8888/sas/...` and
`:8443`); EasySASBench matches the protocol path anywhere in the URL, so a radio
configured for `.../sas/v1.2/registration` works unchanged **once it is pointed
at 8899 or 8443 on this host**. A radio left on `:8888/sas/` now gets a 404 from
nginx and will silently never register, hold a grant, or heartbeat.

A radio that verifies the SAS server certificate needs EasySASBench's own CA, from
its Certificates page or `GET /api/v1/trust-bundle`. The old
`https://<host>:8443/sas-cert/` download no longer exists, and the leftover
`nginx/certs/sas*.crt`/`sas*.key` files are dead — nothing references them.

### Afterwards

- Set `SAS_ADMIN_PASSWORD` in `.env`. Left empty, EasySASBench runs on its default
  `admin` account.
- Keep `SAS_PROFILE=lab`. `winnforum` sets `tlsClientAuth=require` and
  `acceptVersionlessPaths=false`; either drops live radios instantly unless
  every one of them holds a EasySASBench-issued client certificate and sends a
  well-formed versioned path.
- The old module's `sas_*` MongoDB collections are left behind and are inert —
  nothing reads them. Drop them at your leisure.

---

## Verification

### Check Docker Containers

```bash
docker compose ps
```

**Expected output (all should show "Up"):**

```
NAME                      STATUS
open5gs-nms-nginx         Up
open5gs-nms-backend       Up (healthy)
open5gs-nms-frontend      Up (healthy)
open5gs-prometheus        Up
open5gs-grafana           Up
```

> `monitoring-init` and `cert-init` are one-shot containers that exit after completing setup — a status of `Exited (0)` for these is normal and expected.

### Health Check

```bash
# Backend API health check
curl http://localhost:3001/api/health
# Expected: {"status":"ok","timestamp":"2026-..."}

# Frontend check
curl http://localhost:8888
# Expected: HTML response
```

### Verify Open5GS Services

In the NMS web interface:

1. Navigate to the **Services** page.
2. All 17 services should display their status.
3. Verify that critical services are **active** (green): NRF, AMF, SMF, UPF (5G core) and MME, HSS, SGW-C, SGW-U (4G core).

Or via the command line:

```bash
# Check all Open5GS services
systemctl status open5gs-*

# Check a specific service
systemctl status open5gs-amfd
```

### Test Configuration Management

1. Navigate to **Configuration** → **5G Core** → **NRF**.
2. Make a small change (e.g., change the log level).
3. Click **Apply Configuration**.
4. Verify:
   - A backup was created.
   - The service restarted successfully.
   - The change appears in `/etc/open5gs/nrf.yaml`.

---

## Troubleshooting

### Docker Build Fails Asking for Extra Privileges

**Error:**

```
additional privileges requested: pass "--allow=network.host" to grant requested privileges
```

**Cause:** an older Docker/buildx enforces an entitlement check when a build asks
for host networking. The default `docker-compose.yml` no longer asks for it, so
this should not happen on a current checkout — if it does, you are on a build
that still has `network: host` under a `build:` section.

**Solution:** update your checkout (`git pull`). If you need host networking for
the build (see the next section), use the override file and disable bake:

```bash
COMPOSE_BAKE=false docker compose \
  -f docker-compose.yml -f docker-compose.hostnet-build.yml build
```

### Docker Build Fails with DNS Errors

**Error:** `npm error code EAI_AGAIN`, or pip/apt timing out during the build.

**Cause:** the build cannot resolve DNS. Builds run on Docker's bridge network,
which cannot reach a resolver listening on the host's loopback address. If
`/etc/resolv.conf` contains only a loopback address, Docker normally substitutes
public DNS for bridge containers — so this only bites when the host *also* has
no route to public DNS.

Note this project puts the host into exactly that state once its DNS/BIND9
module is configured (`nameserver 127.0.0.1`), so a **rebuild** on a
restricted-egress deployment can fail where the original install succeeded.

**Solution — give the host a reachable resolver:**

```bash
# Check what the host resolves with
cat /etc/resolv.conf

# If it is loopback-only and you have no local DNS that works, add a public one
sudo nano /etc/resolv.conf     # e.g. nameserver 8.8.8.8
docker compose build --no-cache
```

**Solution — or build using the host's own network stack**, which is what you
want if the host has a working local resolver (this project's BIND9, say) but no
public DNS:

```bash
docker compose -f docker-compose.yml -f docker-compose.hostnet-build.yml up --build -d
```

This is an opt-in override rather than the default because requesting host
networking for a build makes `docker compose up --build` fail outright on Docker
versions that enforce the entitlement — see the previous section.

### Backend Container Won't Start

**Check logs:**

```bash
docker compose logs backend
```

**Common causes:**

- **MongoDB not accessible:**
  ```bash
  sudo systemctl status mongod
  sudo systemctl start mongod
  ```

- **Permission denied on `/etc/open5gs`:**
  ```bash
  ls -la /etc/open5gs
  sudo chmod 755 /etc/open5gs
  ```

- **`systemctl` not accessible from container:**
  ```bash
  # Verify privileged mode
  docker inspect open5gs-nms-backend | grep Privileged
  # Expected: "Privileged": true
  ```

### Can't Access Web Interface

1. Confirm nginx is running:
   ```bash
   docker compose ps nginx
   docker compose logs nginx
   ```

2. Verify port 8888 is open:
   ```bash
   sudo ufw status
   sudo ufw allow 8888/tcp
   ```

3. Check for port conflicts:
   ```bash
   sudo netstat -tlnp | grep 8888
   ```

### Services Won't Restart

**Verify backend container privileges:**

```bash
docker inspect open5gs-nms-backend | grep -E 'Privileged|PidMode'
```

**Expected:**

```
"Privileged": true,
"PidMode": "host",
```

**Test `systemctl` from inside the container:**

```bash
docker exec open5gs-nms-backend systemctl status open5gs-nrfd
```

### Configuration Apply Fails

1. **Check audit logs:**
   ```bash
   tail -f /opt/open5gs-nms/logs/audit.json
   ```

2. **Verify YAML syntax:** Use the text editor mode to check for syntax errors and review the validation output in the preview pane.

3. **Check service logs:**
   ```bash
   journalctl -u open5gs-nrfd -n 50
   ```

---

## Next Steps

### Recommended Actions

1. **Create a Backup** — Navigate to the **Backup** page, click **Create Backup**, and verify the backup was created in `/etc/open5gs/backups/`.

2. **Review Configuration** — Check each network function configuration. Verify PLMN IDs, IP addresses, ports, and TAI/TAC lists.

3. **Set Up Monitoring** — Enable real-time log streaming for critical services and monitor the Dashboard for service health.

4. **Configure NAT/Routing** — If using UPF for internet access:
   ```bash
   sudo sysctl -w net.ipv4.ip_forward=1
   sudo sysctl -w net.ipv6.conf.all.forwarding=1
   sudo iptables -t nat -A POSTROUTING -s 10.45.0.0/16 ! -o ogstun -j MASQUERADE
   ```

5. **Configure NTP** — Navigate to the **Time Server** page, verify Chrony is synced, and add your radio/UE subnets to Allowed Client Networks.

6. **Test with a UE** — Provision a subscriber, connect a UE (phone or modem), verify registration in the logs, and check active sessions in the topology view.

### Production Deployment

For production use, consider the following:

- **Enable HTTPS** — Set up SSL certificates (e.g., Let's Encrypt) and configure nginx SSL termination. Set `COOKIE_SECURE=true` in `.env` when HTTPS is active. See [Deployment Guide](docs/deployment.md).
- **Regular Backups** — Automate backup jobs via cron and store copies off-site.
- **Monitoring** — Set up external monitoring (Prometheus, Grafana) and configure alerts for service failures.
- **Network Security** — Restrict NMS access to the management network or behind a VPN. The NMS requires login but network-level restrictions are still recommended for internet-exposed deployments.

### Getting Help

- **Documentation:** [README.md](../README.md), [docs/](../docs/)
- **Troubleshooting:** [docs/troubleshooting.md](docs/troubleshooting.md)
- **GitHub Issues:** https://github.com/paulmataruso/open5gs-nms/issues
- **Discussions:** https://github.com/paulmataruso/open5gs-nms/discussions

---

## Uninstallation

To completely remove the NMS:

```bash
cd /opt/open5gs-nms

# Stop and remove containers and volumes
docker compose down -v

# Remove images
docker rmi $(docker images -q '*open5gs-nms*')

# Remove installation directory
sudo rm -rf /opt/open5gs-nms

# Optional: Remove backups
sudo rm -rf /etc/open5gs/backups
```

> **Note:** This does **not** remove Open5GS itself or MongoDB.

---

**Installation complete!** Access your NMS at `http://YOUR_SERVER_IP:8888`
