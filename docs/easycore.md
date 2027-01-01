# EasyCore core stack

open5gs-nms runs one of two Open5GS builds, called the **core stack**:

| Stack | What it is |
|---|---|
| `easycore` (default for new installs) | [EasyCore-gOpen5GS](https://github.com/Easy5GCore/EasyCore-gOpen5GS) v2.8, the EasyCore ePDG, and an IMS built to match EasyIMS (Kamailio 6.0.8, pyHSS 2.0.2) |
| `legacy` | The stock Open5GS packages, the VectorCore ePDG, and Kamailio 5.8 |

Both install to the same places — `/usr/bin/open5gs-<nf>d`, `/usr/lib/x86_64-linux-gnu`, `/etc/open5gs`, `/etc/freeDiameter` — and both use the same systemd units, so every NMS page, wizard and dashboard works on either.

The host's stack is recorded in `/etc/open5gs-nms/stack.json`. A host without that file, or with an unreadable one, is treated as `legacy`. The Dashboard shows the stack in the Network Functions card ("Core: EasyCore aa6f2e9").

Every EasyCore component is built from source at a pinned commit (`backup-restore/easycore/pins.env`), so every host runs exactly the revision a release was tested against.

## New installs

`backup-restore/bootstrap-fresh-host.sh` installs EasyCore unless told otherwise:

```bash
sudo ./backup-restore/bootstrap-fresh-host.sh                    # EasyCore
sudo CORE_STACK=legacy ./backup-restore/bootstrap-fresh-host.sh  # stock Open5GS
```

Building the core adds about 15 minutes to a first install on an 8-core host; IMS and VoWiFi add their own builds when those modules are installed.

## Existing installs

Updating open5gs-nms moves a host that still runs stock Open5GS onto EasyCore by itself. The update is the usual one:

```bash
git pull
docker compose build --no-cache
docker compose up -d
```

When the backend starts on a host with a stock core, it migrates the host in the background. The NMS stays reachable the whole time, and the core keeps serving subscribers until the short switch-over at the end.

| Phase | What happens | Effect on the network |
|---|---|---|
| Staging | Builds the EasyCore core (about 15 minutes on 8 cores), plus Kamailio and pyHSS if IMS is installed and the ePDG if VoWiFi is installed, then checks every build: the daemons are run against copies of this host's own configuration in an isolated sandbox | None |
| Cutover | Backs up configuration, units, databases and the IMS/VoWiFi trees, checks all 17 NFs are running, stops the stack, installs EasyCore, starts the 17 NFs and checks every one by name | The core NFs are down for about two minutes; every attached UE re-attaches |
| IMS and VoWiFi | Writes the EasyCore IMS and VoWiFi configuration from your saved settings, starts them, and checks that every IMS and VoWiFi service that was running before is running again | IMS and VoWiFi are back within about six minutes of the cutover starting |
| Cleanup | Removes the stock Open5GS packages and the stock files EasyCore does not replace | None — nothing is restarted |

The migration never touches FRR, BIND's configuration, MongoDB, nginx or the Security Gateway.

**If anything fails, the host stays on its working stock core.** A failed build changes nothing on the host. A failure after the stack is stopped — an NF that does not come up, an IMS or VoWiFi service that does not come back — rolls the whole host back to stock automatically, from the backup taken at the start of the cutover. A rolled-back migration is not retried by itself; once the cause is fixed, start it again with `POST /api/easycore/migration/start` (admin). A failed build is retried on the next backend start, up to three times for a release.

The migration runs as the host service `open5gs-nms-easycore-migrate`, so restarting or rebuilding the NMS containers in the middle of it does not interrupt it; the restarted backend picks up where it left off.

### Watching progress

- The Dashboard's Network Functions card shows when a migration is running, waiting or has failed.
- `GET /api/easycore/status` returns the `migration` object: its phase, the backup directory, any failure, and the last lines of the log.
- The full log is `/var/log/open5gs-nms/easycore-migrate.log` on the host:

  ```bash
  sudo tail -f /var/log/open5gs-nms/easycore-migrate.log
  ```

A host that is not healthy when the backend starts (an NF not running, under 5 GB free on `/`) is left alone and reported as waiting; it is checked again the next time the backend starts.

### Staying on stock Open5GS

Set `CORE_STACK=legacy` in `.env` before updating. The NMS then never migrates the host and never removes the stock packages. `bootstrap-fresh-host.sh` run with `CORE_STACK=legacy` writes this into `.env` for you.

### What happens to the stock packages

After a successful migration the stock Open5GS packages are removed, and `dpkg -l` lists them as `rc` (removed, configuration kept). An apt pin (`/etc/apt/preferences.d/90-open5gs-nms-easycore`, priority -1) keeps them out: `apt-get upgrade` has nothing of theirs to upgrade, and `apt-get install open5gs` answers "no installation candidate" instead of laying the stock libraries under the EasyCore binaries and restarting every NF. If a stock package is installed anyway (`dpkg -i`), the next backend start removes it again and points the libraries back at EasyCore; restart the NFs afterwards, since a running NF keeps the libraries it started with. They are removed, never purged: `/etc/open5gs`, `/etc/freeDiameter` and the other configuration files the packages shipped are kept. Removing them stops and restarts nothing — EasyCore's files are protected from the removal and checked unchanged afterwards. Stock binaries and libraries left from an older or source-built install, and the copies earlier NMS versions kept when patching the stock core (`open5gs-smfd.pre-*-backup` and similar), are removed too. Everything removed is archived in the migration's backup directory first.

A host migrated by hand earlier gets the same cleanup the next time the backend starts.

### Rolling back

```bash
sudo bash backup-restore/easycore/migrate-host.sh rollback <backup-dir>
```

`<backup-dir>` is the `backupDir` in `/etc/open5gs-nms/stack.json` (`/var/backups/open5gs-nms/easycore-auto-<timestamp>` for an automatic migration). This restores the stock binaries, libraries, configuration, Kamailio, pyHSS and ePDG from that directory, including the stock package files the cleanup removed, and removes `stack.json` and the apt pin. The restore needs no network and runs no package scripts; the stock packages stay listed as `rc` in `dpkg` until `apt-get install` reinstalls them. The NMS sees the rollback and does not migrate the host again by itself for the same release; `POST /api/easycore/migration/start` migrates it again when you are ready, and an NMS release that moves the EasyCore pins retries it. To keep the host on stock for good, set `CORE_STACK=legacy` in `.env`.

Roll back this way rather than with the Kamailio Source Build page's rollback, which is refused on an EasyCore host whenever its snapshot predates the migration: it would put back a Kamailio the EasyCore IMS configuration cannot run.

### Migrating by hand

The automatic migration drives `backup-restore/easycore/auto-migrate.sh`, which runs these steps; they can also be run one at a time, as root, from the repository directory:

```bash
EC=backup-restore/easycore
D=/var/backups/open5gs-nms/easycore-$(date +%Y%m%d-%H%M%S)

# 1. Build everything while the network keeps running (no outage).
bash $EC/build-core.sh --stage /opt/easycore-stage/core
bash $EC/smoke-stage.sh /opt/easycore-stage/core        # runs the staged NFs in isolation
bash $EC/kamailio/build-kamailio.sh --stage /opt/easycore-stage/kamailio   # only if IMS is installed
bash $EC/build-pyhss.sh --stage /opt/easycore-stage/pyhss                  # only if IMS is installed
bash $EC/build-epdg.sh --stage /opt/easycore-stage/epdg                    # only if VoWiFi is installed

# 2. Back up and check the host is healthy before anything stops.
bash $EC/migrate-host.sh backup   $D
bash $EC/migrate-host.sh baseline $D/baseline.txt
bash $EC/migrate-host.sh preflight

# 3. Cutover (the outage window).
bash $EC/migrate-host.sh stop-stack
bash $EC/migrate-host.sh core-install /opt/easycore-stage/core $D
bash $EC/migrate-host.sh host-tuning  $D
bash $EC/migrate-host.sh start-core
bash $EC/migrate-host.sh verify-core                   # all 17 NFs active, by name
bash $EC/migrate-host.sh kamailio-install /opt/easycore-stage/kamailio $D   # if IMS
bash $EC/migrate-host.sh pyhss-install    /opt/easycore-stage/pyhss         # if IMS
bash $EC/install-stage.sh install /opt/easycore-stage/epdg $D/epdg          # if VoWiFi
bash $EC/migrate-host.sh write-stack $D                # marks the host easycore — last

# 4. Remove the stock packages and leftovers (no restarts).
bash $EC/migrate-host.sh remove-stock $D
```

Between steps 3 and 4, press **Configure** on the IMS page and on the VoWiFi page (if those modules are installed); with the host marked EasyCore, Configure writes the EasyCore configuration from your saved settings. `POST /api/easycore/deploy-ims` and `POST /api/easycore/deploy-vowifi` do the same from a script.

Each subcommand prints `==STEP:<name>==` markers, and is either idempotent or refuses to run twice.

## Settings only EasyCore has

On an EasyCore host the configuration editors show these extra settings; on a legacy host they are hidden.

| Network function | Setting | What it does |
|---|---|---|
| UPF | Dataplane performance | Socket or native backend, worker threads and CPU pinning, receive/transmit batch sizes, socket buffers, N6 steering |
| SGW-U | Dataplane performance | Socket buffers |
| SMF | S2b (ePDG) peers | Replace a session when another ePDG claims it, clean up when an ePDG restarts, path-failure hold time, echo interval |
| SMF, SGW-C, MME | TS 23.007 restart counter | Advertise a GTP-C restart counter, so peers notice a restart and clean up stale sessions |
| PCF | Reservation priorities | Map each MPS reservation priority to an ARP priority level |
| MME | Combined attach without an SGs peer | Accept the combined attach, or answer EPS-only (cause #18) when no SMS-over-SGs/CSFB is deployed |
| MME | T3396 | Back-off a UE must wait after a session-management rejection |
| AMF | NAS timers | T3502, T3512 and the T3513–T3570 retransmission timers |

Each one takes effect when the network function restarts, which Apply does. The **Metrics** page also lists metrics endpoints for NRF, SCP, AUSF, UDM, UDR, NSSF, BSF, SGW-C and SGW-U, which EasyCore exposes and the stock core does not.

EasyCore refuses to start on some invalid values — an unknown dataplane setting, a worker count that doesn't match the CPU list, a timer that isn't a whole number of seconds. **Validate** checks the edits on screen for these, and **Apply** refuses an edit that would introduce one, writing nothing and restarting nothing.

## Backups and restores across stacks

A full backup records which stack made it, and the restore dialog says when a backup comes from the other one. Restoring works in both directions:

- **Stock backup onto an EasyCore host:** EasyCore reads the stock configuration as it is.
- **EasyCore backup onto a stock host:** the stock core ignores EasyCore-only settings, logging a warning for each, so those settings do not take effect.

After a restore, IMS and VoWiFi are re-configured for the host's own stack, not the stack the backup came from.
