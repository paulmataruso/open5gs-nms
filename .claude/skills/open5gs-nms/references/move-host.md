# Move a deployment to a new host

Two shapes. Ask which one the operator wants.

| Shape | Use when | Categories |
|---|---|---|
| **Subscribers only** (recommended for a clean rebuild) | The new host gets its own addresses and is configured fresh; only the subscriber base carries over | `subscribers` (+ `suci-keys` if 5G SUCI concealment is used) |
| **Full clone** | The new host takes over the old one's identity and addresses | all 12 |

A full restore **never re-addresses anything**: `l3-network`, `core-configs`,
`optional-modules`, `secgw-pki` and `dns` bring the SOURCE host's addresses live.
Restoring those onto a host that should keep its own addresses, while the old
host is still up, creates duplicate addresses and OSPF conflicts. Stop and ask.

Categories: subscribers, core-configs, suci-keys, secgw-pki, optional-modules,
l3-network, dns, genieacs, auth, ui-modules, ocs-data, radio-backups.
`subscribers` is a mongodump of the whole `open5gs` database, so it also brings
charging plans, subscriber groups, TWAMP targets/history, SAS data and users.

## Steps

1. **Deploy the new host first** (`references/deploy.md`), on the **same PLMN**
   as the subscribers (`AUTOCONFIG_MCC/MNC`). A subscriber base restored onto a
   host on another PLMN cannot attach. If the host is already up on the wrong
   PLMN, migrate it first (`references/change.md`).
2. **Back up the source** through the NMS (never a hand-rolled mongodump):
   ```bash
   NMS_URL=http://127.0.0.1:3001 scripts/nms-api.py GET /api/backup/full/download --out /root/backups/
   ```
   The archive holds subscriber keys: keep it mode 600 and off shared storage.
3. **Fingerprint the subscribers on the source** so the result can be proven
   identical. Use the same tool on both hosts — the legacy `mongo` shell and
   `mongosh` serialise differently:
   ```bash
   mongoexport --quiet --db open5gs --collection subscribers --jsonFormat=canonical \
     | python3 -c 'import sys,json,hashlib
   for l in sys.stdin:
       d=json.loads(l); d.pop("_id",None); d.pop("__v",None)
       print(d.get("imsi"), hashlib.md5(json.dumps(d,sort_keys=True).encode()).hexdigest())' | sort
   ```
4. **Upload and restore on the target** (via nginx :8888 or the backend :3001):
   ```bash
   NMS_URL=http://<new>:8888 scripts/nms-api.py POST /api/backup/full/upload --upload <archive>
   NMS_URL=http://<new>:8888 scripts/nms-api.py POST /api/backup/full/restore \
     '{"uploadId":"<id>","categories":["subscribers","suci-keys"],"freshHostBootstrap":false,"presentModules":[]}'
   NMS_URL=http://<new>:8888 scripts/nms-api.py GET /api/backup/full/restore/status
   ```
   `freshHostBootstrap: true` also installs every module the backup had
   (`presentModules` from the upload's inspection) — only for a full clone.
   A subscribers-only restore pushes the subscribers into every configured
   module (PyHSS, OsmoHLR, VectorCore MMSC, OCS) and re-provisions the charging
   plans' OCS offers; check each step in the restore status.
5. **Verify**:
   - Fingerprints on the target match the source exactly.
   - SUCI keys: `md5sum /etc/open5gs/hnet/*` matches (never print the keys).
   - `GET /api/charging-plans/<id>/usage` shows a bucket for every subscriber
     (without it 4G data fails Gy with 5030).
   - IMS / SMS sync counts equal the subscribers that have an MSISDN.
   - `health-check.sh` passes.
6. **Leave the old host alone** until the operator decides the cutover.

## Cutover later (if the new host must take over radios)

Radios point at the old host's S1/N2/SecGW addresses. Either reprovision radios
(GenieACS) to the new addresses, or move the service addresses — both are
operator decisions with a RAN outage; plan them explicitly.
