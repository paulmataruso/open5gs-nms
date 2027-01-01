#!/bin/bash
# Host-side steps of the legacy -> EasyCore stack migration, run by hand in
# the order docs/easycore.md gives. Every subcommand is idempotent or refuses
# to run twice, and prints ==STEP:<name>== markers.
#
#   migrate-host.sh backup        <dir>             configs, units, DBs, trees
#   migrate-host.sh baseline      <file>            health snapshot to compare against
#   migrate-host.sh preflight                       refuse to start on an unhealthy host
#   migrate-host.sh stop-stack                      stop IMS, VoWiFi, then the 17 NFs
#   migrate-host.sh core-install  <stage> <dir>     swap the core files (NFs stopped)
#   migrate-host.sh host-tuning   <dir>             dbg_msg_dumps, SCTP sysctl, needrestart
#   migrate-host.sh start-core                      NRF, SCP, then the other 15
#   migrate-host.sh verify-core                     all 17 active by name
#   migrate-host.sh kamailio-install <stage> <dir>  swap Kamailio (CSCFs stopped), pcscf_location v10
#   migrate-host.sh pyhss-install <stage>           swap /opt/pyhss for the 2.0.2 stage
#   migrate-host.sh xfrm-count    <epdg-ip>         kernel SAs NOT belonging to the ePDG
#   migrate-host.sh write-stack   [backup-dir]      mark the host easycore (stack.json), last step
#   migrate-host.sh remove-stock  <dir>             unregister the stock Open5GS packages, sweep leftovers
#   migrate-host.sh sweep-stock   <dir>             only the leftover sweep (remove-stock runs it)
#   migrate-host.sh rollback      <dir>             undo everything this script did
#
# What it never touches: FRR (never restarted), BIND config, MongoDB
# (container or host mongod alike), nginx, SecGW/strongSwan.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
NFS="nrf scp amf smf upf ausf udm udr pcf nssf bsf mme hss pcrf sgwc sgwu sepp"
# NRF first, SCP next (everything else registers through them).
START_ORDER="nrf scp $(echo "$NFS" | sed 's/\bnrf\b//; s/\bscp\b//')"
IMS_UNITS="kamailio-pcscf kamailio-icscf kamailio-scscf kamailio-smsc pyhss-api pyhss-diameter pyhss-hss pyhss-metrics"
VOWIFI_UNITS="vowifi-vectorcore-epdg vowifi-vectorcore-aaa"
FD_CONFS="/etc/freeDiameter/hss.conf /etc/freeDiameter/mme.conf /etc/freeDiameter/pcrf.conf /etc/freeDiameter/smf.conf"
SYSCTL_FILE=/etc/sysctl.d/90-open5gs-nms-easycore.conf
NEEDRESTART_FILE=/etc/needrestart/conf.d/90-open5gs-nms.conf

# EC_ROOT relocates the leftover sweep (sweep-stock) under a scratch root, for
# tests. Nothing else honours it.
EC_ROOT=${EC_ROOT:-}
LIBDIR=/usr/lib/x86_64-linux-gnu
# Where a diverted stock file lands if dpkg ever installs one again. NOT
# "<path>.distrib" beside the original: ldconfig treats libogscore.so.2.8.0.distrib
# in the library directory as a newer libogscore.so.2 and points the SONAME
# link at it, so a reinstalled stock package silently put its libraries under
# the EasyCore binaries (and restarted every NF onto the mix).
DIVERT_ROOT=/var/lib/open5gs-nms/dpkg-diverted
# Keeps apt from installing the stock packages again after remove-stock.
APT_PIN=/etc/apt/preferences.d/90-open5gs-nms-easycore
divert_to() { echo "$DIVERT_ROOT$1"; }
divert_add() { # divert_add <abs path>
	install -d -m 0755 "$(dirname "$(divert_to "$1")")"
	dpkg-divert --quiet --local --no-rename --divert "$(divert_to "$1")" --add "$1"
}

step() { echo "==STEP:$1=="; }
die() { echo "ERROR: $*" >&2; exit 1; }
unit_exists() { systemctl cat "$1.service" >/dev/null 2>&1; }
svc() { echo "open5gs-${1}d"; }
stack_is_easycore() {
	grep -qE '"stack"[[:space:]]*:[[:space:]]*"easycore"' "$EC_ROOT/etc/open5gs-nms/stack.json" 2>/dev/null
}
# Every path the EasyCore core install owns, absolute, one per line: what
# core-install recorded in <dir>/core, else the staged FILES list. Nothing the
# cleanup below does may ever touch one of these.
protected_list() {
	local dir=$1
	if [ -f "$dir/core/replaced.list" ] || [ -f "$dir/core/added" ]; then
		cat "$dir/core/replaced.list" "$dir/core/added" 2>/dev/null
	elif [ -f "$EC_ROOT/opt/easycore-stage/core/FILES" ]; then
		sed 's|^|/|' "$EC_ROOT/opt/easycore-stage/core/FILES"
	fi | sed '/^$/d' | LC_ALL=C sort -u
}
dpkg_owned() { # dpkg_owned <abs path>: true when a package ships exactly this path
	[ -z "$EC_ROOT" ] || return 1
	command -v dpkg-query >/dev/null 2>&1 || return 1
	dpkg-query -S "$1" >/dev/null 2>&1
}

