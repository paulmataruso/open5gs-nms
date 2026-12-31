# EasyCore Kamailio: patch matrix

What `build-kamailio.sh` builds, and why each patch is or is not in it.

## Base

- **Kamailio 6.0.8**: tag commit `73c93991e3`, the same tree as the legacy NMS build.
- **Four P-CSCF modules from Kamailio master** `d19465636a`: `ims_ipsec_pcscf`, `ims_usrloc_pcscf`, `ims_registrar_pcscf` and `ims_qos`.
  - The copies are vendored in `upstream/` from EasyIMS `64348807b9`.
  - Their `.c` and `.h` files replace 6.0.8's, all four together, because they share structures.
  - `ims_qos_npn` also uses those structures. It is not rebuilt, and it must not be loaded.
- **`pcscf_location` changes from table version 7 to version 10.** The master `ims_usrloc_pcscf` needs version 10, so the table must be recreated from `mysql/ims_usrloc_pcscf-create.sql` (in the stage) before a P-CSCF on this build starts. UEs then register again.

## Patch rules

- `patches/series` sets the order.
- Every patch is dry-run, then applied at `--fuzz=0`. The build stops on the first one that does not apply.
- The order is EasyIMS 0001-0046, then the NMS patches.

## EasyIMS patches (`patches/easyims/`, from EasyIMS `64348807b9`)

Status values used below:

- **kept**: applies unchanged.
- **kept, re-diffed**: same change, new context for 6.0.8. The patch header says so.

EasyIMS has no patches numbered 0036-0039.

