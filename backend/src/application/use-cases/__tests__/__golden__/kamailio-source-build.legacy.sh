#!/bin/bash
set -e
export DEBIAN_FRONTEND=noninteractive

# Heartbeat: clone/configure/compile phases can go quiet for minutes at a time, which reads
# as "stuck" from a live log viewer even though it's working — same shape as
# frr-source-build.ts's own heartbeat.
start_heartbeat() {
  ( while true; do sleep 15; echo "... still working (${SECONDS}s in this phase)"; done ) &
  echo $! > /tmp/kamailio-source-build-heartbeat.pid
}
stop_heartbeat() {
  if [ -f /tmp/kamailio-source-build-heartbeat.pid ]; then
    kill "$(cat /tmp/kamailio-source-build-heartbeat.pid)" 2>/dev/null || true
    rm -f /tmp/kamailio-source-build-heartbeat.pid
  fi
}
# A bare set -e death (e.g. an apt dependency conflict) otherwise leaves no terminal
# sentinel at all — a log watcher polling for ==STEP:done== or a literal ERROR: line would
# wait forever on a process that's already gone. Captures the real exit code before
# stop_heartbeat can touch $?, and only emits the failure sentinel for a genuine nonzero
# exit (a normal/expected exit already logs its own ==STEP:done== earlier and hits this
# trap with $?=0).
trap 'ec=$?; stop_heartbeat; if [ "$ec" -ne 0 ]; then echo "==STEP:script_failed=="; echo "(exited $ec)"; fi' EXIT

echo "==STEP:preparing=="
avail_kb=$(df -Pk /opt | tail -1 | awk '{print $4}')
if [ "$avail_kb" -lt 3000000 ]; then
  echo "ERROR: less than ~3GB free under /opt (have: ${avail_kb}KB) — aborting before a long build fills the disk."
  exit 1
fi
apt-get update -qq
apt-get install -y build-essential \
  dpkg-dev \
  bison \
  flex \
  pkg-config \
  libxml2-dev \
  libmnl-dev \
  libsctp-dev \
  uuid-dev \
  libjansson-dev \
  libssl-dev \
  libpcre2-dev \
  libunistring-dev \
  libcurl4-openssl-dev \
  libjson-c-dev

echo "==STEP:building_kamailio=="
mkdir -p /opt/kamailio-6-build
cd /opt/kamailio-6-build
rm -rf kamailio-src
start_heartbeat
git clone --branch 6.0.8 --depth 1 https://github.com/kamailio/kamailio.git kamailio-src
stop_heartbeat
cd kamailio-src

echo "==STEP:patching=="
# Same 4 real behavioral fixes kamailio-ims-modules-build.ts already applies against the
# 5.8.8 apt package (ipsec_create()'s unconditional NULL-security_temp hard-fail, the
# via-URI reg_state fallback lookup, and the 5 Diameter Ro/Gy AVP-format fixes) — a fresh
# vanilla 6.0.8 compile would otherwise silently lack all of them, which is exactly what
# caused a real live regression this project hit (see CMD_C_PATCH_KAMAILIO6's own comment,
# kamailio-ims-modules-build.ts): 4G calling broke after this build's first use until these
# were re-applied by hand. CMD_C_PATCH_KAMAILIO6 (not CMD_C_PATCH) is used deliberately —
# see its own comment for why the stock CMD_C_PATCH's 4th hunk must NOT be ported here
# (upstream Kamailio already contains that fix as of 6.0.8; forcing it via fuzzy-patch
# produces a real duplicate-assignment line, confirmed live 2026-09-29). All 4 patches
# below were verified live 2026-09-29 with a real `patch --fuzz=0` dry-run AND a real
# sequential apply against a freshly cloned, unmodified 6.0.8 checkout before
# being wired in here.
IPSEC_C=src/modules/ims_ipsec_pcscf/cmd.c
REGISTRAR_C=src/modules/ims_registrar_pcscf/save.c
CCR_C=src/modules/ims_charging/ccr.c
IMS_RO_C=src/modules/ims_charging/ims_ro.c

if grep -q "NMS patch, confirmed live 2026-09-12 against a real iOS UE" "$IPSEC_C"; then
  echo "  ok    $IPSEC_C (already patched)"
else
  cat > /tmp/cmd.c.patch <<'PATCHEOF'
--- a/src/modules/ims_ipsec_pcscf/cmd.c
+++ b/src/modules/ims_ipsec_pcscf/cmd.c
@@ -841,13 +841,23 @@
 		goto cleanup;
 	}
 