cmd=${1:-}
shift || true
case "$cmd" in

backup)
	dir=${1:?backup dir}
	[ -e "$dir/COMPLETE" ] && die "$dir already holds a complete backup"
	install -d -m 0700 "$dir"
	step backup_configs
	# Configs, units and drop-ins, sysctl, needrestart, NMS state files. The
	# big Kamailio/FRR build snapshot trees are left out: they are their own
	# backups and are not touched by the migration.
	tar -czPf "$dir/etc.tgz" --ignore-failed-read \
		--exclude=/etc/open5gs-nms/kamailio-source-build-snapshots \
		--exclude=/etc/open5gs-nms/frr-source-build-snapshots \
		--exclude=/etc/open5gs-nms/frr-source-build-backup \
		--exclude=/etc/open5gs-nms/backups \
		/etc/open5gs /etc/freeDiameter /etc/kamailio_pcscf /etc/kamailio_icscf \
		/etc/kamailio_scscf /etc/kamailio_smsc /etc/pyhss /etc/vectorcore \
		/etc/rtpengine /etc/sysctl.d /etc/needrestart /etc/open5gs-nms \
		$(ls -d /etc/systemd/system/open5gs-* /etc/systemd/system/kamailio-* \
			/etc/systemd/system/pyhss-* /etc/systemd/system/vowifi-* 2>/dev/null) \
		2>/dev/null || true
	step backup_trees
	for t in /opt/pyhss /opt/vectorcore; do
		[ -d "$t" ] && tar -czPf "$dir/$(basename "$t").tgz" "$t"
	done
	step backup_databases
	dbs=$(mysql -N -e 'show databases' 2>/dev/null | grep -xE 'icscf|pcscf|scscf|ims_hss_db|smsc' | tr '\n' ' ' || true)
	if [ -n "$dbs" ]; then
		# shellcheck disable=SC2086
		mysqldump --single-transaction --routines --databases $dbs | gzip >"$dir/ims-db.sql.gz"
		# The P-CSCF schema on its own: a Kamailio rollback must put the
		# legacy pcscf_location (table version 7) back.
		echo "$dbs" | grep -qw pcscf && mysqldump --single-transaction pcscf | gzip >"$dir/pcscf-db.sql.gz"
	fi
	if docker inspect mongodb >/dev/null 2>&1; then
		docker exec mongodb mongodump --quiet --archive --gzip --db open5gs >"$dir/mongo-open5gs.archive.gz" || true
	elif command -v mongodump >/dev/null; then
		mongodump --quiet --archive="$dir/mongo-open5gs.archive.gz" --gzip --db open5gs || true
	fi
	date -u +%FT%TZ >"$dir/COMPLETE"
	du -sh "$dir" | awk '{print "backup complete: " $1}'
	;;

baseline)
	out=${1:?baseline file}
	{
		echo "## nfs"
		for nf in $NFS; do echo "$(svc "$nf") $(systemctl is-active "$(svc "$nf")" || true)"; done
		echo "## units"
		for u in $IMS_UNITS $VOWIFI_UNITS frr; do unit_exists "$u" && echo "$u $(systemctl is-active "$u" || true)"; done
		echo "## sctp"
		echo "s1ap $(ss -Hn state established '( sport = :36412 )' 2>/dev/null | wc -l)"
		echo "ngap $(ss -Hn state established '( sport = :38412 )' 2>/dev/null | wc -l)"
		echo "## xfrm"
		echo "states $(ip xfrm state | grep -c '^src' || true)"
		echo "## routes"
		# Every non-default IPv4 route, not one deployment's radio prefix.
		ip -4 route show 2>/dev/null | grep -v '^default' || true
	} >"$out"
	cat "$out"
	;;

preflight)
	step preflight
	fail=0
	for nf in $NFS; do
		systemctl is-active --quiet "$(svc "$nf")" || { echo "not active: $(svc "$nf")"; fail=1; }
	done
	free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
	[ "$free_gb" -ge 5 ] || { echo "only ${free_gb}G free on /"; fail=1; }
	[ "$fail" = 0 ] || die "pre-flight failed"
	echo "pre-flight ok (${free_gb}G free)"
	;;

