# S10 inter-MME mobility — parked for evaluation

Status: **not evaluated, not installed.** Written 2026-11-30 so the work can be
picked up later without re-deriving where everything is.

## What it is

Stock Open5GS has no S10 interface: an MME cannot hand a UE to another MME, so
two cores cannot share a RAN as a pool. A community contributor (`cecrevier`)
has written one, plus an operator control channel that lets the NMS move a UE
from one MME to another on request.

There are two separate pieces, stacked:

| Piece | What it adds | Size |
|---|---|---|
| S10 mobility | S10 identification and inter-MME TAU, S1 handover between MMEs with the SGW retained, SGW relocation, release of bearers the target RAN refuses, routing by full global eNB ID | 15 commits, ~11,900 lines, 100 files |
| MME operator socket | A private Unix socket (`/run/open5gs-mme-operator/control.sock`) taking JSON `capabilities`, `peer-check` and `rebalance` requests. `rebalance` releases one UE's S1 connection with a load-balancing-TAU cause so the eNodeB re-selects an MME from its pool; it does not force a target | 1 commit on top, 618 lines, 16 files |

Neither is in upstream Open5GS, and neither is on this deployment's MME.

## Where it is

| Thing | Location |
|---|---|
| S10 branch (our copy) | `paulmataruso/open5gs`, branch `cecrevier/s10-sgw-relocation`, at `a3a45a35` |
| Operator branch (our copy) | `paulmataruso/open5gs`, branch `cecrevier/mme-operator-rebalance`, at `e691fcd0` |
| Operator change alone | https://github.com/paulmataruso/open5gs/compare/cecrevier/s10-sgw-relocation...cecrevier/mme-operator-rebalance |
| Upstream PR for S10 | `open5gs/open5gs` #5019 — open, unmerged, last updated 2026-11-16 |
| Contributor's PR for the operator socket | `cecrevier/open5gs` #2 — open |
| Their own design and setup docs | `docs/s10-design.md`, `docs/s10-configuration.md` on the S10 branch |
| Their two-MME test configs | `configs/s10-{source,target}.yaml.in`, `configs/s10-sgw-{source,target}.yaml.in` |
| Base it was written against | upstream `main` at `5cb35ead` (2026-11-09) |

The branches in our fork are pinned copies. If the contributor keeps working,
theirs will move and ours will not; re-fetch before evaluating.

## What the NMS already has

- **Inter-MME neighbour configuration** (community PR #41, merged as #94): the
  MME editor can write `mme.gtpc.client.mme` peers. `MmeMobilitySupportUseCase`
  greps the installed and the running MME binary for three marker strings and
  refuses to write peers to a build that lacks S10. On a stock MME this reports
  `unsupported`, which is correct.
- **High Availability page** (community PR #44): reads eNodeB, UE and PDN
  inventory from the MME/SMF metrics APIs, which works against a stock MME
  today. Relocation is refused unless the operator socket answers.
- **`backend/tools/install-mme-operator.py`** (from PR #44): a manual installer.
  Nothing in the NMS calls it. `--build` compiles into `/opt/open5gs-ha` and
  leaves the running MME alone; `--activate` writes a systemd drop-in that
  points `open5gs-mmed` at the new binary and restarts the MME, rolling back if
  the socket does not answer within 30 seconds.

## What is known and what is not

Known:
- The code exists and is substantial, with its own docs and test configs.
- The contributor reports the Open5GS unit targets compile and pass.

Not known:
- Whether a real handover between two MMEs completes. The contributor's own
  PR says two-core relocation "has not been qualified".
- What the Open5GS maintainer thinks of #5019. The review thread and CI result
  have not been read.
- Whether it still applies to current upstream, or to the Open5GS version this
  deployment runs.
- Anything about the C itself. Nobody here has read it.

## What to test

Do all of this on throwaway VMs. Never on the live core: `--activate` swaps the
MME binary and restarts it.

1. **Read the upstream review first.** If the maintainer has found a design
   problem in #5019, that changes whether the rest is worth doing.
2. **Build.** Both branches, clean Ubuntu 24.04, `meson test --suite unit`.
   Confirm the three marker strings in `MME_MOBILITY_MARKERS` are in the binary.
3. **Regression on one core.** Run the patched MME as a normal single MME:
   attach, detach, TAU, paging, VoLTE call, SMS. It must behave exactly like
   stock when no peers are configured.
4. **Two cores, one RAN.** Two VMs, each a full EPC, distinct GUMMEIs (different
   `mme_code`), S10 peers configured both ways, one eNodeB with S1 to both MMEs.
   srsRAN can do the eNodeB side; a real eNodeB needs MME-pool support.
5. **Idle mobility.** UE attached on MME A performs a TAU toward MME B. Check
   B fetches the context over S10, the UE keeps its IP, and A drops the context.
6. **Connected handover.** S1 handover between eNodeBs homed on different MMEs,
   with traffic running. Count lost packets. Repeat with SGW relocation.
7. **Failure cases.** Target MME down, target RAN refuses a bearer, S10 peer
   unreachable mid-handover, HSS unreachable. The UE must end up either cleanly
   on the source or cleanly on the target, never stranded on both.
8. **Security.** Confirm NAS/AS security context survives the move (one of the
   commits is specifically about this) and the UE is not forced to
   re-authenticate in a way that drops the bearer.
9. **Operator socket.** Socket permissions and who can connect; malformed and
   oversized requests; `rebalance` on a UE with a voice bearer (claimed to be
   refused); then an NMS-driven relocation end to end from the High
   Availability page.
10. **Charging and IMS.** Gy/Ro sessions on SigScale OCS and an IMS registration
    across a relocation. The NMS docs say this does not replicate IMS state;
    find out what actually happens to a registered handset.

## How to get it into open5gs-nms

The NMS side is mostly already there. What is missing is a way to put the
patched MME on a host, and that should follow the pattern the project already
uses for FRR, Kamailio and rtpengine source builds rather than the manual
script.

1. **Pin the source.** Build from `paulmataruso/open5gs` at a fixed commit, the
   same way `SASBENCH_CONTEXT` pins SASBench. Never from a branch name.
2. **Add a source-build module** modelled on `kamailio-source-build.ts`:
   streamed build log, snapshot of the stock binary before anything is swapped,
   a marker check on the built artifact (the three strings above, plus the
   operator marker `S1 release and load-balancing TAU requested`), and its own
   nginx long-timeout location (CLAUDE.md pattern #5).
3. **Activation stays a separate, explicit step** behind a confirmation that
   says the MME will restart and every attached UE will re-attach. Reuse the
   drop-in approach from `install-mme-operator.py`; it already rolls back.
4. **Gate it behind an env flag**, default off, like every other module that
   touches an always-on core NF (`ENABLE_OCS_MODULE`, `ENABLE_GSM_MODULE`).
5. **Backup/restore and staleness.** Add the drop-in and the build prefix to
   the backup set, and teach the stale-module check that a host can be on the
   stock or the patched MME.
6. **Then** the existing neighbour editor and High Availability page work
   unchanged, because both already detect the capability rather than assume it.

If upstream merges #5019, steps 1-2 collapse to "upgrade Open5GS" for the S10
half, and only the operator socket still needs a patched build.