| Patch | Fix | Applies to 6.0.8 as shipped? | Status | Why |
|---|---|---|---|---|
| 0001 | `ims_qos`: Min-Requested-Bandwidth AVP codes for the master module | yes | kept | The master `ims_qos` needs them. |
| 0002 | `ims_registrar_pcscf`: `get_body_str()` for the master module | yes | kept | The master `ims_registrar_pcscf` needs it. |
| 0003 | `ims_auth`: no digest values, HA1, XRES or CK in the log | yes | kept | Secrets stay out of the log. |
| 0004 | `auth`: no HA1 in the log | at `--fuzz=2` only | kept, re-diffed | 6.0.8 added an HA1 length check below the hunk. The change itself is unchanged. |
| 0005 | `cdp`: peer socket race (upstream `7cfedf9223`) | yes | kept | The CER went to the wrong descriptor on a few CSCF starts in 1000. |
| 0006 | `nghttp2`: serve cleartext h2c | yes | kept | The PCF sends N5 notifications over `http://`. |
| 0007 | `nghttp2`: no default 204 after a reply | yes | kept | Upstream fix. |
| 0008 | `nghttp2`: reject a second or out-of-context reply | yes | kept | Upstream fix. Before it, such a reply crashed or corrupted the stream. |
| 0009 | `ims_ipsec_pcscf`: read the whole flags value | yes | kept | The flags were read through a `char *`. |
| 0010 | `ims_registrar_scscf`: the S-CSCF's own URI as the reg-event SUBSCRIBE Contact | yes | kept | In-dialog SUBSCRIBEs looped through the I-CSCF. |
| 0011 | `ims_registrar_scscf`: RPC `regscscf.deactivate_impu` | yes | kept | The EasyIMS templates and tools use it. |
| 0012 | `ims_usrloc_scscf`: keep the AS include-register flags in stored profiles | yes | kept | Without it, the flags are lost after an S-CSCF restart. |
| 0013 | `ims_usrloc_scscf`: database connection for RPC processes | yes | kept | Without it, RPC write-through fails. |
| 0014 | `ims_dialog`: release the `dlg_get()` reference | yes | kept | Dialogs leaked. |
| 0015 | `ims_registrar_scscf`: a timed-out reg-event NOTIFY no longer crashes | yes | kept | SIGSEGV on `FAKED_REPLY`. |
| 0016 | `ims_registrar_scscf`: no IMPU hash slot left locked (every later REGISTER got 504) | no: 4 of 5 hunks fail | kept, re-diffed | See the note below the table. |
| 0017 | `ims_registrar_scscf`: RTR follows its Reason-Code | yes | kept | The NOTIFY now says how the binding ended. |
| 0018 | `ims_usrloc_scscf`: `preload_udomain()` no longer frees a result from a failed query | yes | kept | Every child crashed at start. |
| 0019 | `ims_qos`: no Rx STR at shutdown | yes | kept | Crash on stop with a call up. |
| 0020 | `ims_qos`: `signalling_lost` statistic | yes | kept | Observability. |
| 0021 | `ims_registrar_scscf`: RTR notifies the whole implicit set | yes | kept | Without it, the P-CSCF kept a de-registered UE. |
| 0022 | `ims_charging`: six upstream fixes after 6.0.5 | no: `ccr.c` already contains its hunks | kept, re-diffed | The `ccr.c` section is dropped; it is `128af38513` and `b8da6efa25`, already in 6.0.8. `dialog.c`, `ims_ro.c`, `ims_ro.h`, `ro_session_hash.c` and `ro_timer.c` are unchanged. |
| 0023 | `ims_charging`: `custom_user_avp` both directions, `imsi:` identity | yes | kept | — |
| 0024 | `ims_charging`: `Ro_CCR(..., "fwd", ...)` | yes | kept | — |
| 0025 | `ims_charging`: `ccfh_midcall` (failed CCR-Update policy) | only after 0022 | kept | Failed only because 0022 was not applied. It applies cleanly on the re-diffed 0022. |
| 0026 | `ims_charging`: `outofcredit` warning route | only after 0022/0025 | kept | Same reason as 0025. |
| 0027 | `ims_dialog`: `dlg_set_timeout()` | yes | kept | — |
| 0028 | `ims_charging` + `cdp`: RFC 4006 CCR shape (no Accounting-Record-Type/-Number, no VSAI, top-level Auth-Application-Id 4, CC-Request-Type state machine, any-vendor routing) | yes | kept | Same fix as NMS `CCR_C_PATCH` + `IMS_RO_C_PATCH` hunks 2-4 + `CDP_COMMON_C_PATCH`/`CDP_ACCTSM_C_PATCH`, for the same SigScale OCS. See the NMS table below. |
| 0029 | `ims_usrloc_pcscf`: `contact-removed` event route | yes | kept | The templates use it (`UE_ACCESS_FORGET`). |
| 0030 | `ims_qos`: `access-change` event route | yes | kept | — |
| 0031 | `ims_qos`: Rx registration session end de-registers the UE's contacts | yes | kept | Without it, the wrong contact was de-registered. |
| 0032 | `ims_charging`: a failed CCR-Initial ends the Ro session | yes | kept | — |
| 0033 | `ims_qos`: the Rx registration session follows the registering contact | yes | kept | — |
| 0034 | `ims_usrloc_pcscf`: `registered_contacts` counts registered contacts | yes | kept | — |
| 0035 | `ims_usrloc_scscf`: registered/unregistered IMPUs by state | yes | kept | — |
| 0040 | `ims_charging`: charging records (`record_file`) | only after 0022/0025/0026 | kept | Same reason as 0025. |
| 0041 | `ims_registrar_scscf`: lost re-registration gets 503 + Retry-After instead of 500 | yes | kept | — |
| 0042 | `ims_usrloc_scscf`: expiry reference given back | yes | kept | Contacts leaked. |
| 0043 | `ims_qos`: release the dialog of a failed AAR | yes | kept | Dialogs leaked. |
| 0044 | `ims_icscf`: Destination-Realm of an additional home domain | yes | kept | Unset `cxdx_home_realms` keeps the old behaviour. |
| 0045 | `ims_auth`: same, for MAR | yes | kept | Same as 0044. |
| 0046 | `ims_registrar_scscf`: same, for SAR | yes | kept | Same as 0044. |

### Patch 0016

- **Already in 6.0.8.** Upstream partly fixed the same function. 6.0.8 releases the slot before each `goto error` and already releases `pi`'s slot on the sos path. So the permanent lock leak, the 504-for-everyone symptom, is gone in 6.0.8.
- **What the re-diff keeps:**
  - A contact that is already gone is skipped (`continue`) instead of failing the whole REGISTER with 500. This applies in all three loops.
  - The q-value error path no longer releases the slot a second time.

## NMS patches (legacy build: `kamailio-ims-modules-build.ts` constants; EasyCore build: `patches/nms/`)