stop-stack)
	step stop_stack
	for u in $IMS_UNITS $VOWIFI_UNITS; do
		unit_exists "$u" && systemctl stop "$u" || true
	done
	# All 17 NFs down before any file is swapped: an NF that restarted
	# mid-swap (the DB NFs have Restart=always) would come up on a mix of old
	# and new binaries and libraries.
	for nf in $NFS; do systemctl stop "$(svc "$nf")" || true; done
	for nf in $NFS; do
		systemctl is-active --quiet "$(svc "$nf")" && die "$(svc "$nf") is still running"
	done
	echo "stack stopped"
	;;

core-install)
	stage=${1:?stage} dir=${2:?backup dir}
	step core_install
	for nf in $NFS; do
		systemctl is-active --quiet "$(svc "$nf")" && die "$(svc "$nf") is running; run stop-stack first"
	done
	"$here/verify-stage.sh" "$stage"
	# A host that installed Open5GS from the PPA: hold the packages so apt
	# never reinstalls upstream over the fork, and register a diversion for
	# every dpkg-owned path the stage writes, so a dpkg run lands in
	# <path>.distrib instead of overwriting the fork. Recorded for rollback.
	: >"$dir/diversions"
	if dpkg -S /usr/bin/open5gs-amfd >/dev/null 2>&1; then
		pkgs=$(dpkg -l 'open5gs*' 2>/dev/null | awk '/^ii/ {print $2}') || true
		# shellcheck disable=SC2086
		[ -n "$pkgs" ] && apt-mark hold $pkgs >/dev/null && echo "$pkgs" >"$dir/held-packages"
		while IFS= read -r rel; do
			if dpkg -S "/$rel" >/dev/null 2>&1; then
				divert_add "/$rel"
				echo "/$rel" >>"$dir/diversions"
			fi
		done <"$stage/FILES"
		echo "PPA install: held $(echo "$pkgs" | wc -w) packages, diverted $(wc -l <"$dir/diversions") files"
	fi
	install -d -m 0755 /var/lib/open5gs # GTP-C restart counter state
	"$here/install-stage.sh" install "$stage" "$dir/core"
	;;

write-stack)
	# The switch the NMS reads (domain/services/easycore-stack.ts). Written
	# last, and atomically: until it says easycore the NMS keeps treating the
	# host as legacy. A fresh install has no backup dir.
	dir=${1:-}
	step stack_json
	install -d -m 0755 /etc/open5gs-nms
	{
		printf '{\n  "stack": "easycore",\n  "migratedAt": "%s"' "$(date -u +%FT%TZ)"
		[ -n "$dir" ] && printf ',\n  "backupDir": "%s"' "$dir"
		printf '\n}\n'
	} >/etc/open5gs-nms/stack.json.new
	mv /etc/open5gs-nms/stack.json.new /etc/open5gs-nms/stack.json
	cat /etc/open5gs-nms/stack.json
	;;

host-tuning)
	dir=${1:?backup dir}
	step host_tuning
	# dbg_msg_dumps holds a lock while logging and never releases it when
	# freeDiameter cancels a peer thread: a dropped peer then leaves PCRF/HSS
	# up but deaf to Diameter until restarted.
	for f in $FD_CONFS; do
		[ -f "$f" ] || continue
		sed -i -E 's|^([[:space:]]*LoadExtension[[:space:]]*=[[:space:]]*"[^"]*dbg_msg_dumps\.fdx".*)$|# Disabled by open5gs-nms (EasyCore): dbg_msg_dumps can deadlock the daemon on a peer drop.\n# \1|' "$f"
	done
	# S1AP/NGAP SCTP discovers its own path MTU, so a RAN path narrower than
	# the transit MTU does not black-hole large messages.
	modprobe sctp 2>/dev/null || true
	cat >"$SYSCTL_FILE" <<-'EOF'
	# open5gs-nms (EasyCore): SCTP packetization-layer PMTU discovery for S1AP/NGAP.
	net.sctp.plpmtud_probe_interval = 5000
	EOF
	sysctl -q -p "$SYSCTL_FILE" || true
	# needrestart: list only, never restart a service that carries live
	# subscribers after a library update (an automatic kamailio-pcscf restart
	# drops every UE's IPsec SA), and never reboot unattended.
	install -d -m 0755 /etc/needrestart/conf.d
	cat >"$NEEDRESTART_FILE" <<-'EOF'
	# open5gs-nms: report services that need a restart, never restart them.
	$nrconf{restart} = 'l';
	$nrconf{override_rc}{qr(^open5gs-)} = 0;
	$nrconf{override_rc}{qr(^kamailio)} = 0;
	$nrconf{override_rc}{qr(^pyhss-)} = 0;
	$nrconf{override_rc}{qr(^vowifi-)} = 0;
	$nrconf{override_rc}{qr(^vectorcore-)} = 0;
	$nrconf{override_rc}{qr(^rtpengine)} = 0;
	$nrconf{override_rc}{qr(^asterisk)} = 0;
	$nrconf{override_rc}{qr(^frr)} = 0;
	$nrconf{override_rc}{qr(^named)} = 0;
	$nrconf{override_rc}{qr(^bind9)} = 0;
	$nrconf{override_rc}{qr(^mongod)} = 0;
	$nrconf{override_rc}{qr(^mariadb)} = 0;
	$nrconf{override_rc}{qr(^redis)} = 0;
	$nrconf{override_rc}{qr(^strongswan)} = 0;
	$nrconf{override_rc}{qr(^docker)} = 0;
	EOF
	echo "host tuning applied"
	;;