-	// Get security parameters
-	if(pcontact->security_temp == NULL) {
-		LM_ERR("No security parameters found in contact\n");
-		goto cleanup;
-	}
-
-	if(pcontact->security_temp->type != SECURITY_IPSEC) {
+	// NMS patch, confirmed live 2026-09-12 against a real iOS UE: this used
+	// to hard-fail here unconditionally whenever security_temp was NULL --
+	// but that's the normal, expected state for a contact record keyed by a
+	// UE's newly-negotiated protected port on its very first successful
+	// registration (as opposed to a later refresh): the 401 challenge's own
+	// ipsec_create() call populated security_temp on a DIFFERENT contact
+	// record (keyed by the UE's original, unprotected port), and nothing
+	// ever links the two. The "re-registration" branch below already
+	// doesn't actually need security_temp -- it derives everything from
+	// req_sec_params (parsed fresh from the current REGISTER request) and
+	// only *optionally* touches security_temp for old_s, already guarded by
+	// a NULL check. So: stop hard-failing here: only fail where
+	// security_temp is actually dereferenced without a request-derived
+	// fallback available, exactly at that point below instead of
+	// pre-emptively here.
+	if(pcontact->security_temp != NULL
+			&& pcontact->security_temp->type != SECURITY_IPSEC) {
 		LM_ERR("Unsupported security type: %d\n",
 				pcontact->security_temp->type);
 		goto cleanup;
@@ -868,7 +878,8 @@
 
 	// Update contacts only for initial registration, for re-registration the existing contacts shouldn't be updated.
 	if(ci.via_port == SIP_PORT
-			|| (pcontact->security_temp->data.ipsec->port_ps == 0
+			|| (pcontact->security_temp != NULL
+					&& pcontact->security_temp->data.ipsec->port_ps == 0
 					&& pcontact->security_temp->data.ipsec->port_pc == 0)) {
 		LM_DBG("Registration for contact with AOR [%.*s], VIA [%d://%.*s:%d], "
 			   "received_host [%d://%.*s:%d]\n",
@@ -876,10 +887,20 @@
 				ci.via_host.s, ci.via_port, ci.received_proto,
 				ci.received_host.len, ci.received_host.s, ci.received_port);
 
-		if(req_sec_params == NULL)
+		if(req_sec_params == NULL) {
+			// NMS patch: previously an unconditional (and, per the removed
+			// check above, now possibly NULL) dereference -- guard it
+			// explicitly instead of relying on the check that used to sit
+			// above this whole if/else.
+			if(pcontact->security_temp == NULL) {
+				LM_ERR("No security parameters found in contact or "
+					   "request\n");
+				goto cleanup;
+			}
 			s = pcontact->security_temp->data.ipsec;
-		else
+		} else {
 			s = req_sec_params->data.ipsec;
+		}
 	} else {
 		LM_DBG("RE-Registration for contact with AOR [%.*s], VIA "
 			   "[%d://%.*s:%d], received_host [%d://%.*s:%d]\n",

PATCHEOF
  patch -p1 --forward --batch < /tmp/cmd.c.patch
  grep -q "NMS patch, confirmed live 2026-09-12 against a real iOS UE" "$IPSEC_C" || { echo "ERROR: $IPSEC_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $IPSEC_C"
fi

# Same file as CMD_C_PATCH_KAMAILIO6 above (ims_ipsec_pcscf/cmd.c), applied second —
# disjoint regions (ipsec_create() vs ipsec_forward()/add_security_verify_header()),
# verified live 2026-10-01 to apply cleanly in this exact sequential order against this
# exact source tree. Full rationale in SECVERIFY_C_PATCH's own comment
# (kamailio-ims-modules-build.ts).
if grep -q "IPSEC_FORWARD_ADD_SECVERIFY" "$IPSEC_C"; then
  echo "  ok    $IPSEC_C (already patched for sec-agree)"
else
  cat > /tmp/secverify.c.patch <<'PATCHEOF'
--- a/src/modules/ims_ipsec_pcscf/cmd.c
+++ b/src/modules/ims_ipsec_pcscf/cmd.c
@@ -100,6 +100,21 @@
 #define IPSEC_FORWARD_USEVIA (1 << 8)
 /* if set - try TCP if corresponding UDP socket is not found */
 #define IPSEC_FORWARD_TRYTCP (1 << 9)
+/* NMS patch, confirmed live 2026-10-01: if set - add Require/Security-Verify
+ * sec-agree headers (RFC 3329) to a request being forwarded into a UE's
+ * IPsec tunnel. Upstream only ever adds these on a REGISTER 200 OK reply
+ * (see the existing block in ipsec_forward() below) -- never on an INVITE,
+ * in either direction. A real device (confirmed: a Google Pixel 7 running a
+ * 2026-09 Android build) was found live to require sec-agree confirmation
+ * on every call-establishing INVITE too, not just REGISTER -- it silently
+ * rejects (480, no ring, matching a real "no mobile network" dialer error)
+ * an otherwise completely valid INVITE delivered correctly over its own
+ * already-established IPsec SA, purely because this confirmation is
+ * missing. Scoped to its own opt-in flag bit so it only applies where
+ * explicitly requested (route[MT]'s initial-request ipsec_forward() call)
+ * -- REGISTER processing, MO-direction forwarding, and in-dialog MT
+ * requests are all unaffected. */
+#define IPSEC_FORWARD_ADD_SECVERIFY (1 << 10)

 /* if set - delete unused tunnels before every registration */
 #define IPSEC_CREATE_DELETE_UNUSED_TUNNELS 0x01
@@ -809,6 +824,50 @@
 	return 0;
 }

+// NMS patch, confirmed live 2026-10-01: same parameter syntax as
+// add_security_server_header() above (3GPP TS 24.229 / RFC 3329 -- the two
+// headers share an identical grammar, just at different protocol phases),
+// used to confirm the already-negotiated IPsec SA on a request being
+// forwarded into it, gated behind IPSEC_FORWARD_ADD_SECVERIFY. See that
+// flag's own comment for the full rationale.
+int add_security_verify_header(struct sip_msg *m, ipsec_t *s)
+{
+	str *sec_header = NULL;
+	if((sec_header = pkg_malloc(sizeof(str))) == NULL) {
+		LM_ERR("Error allocating pkg memory for security-verify header\n");
+		return -1;
+	}
+	memset(sec_header, 0, sizeof(str));
+
+	char sec_hdr_buf[1024];
+	memset(sec_hdr_buf, 0, sizeof(sec_hdr_buf));
+	sec_header->len = snprintf(sec_hdr_buf, sizeof(sec_hdr_buf) - 1,
+			"Security-Verify: "
+			"ipsec-3gpp;q=0.1;prot=esp;mod=trans;spi-c=%d;spi-s=%d;port-c=%d;"
+			"port-s=%"
+			"d;alg=%.*s;ealg=%.*s\r\n",
+			s->spi_pc, s->spi_ps, s->port_pc, s->port_ps, s->r_alg.len,
+			s->r_alg.s, s->r_ealg.len, s->r_ealg.s);
+
+	if((sec_header->s = pkg_malloc(sec_header->len)) == NULL) {
+		LM_ERR("Error allocating pkg memory for security-verify payload\n");
+		pkg_free(sec_header);
+		return -1;
+	}
+	memcpy(sec_header->s, sec_hdr_buf, sec_header->len);
+
+	if(cscf_add_header(m, sec_header, HDR_OTHER_T) != 1) {
+		LM_ERR("Error adding security-verify header to request!\n");
+		pkg_free(sec_header->s);
+		pkg_free(sec_header);
+		return -1;
+	}
+
+	pkg_free(sec_header);
+
+	return 0;
+}
+
 int ipsec_create(struct sip_msg *m, udomain_t *d, int _cflags)
 {
 	pcontact_t *pcontact = NULL;
@@ -1260,6 +1319,25 @@

 	ret = IPSEC_CMD_SUCCESS; // all good, return SUCCESS

+	// NMS patch, confirmed live 2026-10-01: see IPSEC_FORWARD_ADD_SECVERIFY's
+	// own comment for the full rationale. Placed before the sibling
+	// REGISTER-200-OK block below (mirrors its own error-handling shape --
+	// a failure here still reports the already-set SUCCESS, same as that
+	// block already does) so a request that needs it gets it regardless of
+	// anything that block does, and vice versa; the two conditions
+	// (SIP_REQUEST here, SIP_REPLY there) are mutually exclusive on the
+	// very first line of this function, so they can never both fire for
+	// the same message.
+	if(m->first_line.type == SIP_REQUEST
+			&& (_cflags & IPSEC_FORWARD_ADD_SECVERIFY)) {
+		if(add_require_secagree_header(m) != 0) {
+			goto cleanup;
+		}
+		if(add_security_verify_header(m, s) != 0) {
+			goto cleanup;
+		}
+	}
+
 	if(m->first_line.type == SIP_REPLY
 			&& m->first_line.u.reply.statuscode == 200
 			&& req->first_line.u.request.method_value == METHOD_REGISTER) {

PATCHEOF
  patch -p1 --forward --batch < /tmp/secverify.c.patch
  grep -q "IPSEC_FORWARD_ADD_SECVERIFY" "$IPSEC_C" || { echo "ERROR: $IPSEC_C sec-agree patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $IPSEC_C (sec-agree on MT INVITE)"
fi

if grep -q "same fallback shape as" "$REGISTRAR_C"; then
  echo "  ok    $REGISTRAR_C (already patched)"
else
  cat > /tmp/save.c.patch <<'PATCHEOF'
--- a/src/modules/ims_registrar_pcscf/save.c
+++ b/src/modules/ims_registrar_pcscf/save.c
@@ -254,19 +254,38 @@
 				}
 
 				ul.lock_udomain(_d, &puri.host, port, puri.proto);
-				if(ul.get_pcontact(_d, &ci, &pcontact, 0)
-						!= 0) { //need to insert new contact
-					if((expires - local_time_now)
-							<= 0) { //remove contact - de-register
-						LM_DBG("This is a de-registration for contact <%.*s> "
-							   "but contact is not in usrloc - ignore\n",
-								c->uri.len, c->uri.s);
+				if(ul.get_pcontact(_d, &ci, &pcontact, 0) != 0) {
+					/* Not found via received-port match: the real received
+					 * port can differ from the pending contact's (recorded
+					 * before IPsec was established, eg on the initial
+					 * unprotected REGISTER) once the authenticated REGISTER
+					 * arrives over the newly-established protected tunnel on
+					 * a different port. Retry matching on the Contact URI
+					 * itself (via_host/via_port), which stays stable across
+					 * that port change - same fallback shape as
+					 * getContactP()'s is_registered_fallback2ip. */
+					int found_via_fallback;
+					ci.searchflag = SEARCH_NORMAL;
+					found_via_fallback =
+							(ul.get_pcontact(_d, &ci, &pcontact, 0) == 0);
+					ci.searchflag = SEARCH_RECEIVED;
+					if(!found_via_fallback) { //need to insert new contact
+						if((expires - local_time_now)
+								<= 0) { //remove contact - de-register
+							LM_DBG("This is a de-registration for contact <%.*s> "
+								   "but contact is not in usrloc - ignore\n",
+									c->uri.len, c->uri.s);
+							goto next_contact;
+						}
+						LM_DBG("We don't add contact from the 200OK that did not "
+							   "go through us (ie, not present in explicit "
+							   "REGISTER that went through us\n");
 						goto next_contact;
 					}
-					LM_DBG("We don't add contact from the 200OK that did not "
-						   "go through us (ie, not present in explicit "
-						   "REGISTER that went through us\n");
-				} else { //contact already exists - update
+					LM_DBG("contact found via via-based fallback search "
+						   "(received port changed since pending REGISTER)\n");
+				}
+				{ //contact already exists - update
 					LM_DBG("contact already exists and is in state (%d) : "
 						   "[%s]\n",
 							pcontact->reg_state,

PATCHEOF
  patch -p1 --forward --batch < /tmp/save.c.patch
  grep -q "same fallback shape as" "$REGISTRAR_C" || { echo "ERROR: $REGISTRAR_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $REGISTRAR_C"
fi

if grep -q "NMS patch, confirmed live 2026-09-17 against a real SigScale OCS" "$CCR_C"; then
  echo "  ok    $CCR_C (already patched)"
else
  cat > /tmp/ccr.c.patch <<'PATCHEOF'
--- a/src/modules/ims_charging/ccr.c
+++ b/src/modules/ims_charging/ccr.c
@@ -277,11 +277,32 @@ AAAMessage *Ro_write_CCR_avps(AAAMessage *ccr, Ro_CCR_t *x)
 			goto error;
 	}
 
-	if(!cdp_avp->base.add_Accounting_Record_Type(
-			   &(ccr->avpList), x->acct_record_type))
-		goto error;
-	if(!cdp_avp->base.add_Accounting_Record_Number(
-			   &(ccr->avpList), x->acct_record_number))
+	/* NMS patch, confirmed live 2026-09-17 against a real SigScale OCS: this
+	 * used to unconditionally add Accounting-Record-Type/Number to every
+	 * CCR. Those two AVPs belong to the Diameter Base Accounting
+	 * application (RFC 6733 section 9), not Credit-Control (RFC 4006) -- a
+	 * real CCR has no defined slot for them. OCS's own diameter stack
+	 * (Erlang/OTP, strict dictionary-based decoding) rejected every CCR
+	 * outright with "DIAMETER AVP unsupported" (result 5001) once Ro was
+	 * actually exercised for the first time in this deployment's history --
+	 * a real freeDiameter-based peer may silently tolerate/ignore them, but
+	 * OCS does not. Removed rather than left conditional: nothing in this
+	 * module's own CCR construction is a real Diameter Accounting message,
+	 * so these never belonged here regardless of peer.
+	 */
+
+	/* NMS patch, confirmed live 2026-09-17: RFC 4006 section 3.1 requires a
+	 * standalone top-level Auth-Application-Id AVP on every CCR -- this
+	 * module only ever added one NESTED inside Vendor-Specific-Application-Id
+	 * (see Ro_add_vendor_specific_appid() in ims_ro.c), never a top-level
+	 * one. OCS's own diameter stack flagged the missing top-level AVP
+	 * explicitly (result 5005, DIAMETER_MISSING_AVP). IMS_Ro is the same
+	 * Application-Id constant Ro_new_ccr() already passes to
+	 * AAACreateRequest() and Ro_add_vendor_specific_appid() already uses for
+	 * the nested copy -- reusing it here rather than a separate magic number
+	 * keeps both copies guaranteed identical.
+	 */
+	if(!cdp_avp->base.add_Auth_Application_Id(&(ccr->avpList), IMS_Ro))
 		goto error;
 
 	if(x->user_name)

PATCHEOF
  patch -p1 --forward --batch < /tmp/ccr.c.patch
  grep -q "NMS patch, confirmed live 2026-09-17 against a real SigScale OCS" "$CCR_C" || { echo "ERROR: $CCR_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $CCR_C"
fi

if grep -q "this deployment's own" "$IMS_RO_C"; then
  echo "  ok    $IMS_RO_C (already patched)"
else
  cat > /tmp/ims_ro.c.patch <<'PATCHEOF'
--- a/src/modules/ims_charging/ims_ro.c
+++ b/src/modules/ims_charging/ims_ro.c
@@ -158,6 +158,39 @@ static void format_subscription_id(
 			subscription_id->s += 1;
 			subscription_id->len -= 1;
 		}
+	} else if(strncasecmp(subscription_id->s, "sip:", 4) == 0) {
+		/* NMS patch, confirmed live 2026-09-17: this deployment's own
+		 * P-Asserted-Identity is a sip:<msisdn>@domain URI, not a tel: URI
+		 * -- the stock code fell through to the generic Subscription_Type_
+		 * IMPU (SIP-URI) branch below unconditionally, but OCS's own
+		 * subscriber lookup (subscriber_id/3) only checks MSISDN/IMSI
+		 * Subscription-Id types by default, and this deployment's OCS
+		 * subscriber records are keyed by bare MSISDN, not a full SIP URI
+		 * string -- every CCR was rejected DIAMETER_USER_UNKNOWN (5030)
+		 * even for a correctly-provisioned subscriber. If the SIP URI's
+		 * user part is purely digits (the normal shape for a real phone
+		 * number, as opposed to a named/alphanumeric SIP identity), treat
+		 * it the same way a tel: URI already is -- extract just the digits
+		 * and mark it MSISDN type. Anything that doesn't look like a phone
+		 * number falls through to the original default unchanged.
+		 */
+		str user = {subscription_id->s + 4, subscription_id->len - 4};
+		char *at = memchr(user.s, '@', user.len);
+		int userlen = at ? (int)(at - user.s) : user.len;
+		int i, all_digits = userlen > 0;
+		for(i = 0; i < userlen; i++) {
+			if(user.s[i] < '0' || user.s[i] > '9') {
+				all_digits = 0;
+				break;
+			}
+		}
+		if(all_digits) {
+			*subscription_id_type = Subscription_Type_MSISDN;
+			subscription_id->s = user.s;
+			subscription_id->len = userlen;
+		} else {
+			*subscription_id_type = Subscription_Type_IMPU;
+		}
 	} else {
 		*subscription_id_type =
 				Subscription_Type_IMPU; //default is END_USER_SIP_URI
@@ -806,10 +839,13 @@ void send_ccr_interim(
 	if(!(ccr = Ro_new_ccr(auth, ro_ccr_data)))
 		goto error;
 
-	if(!Ro_add_vendor_specific_appid(
-			   ccr, IMS_vendor_id_3GPP, IMS_Ro, 0 /*acct id*/)) {
-		LM_ERR("Problem adding Vendor specific ID\n");
-	}
+	/* NMS patch, confirmed live 2026-09-17: Vendor-Specific-Application-Id
+	 * has no defined slot in RFC 4006's CCR command (it belongs to CER/CEA
+	 * capability negotiation, already completed once the peer connection is
+	 * open) -- OCS's own diameter stack rejected every CCR carrying it with
+	 * "DIAMETER AVP unsupported" (result 5001). See Ro_write_CCR_avps()'s
+	 * own patch comment (ccr.c) for the two sibling AVPs fixed the same way.
+	 */
 	ro_session->hop_by_hop += 1;
 	if(!Ro_add_cc_request(ccr, RO_CC_INTERIM, ro_session->hop_by_hop)) {
 		LM_ERR("Problem adding CC-Request data\n");
@@ -1131,9 +1167,9 @@ void send_ccr_stop_with_param(
 
 	LM_DBG("Created new CCR\n");
 
-	if(!Ro_add_vendor_specific_appid(ccr, IMS_vendor_id_3GPP, IMS_Ro, 0)) {
-		LM_ERR("Problem adding Vendor specific ID\n");
-	}
+	/* NMS patch, confirmed live 2026-09-17 -- see the sibling call site
+	 * above and Ro_write_CCR_avps()'s own patch comment (ccr.c).
+	 */
 
 	ro_session->hop_by_hop += 1;
 	if(!Ro_add_cc_request(ccr, RO_CC_STOP, ro_session->hop_by_hop)) {
@@ -1449,10 +1485,9 @@ int Ro_Send_CCR(struct sip_msg *msg, struct dlg_cell *dlg, int dir,
 	if(!(ccr = Ro_new_ccr(cc_acc_session, ro_ccr_data)))
 		goto error;
 
-	if(!Ro_add_vendor_specific_appid(ccr, IMS_vendor_id_3GPP, IMS_Ro, 0)) {
-		LM_ERR("Problem adding Vendor specific ID\n");
-		goto error;
-	}
+	/* NMS patch, confirmed live 2026-09-17 -- see the sibling call sites
+	 * above and Ro_write_CCR_avps()'s own patch comment (ccr.c).
+	 */

 	if(!Ro_add_cc_request(ccr, cc_event_type, cc_event_number)) {
 		LM_ERR("Problem adding CC-Request data\n");

PATCHEOF
  patch -p1 --forward --batch < /tmp/ims_ro.c.patch
  grep -q "this deployment's own" "$IMS_RO_C" || { echo "ERROR: $IMS_RO_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $IMS_RO_C"
fi

# Real bug found live 2026-10-01, a direct side effect of CCR_C_PATCH above (not a
# separate regression): removing Accounting-Record-Type/Number from every CCR — correct,
# since OCS's strict decoder rejects them — left cdp's own generic "cc_acc" session state
# machine (acctstatemachine.c) with no way to tell a CCR-Initial/Update/Terminate apart,
# since it reads that exact AVP to decide. Fix re-derives the same signal from
# CC-Request-Type (a real, always-present RFC 4006 AVP) as a fallback that only engages
# when Accounting-Record-Type is absent entirely. Full rationale in
# CDP_COMMON_C_PATCH's/CDP_ACCTSM_C_PATCH's own comments (kamailio-ims-modules-build.ts).
CDP_COMMON_C=src/modules/cdp/common.c
CDP_ACCTSM_C=src/modules/cdp/acctstatemachine.c

if grep -q "NMS patch 2026-10-01" "$CDP_COMMON_C"; then
  echo "  ok    $CDP_COMMON_C (already patched)"
else
  cat > /tmp/cdp_common.c.patch <<'PATCHEOF'
--- a/src/modules/cdp/common.c
+++ b/src/modules/cdp/common.c
@@ -18,6 +18,28 @@ int get_accounting_record_type(AAAMessage *msg)
 	return -1;
 }

+/**
+ * NMS patch 2026-10-01: a pure Credit-Control (RFC 4006) client has no
+ * Accounting-Record-Type AVP at all -- that AVP belongs to Diameter Base
+ * Accounting (RFC 6733 section 9), not Credit-Control, and a strict peer
+ * can reject a CCR that carries it. get_accounting_record_type() then
+ * always returns -1 for such a client, which is exactly what
+ * cc_acc_client_stateful_sm_process() (acctstatemachine.c) otherwise reads
+ * as "unknown/malformed request". CC-Request-Type (AVP 416) is the
+ * Credit-Control-native equivalent -- RFC 4006 section 8.3 requires it on
+ * every CCR -- so this is a read-only lookup callers can use as a fallback
+ * signal for the same "what kind of request is this" question, without
+ * touching the existing Accounting-Record-Type check at all.
+ */
+int get_cc_request_type(AAAMessage *msg)
+{
+	AAA_AVP *avp = AAAFindMatchingAVP(msg, 0, AVP_CC_Request_Type, 0, 0);
+	if(avp && avp->data.len == 4) {
+		return get_4bytes(avp->data.s);
+	}
+	return -1;
+}
+
 int get_result_code(AAAMessage *msg)
 {
 	AAA_AVP *avp, *avp2;
--- a/src/modules/cdp/common.h
+++ b/src/modules/cdp/common.h
@@ -14,6 +14,7 @@

 int get_result_code(AAAMessage *msg);
 int get_accounting_record_type(AAAMessage *msg);
+int get_cc_request_type(AAAMessage *msg);


 #endif /* COMMON_H_ */

PATCHEOF
  patch -p1 --forward --batch < /tmp/cdp_common.c.patch
  grep -q "NMS patch 2026-10-01" "$CDP_COMMON_C" || { echo "ERROR: $CDP_COMMON_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $CDP_COMMON_C (+ common.h)"
fi

if grep -q "NMS patch 2026-10-01" "$CDP_ACCTSM_C"; then
  echo "  ok    $CDP_ACCTSM_C (already patched)"
else
  cat > /tmp/cdp_acctsm.c.patch <<'PATCHEOF'
--- a/src/modules/cdp/acctstatemachine.c
+++ b/src/modules/cdp/acctstatemachine.c
@@ -126,6 +126,24 @@ int cc_acc_client_stateful_sm_process(
 				case ACC_CC_EV_SEND_REQ: //were sending a message - CCR
 					//assert this is an initial request. we can't move from IDLE with anything else
 					record_type = get_accounting_record_type(msg);
+					if(record_type == -1) {
+						/* NMS patch 2026-10-01: no Accounting-Record-Type AVP
+						 * at all on this CCR (a pure Credit-Control client
+						 * that never sends Diameter Base Accounting AVPs --
+						 * see get_cc_request_type()'s own comment in
+						 * common.c). Re-derive the same "is this a START"
+						 * signal from CC-Request-Type instead, mapped onto
+						 * the Accounting-Record-Type numbering the switch
+						 * below already understands, so every existing case
+						 * runs completely unchanged. Only engages when the
+						 * AVP this code was originally written for is
+						 * missing entirely -- a message that HAS the AVP but
+						 * with some other unrecognized value still falls
+						 * through to the original error below, unchanged. */
+						if(get_cc_request_type(msg)
+								== AVP_CC_Request_Type_Initial_Request)
+							record_type = 2 /*START RECORD*/;
+					}
 					switch(record_type) {
 						case 2 /*START RECORD*/:
 							LM_DBG("sending CCR START record on session\n");
@@ -152,6 +170,22 @@ int cc_acc_client_stateful_sm_process(
 				case ACC_CC_EV_SEND_REQ: //were sending a message - CCR
 					//make sure it is either an update or a termination.
 					record_type = get_accounting_record_type(msg);
+					if(record_type == -1) {
+						/* NMS patch 2026-10-01: see the matching fallback in
+						 * the ACC_CC_ST_IDLE/ACC_CC_EV_SEND_REQ case above
+						 * for the full rationale. Same mapping, covering the
+						 * Update and Termination requests sent from OPEN. */
+						switch(get_cc_request_type(msg)) {
+							case AVP_CC_Request_Type_Update_Request:
+								record_type = 3 /*UPDATE RECORD*/;
+								break;
+							case AVP_CC_Request_Type_Termination_Request:
+								record_type = 4 /*TERMINATE RECORD*/;
+								break;
+							default:
+								break;
+						}
+					}
 					switch(record_type) {
 						case 3 /*UPDATE RECORD*/:
 							LM_DBG("sending CCR UPDATE record on session\n");
@@ -247,8 +281,11 @@ int cc_acc_client_stateful_sm_process(
 			 * In this event you would incorrectly ignore the CCR-T
 			 * Solution is to change state to change state to ACC_CC_ST_PENDING_T if CCR-T is sent while in this state  */
 			if(event == ACC_CC_EV_SEND_REQ && msg
-					&& get_accounting_record_type(msg)
-							   == 4 /*TERMINATE RECORD*/) {
+					&& (get_accounting_record_type(msg) == 4 /*TERMINATE RECORD*/
+							/* NMS patch 2026-10-01: same Accounting-Record-Type-
+							 * absent fallback as the IDLE/OPEN cases above. */
+							|| get_cc_request_type(msg)
+									   == AVP_CC_Request_Type_Termination_Request)) {
 				LM_ERR("Received CCR-T while in state ACC_CC_ST_PENDING_U, "
 					   "just going to change to ACC_CC_ST_PENDING_T\n");
 				s->u.cc_acc.state = ACC_CC_ST_PENDING_T;

PATCHEOF
  patch -p1 --forward --batch < /tmp/cdp_acctsm.c.patch
  grep -q "NMS patch 2026-10-01" "$CDP_ACCTSM_C" || { echo "ERROR: $CDP_ACCTSM_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $CDP_ACCTSM_C"
fi

# The cdp process-slot fix. Previously lived only as an inline sed in
# ims-controller.ts's Install step, so a source build replaced cdp.so with an
# unpatched one and silently dropped it (confirmed live 2026-10-03) — see
# CDP_MOD_C_PATCH's own comment. Applied here so the pipeline that builds
# cdp.so is also the one that keeps every cdp patch on it.
CDP_MOD_C=src/modules/cdp/cdp_mod.c

if grep -q "NMS patch: cdp process slot" "$CDP_MOD_C"; then
  echo "  ok    $CDP_MOD_C (already patched)"
else
  cat > /tmp/cdp_mod.c.patch <<'PATCHEOF'
--- a/src/modules/cdp/cdp_mod.c
+++ b/src/modules/cdp/cdp_mod.c
@@ -258,8 +258,12 @@
 	}
 #endif
 
-	register_procs(2 + config->workers + 2 * config->peers_cnt);
-	cfg_register_child(2 + config->workers + 2 * config->peers_cnt);
+	/* NMS patch: cdp process slot -- cdp forks a third fixed process (the
+	 * timer) beyond the two counted here, so the stock count is one short and
+	 * the timer dies with "Process limit exceeded", taking Cx/Rx Diameter with
+	 * it under load. */
+	register_procs(3 + config->workers + 2 * config->peers_cnt);
+	cfg_register_child(3 + config->workers + 2 * config->peers_cnt);
 	return 0;
 }
 

PATCHEOF
  patch -p1 --forward --batch < /tmp/cdp_mod.c.patch
  grep -q "NMS patch: cdp process slot" "$CDP_MOD_C" || { echo "ERROR: $CDP_MOD_C patch marker missing after apply — upstream source may have changed, review manually."; exit 1; }
  echo "  PATCH $CDP_MOD_C"
fi

echo "Selected modules: auth cdp cdp_avp cfg_rpc corex ctl db_cluster db_mysql debugger dispatcher htable http_client ims_dialog ims_ipsec_pcscf ims_qos ims_registrar_pcscf ims_usrloc_pcscf jansson jsonrpcs kex maxfwd nathelper path pike pua pv registrar rr rtimer rtpengine sanity sctp sdpops siptrace siputils sl sqlops statistics textops textopsx tls tm tmx uac usrloc uuid websocket xhttp xlog xmlrpc acc enum ims_auth ims_charging ims_isc ims_registrar_scscf ims_usrloc_scscf presence ims_icscf dialplan json pua_reginfo smsops utils"
make include_modules="auth cdp cdp_avp cfg_rpc corex ctl db_cluster db_mysql debugger dispatcher htable http_client ims_dialog ims_ipsec_pcscf ims_qos ims_registrar_pcscf ims_usrloc_pcscf jansson jsonrpcs kex maxfwd nathelper path pike pua pv registrar rr rtimer rtpengine sanity sctp sdpops siptrace siputils sl sqlops statistics textops textopsx tls tm tmx uac usrloc uuid websocket xhttp xlog xmlrpc acc enum ims_auth ims_charging ims_isc ims_registrar_scscf ims_usrloc_scscf presence ims_icscf dialplan json pua_reginfo smsops utils" cfg

# Dry-run sanity check before spending minutes on the real compile: print-modules shows
# exactly what would be included/excluded for this include_modules= selection — confirms
# every module we actually need really resolved to something buildable, not a typo'd name
# that Kamailio's own module resolution silently dropped.
make print-modules > /tmp/kamailio-print-modules.log 2>&1 || true
for m in auth cdp cdp_avp cfg_rpc corex ctl db_cluster db_mysql debugger dispatcher htable http_client ims_dialog ims_ipsec_pcscf ims_qos ims_registrar_pcscf ims_usrloc_pcscf jansson jsonrpcs kex maxfwd nathelper path pike pua pv registrar rr rtimer rtpengine sanity sctp sdpops siptrace siputils sl sqlops statistics textops textopsx tls tm tmx uac usrloc uuid websocket xhttp xlog xmlrpc acc enum ims_auth ims_charging ims_isc ims_registrar_scscf ims_usrloc_scscf presence ims_icscf dialplan json pua_reginfo smsops utils; do
  if ! grep -q "\b$m\b" /tmp/kamailio-print-modules.log; then
    echo "ERROR: module '$m' does not appear in 'make print-modules' output — likely a bad module name. See /tmp/kamailio-print-modules.log."
    exit 1
  fi
done
echo "print-modules sanity check passed — all 64 required modules resolved."

start_heartbeat
make all
stop_heartbeat

# Confirm the new http_client.so was actually produced before going any further — the
# module carrying the real fix this build exists for (http_client_request_v2pk(), which
# doesn't exist before 6.0 — see this file's own top comment for why nghttp2 itself turned
# out not to be the mechanism).
NEW_HTTP_CLIENT_SO="$(find . -path '*/modules/http_client/http_client.so' | head -1)"
test -n "$NEW_HTTP_CLIENT_SO" && test -f "$NEW_HTTP_CLIENT_SO" || { echo "ERROR: build did not produce http_client.so."; exit 1; }
echo "http_client.so built: $NEW_HTTP_CLIENT_SO"

# ─── Everything above this line is isolated in the build directory — none of the 4 ───
# ─── live Kamailio services (pcscf/scscf/icscf/smsc) have been touched at all.     ───

echo "==STEP:swapping=="

# Never stop a Kamailio/Asterisk instance carrying live traffic — same standing project
# convention as every other Kamailio/Asterisk restart this session (S-CSCF's own real-time
# dialog count via kamcmd, plus both Asterisk instances' own "core show channels count",
# the exact mechanism call-stats-monitor.ts/asterisk-stats-monitor.ts already use live).
# The build itself (clone+compile, above) can run for a long time before reaching this
# point, so the check has to happen HERE, right before the stop — not just once back when
# the build was originally requested. Bounded retry (20 x 30s = up to 10 minutes) rather
# than an infinite wait or an immediate give-up: real calls are typically short, and a
# failed check after a successful multi-minute compile shouldn't throw the compiled build
# away — it just means the swap needs a manual retry once calls clear.
check_active_calls() {
  local total=0
  if [ -S /run/kamailio_scscf/kamailio_ctl ]; then
    local dlg
    dlg=$(kamcmd -s /run/kamailio_scscf/kamailio_ctl stats.get_statistics dialog_ng: 2>/dev/null | grep -oP 'dialog_ng:active\s*=\s*\K\d+' || echo 0)
    total=$((total + ${dlg:-0}))
  fi
  if [ -S /run/asterisk/asterisk.ctl ]; then
    local pstn
    pstn=$(asterisk -rx "core show channels count" 2>/dev/null | grep -oP '^\K\d+(?= active calls?)' || echo 0)
    total=$((total + ${pstn:-0}))
  fi
  if [ -S /run/asterisk-2g/asterisk.ctl ]; then
    local a2g
    a2g=$(asterisk -C /etc/asterisk-2g/asterisk.conf -rx "core show channels count" 2>/dev/null | grep -oP '^\K\d+(?= active calls?)' || echo 0)
    total=$((total + ${a2g:-0}))
  fi
  echo "$total"
}

attempt=1
while true; do
  active=$(check_active_calls)
  if [ "$active" -eq 0 ]; then
    echo "No active calls (attempt $attempt) — proceeding with swap."
    break
  fi
  if [ "$attempt" -ge 20 ]; then
    echo "ERROR: $active active call(s)/dialog(s) still present after 20 checks (~10 minutes) — aborting swap. Live Kamailio/Asterisk services were NOT touched. The compiled build is preserved in /opt/kamailio-6-build/kamailio-src for a manual retry once calls have cleared."
    exit 1
  fi
  echo "$active active call(s)/dialog(s) present — waiting 30s before recheck (attempt $attempt/20)..."
  attempt=$((attempt + 1))
  sleep 30
done

SNAPSHOT_DIR="/etc/open5gs-nms/kamailio-source-build-snapshots/GOLDEN"
mkdir -p "$SNAPSHOT_DIR"
if [ -f "/usr/sbin/kamailio" ]; then cp -a "/usr/sbin/kamailio" "$SNAPSHOT_DIR/kamailio-bin"; fi
if [ -d "/usr/lib/x86_64-linux-gnu/kamailio/modules" ]; then cp -a "/usr/lib/x86_64-linux-gnu/kamailio/modules" "$SNAPSHOT_DIR/modules-dir"; fi
dpkg-query -W -f='${Version}\n' kamailio kamailio-ims-modules kamailio-extra-modules kamailio-json-modules kamailio-mysql-modules kamailio-presence-modules kamailio-sctp-modules kamailio-tls-modules kamailio-utils-modules 2>/dev/null > "$SNAPSHOT_DIR/apt-versions.txt" || true
touch "$SNAPSHOT_DIR/.snapshot-complete"
echo "snapshot written: $SNAPSHOT_DIR"

# Zero active calls confirmed by the caller (ims-controller.ts) immediately before this
# script is invoked — same discipline as every other restart this project makes to a
# live-traffic service. Stop all 4 before installing new binaries/modules so nothing is
# left running against a half-swapped module directory.
systemctl stop kamailio-pcscf kamailio-scscf kamailio-icscf kamailio-smsc || true

make install prefix=/usr LIBDIR=lib/x86_64-linux-gnu
echo "installed: /usr/sbin/kamailio"
echo "installed: /usr/lib/x86_64-linux-gnu/kamailio/modules"

echo "==STEP:starting_services=="
systemctl daemon-reload
for svc in kamailio-pcscf kamailio-scscf kamailio-icscf kamailio-smsc; do
  systemctl start "$svc"
done
sleep 3

echo "==STEP:verifying=="
/usr/sbin/kamailio -V | head -1
for svc in kamailio-pcscf kamailio-scscf kamailio-icscf kamailio-smsc; do
  systemctl is-active "$svc"
done

echo "==STEP:done=="