| Patch | Bug it fixed | Applies on top? | Status | Why |
|---|---|---|---|---|
| `SAVE_C_PATCH` | `ims_registrar_pcscf` `update_contacts()` missed the pending contact when the 200 OK came over the new tunnel's port, so `reg_state` stayed 0 | yes (offset 4) | kept | See the note below the table. |
| `CDP_COMMON_C_PATCH` | `get_cc_request_type()` for a CCR without Accounting-Record-Type | yes | kept | Redundant after 0028, but harmless. See the note below the table. |
| `CDP_ACCTSM_C_PATCH` | `cdp`'s cc_acc state machine stayed IDLE without Accounting-Record-Type, so mid-call CCR-Updates never fired | yes | kept | Redundant after 0028, but harmless. See the note below the table. |
| `CDP_MOD_C_PATCH` | `cdp` process-slot fix | yes | kept | Not addressed by EasyIMS. |
| `CMD_C_PATCH_KAMAILIO6` | `ipsec_create()` hard-failed when `security_temp` was NULL on the contact keyed by the UE's new protected port (iOS) | no: the function was rewritten | **dropped: superseded** | The master `ims_ipsec_pcscf` (`3a6d0181ce`, `cc2d733d92`, `2e5ff09367`) has a real tunnel life cycle; see the note below the table. **Re-test registration on the iPhone.** |
| `SECVERIFY_C_PATCH` | Security-Verify on MT INVITE (`IPSEC_FORWARD_ADD_SECVERIFY`) | no: 1 of 3 hunks fails | **dropped** | Disproven as the cause of the Pixel 480: deployed 2026-10-02/03, byte-identical 480 (PROJECT_STATE.md §12). The EasyCore templates drop the define (migration plan). |
| `CCR_C_PATCH` | Bug 2: Accounting-Record-Type/-Number removed. Bug 3: top-level Auth-Application-Id added. | no: 0028 already changed `ccr.c` | **dropped: superseded by EasyIMS 0028** | 0028 removes both AVPs and adds Auth-Application-Id 4 (M bit) after Destination-Realm. |
| `IMS_RO_C_PATCH` hunks 2-4 | Bug 4: VSAI removed from CCR-Initial, -Update and -Termination | no | **dropped: superseded by EasyIMS 0028** | 0028 removes all three call sites. |
| `IMS_RO_C_PATCH` hunk 1 | Bug 5: a `sip:<digits>@domain` identity is sent as END_USER_E164, not END_USER_SIP_URI (OCS answered 5030) | no (context moved by 0023) | **re-ported as `nms/IMS_RO_SIP_MSISDN.patch`** | Nothing in EasyIMS covers it: 0023 handles `imsi:` only, and EasyIMS's templates do not set `custom_user_avp` for `ims_charging`. The OCS here is keyed by bare MSISDN. |
| (bug 1, config side) | Duplicate Origin-Host/-Realm in the CCR (5009) | — | config | Fixed by leaving `ims_charging`'s `origin_host`/`origin_realm` modparams unset. The EasyIMS reference `kamailio_scscf.cfg` does the same. No code patch was ever involved. |

### `SAVE_C_PATCH`

- The master `ims_ipsec_pcscf` makes this case rarer: `save_pending()` creates the protected-port contact itself.
- The fallback only runs when the primary received-port lookup misses. In that case the promotion was otherwise silently skipped.

### `CDP_COMMON_C_PATCH` and `CDP_ACCTSM_C_PATCH`

- After 0028, `get_accounting_record_type()` itself falls back to CC-Request-Type. So these branches are now dead code.
- They are kept so `cdp.so` still exports `get_cc_request_type`, which the patch fingerprint (`kamailio-patch-fingerprints.ts`) probes.

### `CMD_C_PATCH_KAMAILIO6`

- In 6.0.8, `ipsec_create()` hard-failed when `security_temp` was NULL on the contact keyed by the UE's new protected port.
- The master module no longer hard-fails while a registered tunnel exists (`!est` guard).
- Its registration branch is `!est && !pend`, with no port-5060 condition.
- The protected-port contact gets the offer explicitly through `save_pending()`, `take_over_offer()` and `promote_offer()`: "A UE that moves to a new client port with the offer ... registers over it from a contact of its own". That is the exact case the NMS patch worked around.

## Not in the build

- **`rtpping`**: does not exist in 6.0.8, and the EasyCore templates exclude `WITH_RTPPING`.
- **`kamailio_tas` / MMTel**: excluded from the EasyCore templates.