start-core)
	step start_core
	systemctl daemon-reload
	for nf in $START_ORDER; do
		systemctl reset-failed "$(svc "$nf")" 2>/dev/null || true
		systemctl start "$(svc "$nf")" || echo "WARN: $(svc "$nf") failed to start"
		case $nf in nrf | scp) sleep 2 ;; esac
	done
	sleep 5
	;;

verify-core)
	step verify_core
	bad=
	for nf in $NFS; do
		systemctl is-active --quiet "$(svc "$nf")" || bad="$bad $(svc "$nf")"
	done
	[ -z "$bad" ] || die "not active:$bad"
	echo "17/17 NFs active: $(open5gs-nrfd -v 2>&1 | head -n1)"
	;;

kamailio-install)
	stage=${1:?stage} dir=${2:?backup dir}
	step kamailio_install
	for u in kamailio-pcscf kamailio-icscf kamailio-scscf kamailio-smsc; do
		systemctl is-active --quiet "$u" && die "$u is running; run stop-stack first"
	done
	[ -f "$stage/FILES" ] && [ -x "$stage/usr/sbin/kamailio" ] || die "$stage is not a Kamailio stage"
	"$here/install-stage.sh" install "$stage" "$dir/kamailio"
	# Hold the distro packages so apt never puts 5.8.8 modules back over the
	# source build (recorded for rollback alongside the core's holds).
	# dpkg -l exits 1 when nothing matches (a source-built Kamailio): not an error.
	kpk=$(dpkg -l 'kamailio*' 2>/dev/null | awk '/^ii/ {print $2}') || true # only those not already held
	# shellcheck disable=SC2086
	[ -n "$kpk" ] && apt-mark hold $kpk >/dev/null && echo "$kpk" >>"$dir/held-packages"
	# The master ims_usrloc_pcscf uses pcscf_location table version 10, the
	# legacy one 7, and Kamailio refuses to start on a mismatch: recreate the
	# table (contacts are transient; every UE registers again anyway, since a
	# P-CSCF restart drops its IPsec SAs).
	schema=$stage/mysql/ims_usrloc_pcscf-create.sql
	want=$(sed -n "s/.*'pcscf_location', *'\([0-9]*\)'.*/\1/p" "$schema")
	have=$(mysql -N --database=pcscf -e "SELECT table_version FROM version WHERE table_name='pcscf_location'" 2>/dev/null || true)
	# A fresh host has no pcscf database yet: IMS Configure creates it, with
	# the table at the version this Kamailio expects, so there is nothing to do.
	if ! mysql -N -e "SHOW DATABASES LIKE 'pcscf'" 2>/dev/null | grep -qx pcscf; then
		echo "pcscf_location: no pcscf database yet (IMS Configure creates it)"
	elif [ -n "$want" ] && [ "$have" != "$want" ]; then
		{
			echo "DROP TABLE IF EXISTS pcscf_location; DELETE FROM version WHERE table_name='pcscf_location';"
			cat "$schema"
		} | mysql --database=pcscf
		echo "pcscf_location: table version ${have:-none} -> $want"
	fi
	echo "Kamailio installed: $(/usr/sbin/kamailio -v 2>&1 | head -n1)"
	;;

pyhss-install)
	stage=${1:?stage}
	step pyhss_install
	[ -x "$stage/.venv/bin/python" ] || die "$stage is not a pyHSS stage"
	units=$(cd /etc/systemd/system && ls pyhss-*.service 2>/dev/null | sed 's/\.service$//') || true
	for u in $units; do systemctl stop "$u" || true; done
	# The live DB is already at database_schema_version 1, which is what 2.0.2
	# expects: code-only swap, no migration. The NMS-owned config and IFC
	# templates move across; everything else comes from the stage.
	old=/opt/pyhss.legacy-$(date +%Y%m%d%H%M%S)
	mv /opt/pyhss "$old"
	cp -a "$stage" /opt/pyhss
	for f in config.yaml default_ifc.xml default_sh_user_data.xml; do
		[ -e "$old/$f" ] && cp -a "$old/$f" "/opt/pyhss/$f"
	done
	# The venv is relocatable only through its interpreter: run that directly.
	for u in $units; do
		sed -i 's|^ExecStart=/usr/bin/python3 /opt/pyhss/|ExecStart=/opt/pyhss/.venv/bin/python /opt/pyhss/|' "/etc/systemd/system/$u.service"
		grep -q '^Environment=PYHSS_CONFIG=' "/etc/systemd/system/$u.service" ||
			sed -i '/^\[Service\]/a Environment=PYHSS_CONFIG=/opt/pyhss/config.yaml' "/etc/systemd/system/$u.service"
	done
	systemctl daemon-reload
	echo "pyHSS swapped (legacy tree kept at $old); units: $units"
	;;

