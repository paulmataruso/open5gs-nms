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

Updating open5gs-nms (`git pull && docker compose build && docker compose up -d`) **never changes the core**. A legacy host stays on stock Open5GS until you migrate it.

### Migrating a host to EasyCore

The migration stops the core, IMS and VoWiFi for one window. On the test host the 17 core NFs were down for under two minutes, and IMS and VoWiFi were back within about six; every attached UE re-attaches afterwards. It does not touch FRR, BIND's configuration, MongoDB, nginx or the Security Gateway. Every step backs up what it replaces, and the whole migration can be rolled back.

Run as root on the host, from the repository directory:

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
```

Then press **Configure** on the IMS page and on the VoWiFi page (if those modules are installed). With the host now marked EasyCore, Configure writes the EasyCore configuration from your saved settings. `POST /api/easycore/deploy-ims` and `POST /api/easycore/deploy-vowifi` do the same from a script.

Each subcommand prints `==STEP:<name>==` markers, and is either idempotent or refuses to run twice.

### Rolling back

```bash
bash backup-restore/easycore/migrate-host.sh rollback $D
```

This restores the stock binaries, configuration, Kamailio, pyHSS and ePDG from `$D` and removes `stack.json`. Roll back this way rather than with the Kamailio Source Build page's rollback, which is refused on an EasyCore host whenever its snapshot predates the migration: it would put back a Kamailio the EasyCore IMS configuration cannot run.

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
