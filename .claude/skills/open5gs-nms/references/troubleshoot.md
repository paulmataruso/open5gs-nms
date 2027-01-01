# Health checks and troubleshooting

Start with `sudo scripts/health-check.sh`, then narrow down. Read logs before
acting; state the evidence before restarting anything on a live core.

## After an unplanned restart / power loss

| Symptom | Cause | Fix |
|---|---|---|
| udr, pcf, hss, pcrf stopped, `Result=success`, nothing in `failed` | Open5GS exits 0 when MongoDB is not up yet, so `Restart=on-failure` never retries | The Mongo boot gate (`open5gs-mongo-ready.service` + `Restart=always` drop-ins) recovers it; confirm they exist, then start the four NFs |
| Many 5GC NFs crash-looping at boot | NF could not resolve its own advertise FQDN (BIND not up) | DNS boot gate; check `dig @127.0.0.1` for the 5gc zone, then `systemctl reset-failed` + start |
| 13/17 "active" | Looks fine, is not | Always list NFs by name |

## Attach / data / calls

- **UE will not attach**: MME/AMF log first. Silence across amf/ausf/udm with
  noise in mme.log means the radio only offers 4G. Check the PLMN the radio
  broadcasts against `mme.yaml`, and that the subscriber exists (IMSI width!).
- **Attach ok, no data (4G)**: SMF log for Gy `5030`/USER_UNKNOWN → no OCS
  product for the subscriber (assign a charging plan / default offer).
  Gx to PCRF: `grep STATE_OPEN /var/log/open5gs/smf.log`.
- **IMS registers, calls fail**: S-CSCF Ro CCR failures (stale `ims_charging.so`/
  `cdp.so` pair), P-CSCF restarted recently (UE IPsec SAs gone:
  `ip xfrm state` empty while `ulpcscf` says registered — the UE must
  re-register), a template token left literal (`grep -n "__[A-Z_]*__"` in the
  deployed cfg).
- **One-way audio through Asterisk**: check the negotiated codec on the wire
  (PT numbers both directions), not the config.
- **SIP trace empty**: `kamcmd siptrace.status`; HEP version; capture mode.

## Network

- OSPF: `vtysh -c "show ip ospf neighbor"`, `show ip ospf database`,
  `show ip route`; a `NetworkMask mismatch` in the FRR log refuses adjacency.
  Many `inactive` routes can be the import route-map working as intended.
- Kernel route for a radio prefix must have one clean nexthop with a `via`.
- nginx single-file bind mounts pin an inode (nginx itself now mounts a
  directory); recreate a container after editing any single-file mount.

## MongoDB

- Container: `docker exec mongodb mongo --quiet open5gs --eval 'db.subscribers.count()'`.
- MariaDB (IMS) `max_connections` is 300 on purpose; watch `Threads_connected`.

## Logs

- Core: `/var/log/open5gs/<nf>.log` (EasyCore paths read `../src/src/...`).
- Backend: `docker compose logs --since 10m backend`.
- Kamailio: `journalctl -u kamailio-pcscf|icscf|scscf`.
- Disk: NF logs rotate via logrotate with `copytruncate` — truncate, never `rm`
  a log a daemon holds open.

## End-to-end test with simulated RAN

When a testbed VM with UERANSIM / srsRAN / a SWu emulator exists, prove a host
with real signalling rather than status pages:

- 5G: UE registers and gets both PDU sessions (internet + ims); `ping` and a
  sizeable HTTPS download through the UE's tun interface (`curl -k` if the
  container has no CA bundle; resolve names outside the container — curl in a
  container resolves through Docker, not the UE session).
- 4G: attach, data, then the subscriber's OCS bucket shows usage
  (`GET /api/charging-plans/<id>/usage`) — that proves Gy.
- IMS: IMS-AKA REGISTER (401 → 200) over IPsec, then a call to the PSTN echo
  test (500) with RTP; Call History records it. The SIP trace store
  (`nms_sip_trace`, or the SIP Tracing tab) shows every hop when a call fails.
- VoWiFi: IKEv2/EAP-AKA to the ePDG returns an IMS address, DNS and P-CSCF.
- Registration rejected with cause 62 right after Security Mode = slice
  (S-NSSAI) mismatch between UE/subscriber and AMF/NSSF.
- Point simulators at the host under test without changing the testbed's
  network; restore the testbed's default target and stop every simulator after.

More playbooks: `docs/troubleshooting.md`.