xfrm-count)
	epdg=${1:-}
	# Kernel SAs, not swanctl: an ePDG that flushed xfrm leaves charon still
	# reporting ESTABLISHED (CLAUDE.md #15). ePDG-owned SAs excluded.
	if [ -n "$epdg" ]; then
		ip xfrm state | grep '^src' | grep -vcw -- "$epdg" || true
	else
		ip xfrm state | grep -c '^src' || true
	fi
	;;

remove-stock)
	# Unregister the stock Open5GS packages so apt can never reinstall or
	# upgrade them over the EasyCore build, and remove what the stock core left
	# behind. Runs only on an EasyCore host, after the cutover is verified, and
	# never stops, starts or restarts a service: the running NFs use the
	# EasyCore files, which this never touches (they are diverted, and their
	# checksums are compared before and after).
	#
	# The packages are REMOVED, never purged: a purge deletes their conffiles,
	# i.e. /etc/open5gs, /etc/freeDiameter and the ogstun networkd files. Their
	# prerm/postrm scripts are replaced by no-ops for the removal (the originals
	# are kept in <dir>/stock-maintscripts): a stock prerm stops the NF it
	# belongs to, and a stock postrm masks its unit. Every file dpkg deletes is
	# archived first in <dir>/stock-packages-<ts>.tar, which rollback restores.
	dir=${1:?backup dir}
	step remove_stock
	stack_is_easycore || die "this host is not marked EasyCore in /etc/open5gs-nms/stack.json; refusing to remove the stock core"
	[ -z "$EC_ROOT" ] || die "EC_ROOT relocates sweep-stock only; remove-stock always works on the real host"
	install -d -m 0700 "$dir"
	work=$(mktemp -d /var/tmp/easycore-remove-stock.XXXXXX)
	trap 'rm -rf "$work"' EXIT
	protected_list "$dir" >"$work/protected"
	[ -s "$work/protected" ] || die "no record of the EasyCore core files ($dir/core or /opt/easycore-stage/core/FILES); refusing to guess"
	# Diversions an older migration pointed at <path>.distrib move to
	# DIVERT_ROOT (see there), together with any stock file a reinstall already
	# put there, so ldconfig can never adopt it. The EasyCore file at <path> is
	# never touched: every step is --no-rename. Done before the checksums are
	# taken, and followed by ldconfig, so a host that already had a stock package
	# reinstalled (SONAME links pointing at the stock copy) is measured healed.
	while IFS= read -r p; do
		to=$(dpkg-divert --truename "$p")
		[ "$to" = "$p.distrib" ] || continue
		[ "$(dpkg-divert --listpackage "$p")" = LOCAL ] || continue
		new=$(divert_to "$p")
		install -d -m 0755 "$(dirname "$new")"
		if [ -e "$to" ] || [ -L "$to" ]; then mv -f "$to" "$new"; fi
		dpkg-divert --quiet --local --no-rename --remove "$p"
		dpkg-divert --quiet --local --no-rename --divert "$new" --add "$p"
		grep -qxF -- "$p" "$dir/diversions" 2>/dev/null || echo "$p" >>"$dir/diversions"
		echo "diversion of $p moved to $new"
	done <"$work/protected"
	ldconfig
	ts=$(date -u +%Y%m%dT%H%M%SZ)
	md5sum_list() { while IFS= read -r p; do if [ -e "$p" ] || [ -L "$p" ]; then echo "$(md5sum <"$p" 2>/dev/null | cut -d' ' -f1 || echo link) $p"; else echo "MISSING $p"; fi; done <"$work/protected"; }
	md5sum_list >"$work/before"
	grep -q '^MISSING ' "$work/before" && die "EasyCore core files are missing before anything was removed: $(grep '^MISSING ' "$work/before" | head -3 | tr '\n' ' ')"

	# The stock packages: every installed open5gs* package, plus whichever
	# package ships a path the EasyCore core owns (a distro freeDiameter, say).
	# Installed means anything but not-installed / config-files.
	{
		# Both exit non-zero when something is not found, which is normal here.
		dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' 'open5gs*' 2>/dev/null | awk 'substr($2,2,1) !~ /[nc]/ {print $1}' || true
		# shellcheck disable=SC2046
		dpkg-query -S $(cat "$work/protected") 2>/dev/null | awk -F': /' 'NF > 1 && $1 !~ /diversion/ {print $1}' | tr ',' '\n' | tr -d ' ' || true
	} | sed '/^$/d' | LC_ALL=C sort -u >"$work/candidates"
	: >"$work/pkgs"
	while IFS= read -r pkg; do
		st=$(dpkg-query -W -f='${db:Status-Abbrev}' "$pkg" 2>/dev/null || true)
		case "$st" in ?[nc]* | "") continue ;; esac
		case "${pkg%%:*}" in
		open5gs* | libogs* | libfdcore* | libfdproto* | freediameter* | libfreediameter*) echo "$pkg" >>"$work/pkgs" ;;
		*) echo "WARN: $pkg ships an EasyCore core path but is not an Open5GS/freeDiameter package; left installed (its paths stay diverted)" ;;
		esac
	done <"$work/candidates"

	if [ -s "$work/pkgs" ]; then
		pkgs=$(tr '\n' ' ' <"$work/pkgs")
		echo "stock packages to remove: $pkgs"
		# shellcheck disable=SC2086
		if ! dpkg --dry-run --remove $pkgs >"$work/dryrun" 2>&1; then
			cat "$work/dryrun"
			die "dpkg would not remove the stock packages (another installed package depends on them); nothing was removed. They stay held and their EasyCore paths diverted."
		fi
		# Every EasyCore path a stock package ships must be diverted BEFORE the
		# removal, or dpkg deletes the EasyCore file at that path.
		while IFS= read -r p; do
			dpkg_owned "$p" || continue
			if [ -z "$(dpkg-divert --listpackage "$p")" ]; then
				# (divert_add, spelled out for the wiring test's ordering check)
				install -d -m 0755 "$(dirname "$(divert_to "$p")")"
				dpkg-divert --quiet --local --no-rename --divert "$(divert_to "$p")" --add "$p"
				echo "$p" >>"$dir/diversions"
				echo "diverted $p"
			fi
		done <"$work/protected"
		# Archive every file dpkg will delete (package files that exist, are not
		# EasyCore paths and are not under /etc: conffiles survive a remove).
		: >"$work/pkgfiles"
		install -d -m 0755 /etc/systemd/system
		for pkg in $pkgs; do
			echo "$pkg $(dpkg-query -W -f='${Version}' "$pkg")" >>"$dir/removed-packages"
			{ dpkg-query -L "$pkg" 2>/dev/null | grep '^/' || true; } | while IFS= read -r f; do
				[ -d "$f" ] && [ ! -L "$f" ] && continue
				[ -e "$f" ] || [ -L "$f" ] || continue
				case "$f" in /etc/*) continue ;; esac
				grep -qxF -- "$f" "$work/protected" && continue
				echo "$f" >>"$work/pkgfiles"
				# A unit only the package provides is copied to /etc, so the
				# unit definition outlives the package.
				case "$f" in
				/lib/systemd/system/*.service | /usr/lib/systemd/system/*.service)
					u=/etc/systemd/system/$(basename "$f")
					if [ ! -e "$u" ]; then cp -p "$f" "$u" && echo "$u" >>"$dir/stock-units-copied"; fi
					;;
				esac
			done
		done
		if [ -s "$work/pkgfiles" ]; then
			LC_ALL=C sort -u -o "$work/pkgfiles" "$work/pkgfiles"
			tar -cpPf "$dir/stock-packages-$ts.tar" --files-from="$work/pkgfiles"
			cp "$work/pkgfiles" "$dir/stock-packages-$ts.list"
		fi
		# No-op maintainer scripts for the removal; originals kept.
		install -d -m 0700 "$dir/stock-maintscripts"
		for pkg in $pkgs; do
			for s in prerm postrm; do
				f=$(dpkg-query --control-path "$pkg" "$s" 2>/dev/null || true)
				[ -n "$f" ] && [ -f "$f" ] || continue
				cp -p "$f" "$dir/stock-maintscripts/$pkg.$s"
				printf '#!/bin/sh\n# Neutralised by open5gs-nms remove-stock: original in %s\nexit 0\n' "$dir/stock-maintscripts" >"$f"
			done
		done
		# shellcheck disable=SC2086
		apt-mark unhold $pkgs >/dev/null 2>&1 || true
		rc=0
		# shellcheck disable=SC2086
		DEBIAN_FRONTEND=noninteractive dpkg --remove $pkgs || rc=$?
		# A package dpkg did not remove gets its own scripts back.
		for pkg in $pkgs; do
			st=$(dpkg-query -W -f='${db:Status-Abbrev}' "$pkg" 2>/dev/null || true)
			case "$st" in ?[nc]*) continue ;; esac
			for s in prerm postrm; do
				[ -f "$dir/stock-maintscripts/$pkg.$s" ] || continue
				f=$(dpkg-query --control-path "$pkg" "$s" 2>/dev/null || true)
				[ -n "$f" ] && cp -p "$dir/stock-maintscripts/$pkg.$s" "$f"
			done
		done
		systemctl daemon-reload || true
		[ "$rc" = 0 ] || echo "WARN: dpkg --remove exited $rc"
	else
		echo "no stock Open5GS packages installed"
	fi

	# Pin every stock Open5GS package out of apt. A removed package has nothing
	# to upgrade, but an explicit \`apt-get install open5gs\` (stock docs, or a
	# package that depends on it) would install it again and restart every NF.
	if [ ! -f "$APT_PIN" ]; then
		printf '%s\n' \
			'# open5gs-nms: this host runs EasyCore-gOpen5GS, built from source.' \
			'# The stock packages must not be installed over it. Removed by' \
			'# backup-restore/easycore/migrate-host.sh rollback.' \
			'Package: open5gs*' \
			'Pin: release *' \
			'Pin-Priority: -1' >"$APT_PIN"
		echo "apt pinned: $APT_PIN"
	fi

	"$0" sweep-stock "$dir"
	ldconfig

	# The EasyCore files must be byte-identical to before. If dpkg took one
	# anyway, put it back from the stage (rename, so a running NF keeps its
	# inode) and fail loudly.
	md5sum_list >"$work/after"
	if ! cmp -s "$work/before" "$work/after"; then
		diff "$work/before" "$work/after" || true
		if [ -f /opt/easycore-stage/core/FILES ]; then
			while IFS= read -r p; do
				src=/opt/easycore-stage/core$p
				{ [ -e "$src" ] || [ -L "$src" ]; } || continue
				if ! { [ -e "$p" ] || [ -L "$p" ]; }; then
					install -d -m 0755 "$(dirname "$p")"
					cp -P -- "$src" "$p.easycore-new" && mv -fT -- "$p.easycore-new" "$p" && echo "restored $p from the stage"
				fi
			done <"$work/protected"
			ldconfig
		fi
		die "EasyCore core files changed during the stock removal (see the diff above)"
	fi
	left=$({ dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' 'open5gs*' 2>/dev/null || true; } | awk 'substr($2,2,1) !~ /[nc]/ {print $1}' | tr '\n' ' ')
	[ -z "$left" ] || die "stock packages still installed: $left"
	echo "stock core removed: no open5gs package is installed; $(wc -l <"$work/protected") EasyCore files unchanged"
	;;

sweep-stock)
	# Files the stock core installed outside dpkg (a source build, or copies
	# the legacy patchers left: open5gs-smfd.pre-*-backup, ...) that EasyCore
	# does not replace: stale binaries and libraries of the old version, and
	# freeDiameter extensions the EasyCore build does not ship. A dpkg-owned
	# path is left to dpkg (remove-stock). Archived in
	# <dir>/stock-leftovers-<ts>.tar, which rollback restores.
	dir=${1:?backup dir}
	step sweep_stock
	stack_is_easycore || die "this host is not marked EasyCore in $EC_ROOT/etc/open5gs-nms/stack.json; refusing to sweep"
	install -d -m 0700 "$dir"
	sw=$(mktemp -d "${TMPDIR:-/var/tmp}/easycore-sweep.XXXXXX")
	protected_list "$dir" >"$sw/protected"
	[ -s "$sw/protected" ] || { rm -rf "$sw"; die "no record of the EasyCore core files; refusing to sweep"; }
	: >"$sw/remove"
	for f in "$EC_ROOT"/usr/bin/open5gs-* "$EC_ROOT"/usr/local/bin/open5gs-* \
		"$EC_ROOT$LIBDIR"/libogs* "$EC_ROOT$LIBDIR"/libfdcore.so* "$EC_ROOT$LIBDIR"/libfdproto.so* \
		"$EC_ROOT$LIBDIR"/freeDiameter/* \
		"$EC_ROOT"/usr/local/lib/x86_64-linux-gnu/libogs* "$EC_ROOT"/usr/local/lib/libogs* \
		"$EC_ROOT"/usr/local/lib/x86_64-linux-gnu/libfdcore.so* "$EC_ROOT"/usr/local/lib/x86_64-linux-gnu/libfdproto.so* \
		"$EC_ROOT"/usr/local/lib/x86_64-linux-gnu/freeDiameter/*; do
		{ [ -f "$f" ] || [ -L "$f" ]; } || continue
		p=${f#"$EC_ROOT"}
		grep -qxF -- "$p" "$sw/protected" && continue
		dpkg_owned "$p" && continue
		echo "$f" >>"$sw/remove"
	done
	if [ -s "$sw/remove" ]; then
		ts=$(date -u +%Y%m%dT%H%M%SZ)
		tar -cpPf "$dir/stock-leftovers-$ts.tar" --files-from="$sw/remove"
		cp "$sw/remove" "$dir/stock-leftovers-$ts.list"
		while IFS= read -r f; do rm -f -- "$f" && echo "removed $f"; done <"$sw/remove"
		[ -n "$EC_ROOT" ] || ldconfig
		echo "swept $(wc -l <"$sw/remove") stock leftovers (archived in $dir/stock-leftovers-$ts.tar)"
	else
		echo "no stock leftovers"
	fi
	rm -rf "$sw"
	;;

rollback)
	dir=${1:?backup dir}
	[ -f "$dir/COMPLETE" ] || die "$dir is not a complete backup"
	step rollback
	for u in $IMS_UNITS $VOWIFI_UNITS; do unit_exists "$u" && systemctl stop "$u" || true; done
	for nf in $NFS; do systemctl stop "$(svc "$nf")" || true; done
	for c in core kamailio epdg; do
		[ -f "$dir/$c/replaced.tar" ] && "$here/install-stage.sh" rollback "$dir/$c"
	done
	if [ -s "$dir/diversions" ]; then
		while IFS= read -r p; do dpkg-divert --quiet --local --no-rename --remove "$p" || true; done <"$dir/diversions"
	fi
	rm -f "$APT_PIN"
	# || true: remove-stock may have removed some of these, and apt-mark fails
	# on a package that is no longer installed.
	# shellcheck disable=SC2046
	[ -s "$dir/held-packages" ] && { apt-mark unhold $(cat "$dir/held-packages") >/dev/null 2>&1 || true; }
	# What remove-stock took away after the cutover: the stock packages' own
	# files (stock-only libraries and extensions, units, docs) and the stock
	# leftovers it swept. Restored from its tarballs, so a rollback works
	# offline and never runs a package maintainer script. The packages stay
	# unregistered in dpkg (state rc); the files they installed are back.
	if [ -s "$dir/stock-units-copied" ]; then
		while IFS= read -r u; do [ -n "$u" ] && rm -f -- "$u"; done <"$dir/stock-units-copied"
	fi
	for t in "$dir"/stock-packages-*.tar "$dir"/stock-leftovers-*.tar; do
		[ -f "$t" ] && tar -xpPf "$t"
	done
	ldconfig
	if [ -f "$dir/kamailio/replaced.tar" ] && [ -f "$dir/pcscf-db.sql.gz" ]; then
		zcat "$dir/pcscf-db.sql.gz" | mysql --database=pcscf
	fi
	if [ -f "$dir/pyhss.tgz" ]; then
		rm -rf /opt/pyhss.easycore-rolledback
		[ -d /opt/pyhss ] && mv /opt/pyhss /opt/pyhss.easycore-rolledback
		tar -xzPf "$dir/pyhss.tgz"
	fi
	if [ -f "$dir/vectorcore.tgz" ]; then
		rm -rf /opt/vectorcore
		tar -xzPf "$dir/vectorcore.tgz"
	fi
	# Configs, units, sysctl, needrestart and NMS state (incl. stack.json)
	# back to exactly what they were. Files the migration created are removed.
	rm -f "$SYSCTL_FILE" "$NEEDRESTART_FILE" /etc/open5gs-nms/stack.json
	tar -xzPf "$dir/etc.tgz"
	systemctl daemon-reload
	for nf in $START_ORDER; do
		systemctl reset-failed "$(svc "$nf")" 2>/dev/null || true
		systemctl start "$(svc "$nf")" || true
		case $nf in nrf | scp) sleep 2 ;; esac
	done
	for u in pyhss-hss pyhss-diameter pyhss-api pyhss-metrics vowifi-vectorcore-aaa vowifi-vectorcore-epdg kamailio-icscf kamailio-scscf kamailio-pcscf kamailio-smsc; do
		unit_exists "$u" && systemctl start "$u" || true
	done
	# Tell the NMS a rollback happened. Without this a host rolled back by hand
	# (job record still "done", stack.json gone) looks never-migrated, and the
	# next backend start would migrate it again.
	install -d -m 0755 "${EC_STATE_DIR:-/var/lib/open5gs-nms/easycore-migrate}"
	date -u +%FT%TZ >"${EC_STATE_DIR:-/var/lib/open5gs-nms/easycore-migrate}/rolled-back"
	echo "rolled back to the legacy stack; verify with: $0 verify-core"
	;;

*)
	sed -n '2,22p' "$0" >&2
	exit 2
	;;
esac
