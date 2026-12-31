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

step() { echo "==STEP:$1=="; }
die() { echo "ERROR: $*" >&2; exit 1; }
unit_exists() { systemctl cat "$1.service" >/dev/null 2>&1; }
svc() { echo "open5gs-${1}d"; }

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
		ip route show 10.0.2.0/24 2>/dev/null || true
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
		pkgs=$(dpkg -l 'open5gs*' 2>/dev/null | awk '/^ii/ {print $2}')
		# shellcheck disable=SC2086
		[ -n "$pkgs" ] && apt-mark hold $pkgs >/dev/null && echo "$pkgs" >"$dir/held-packages"
		while IFS= read -r rel; do
			if dpkg -S "/$rel" >/dev/null 2>&1; then
				dpkg-divert --quiet --local --no-rename --divert "/$rel.distrib" --add "/$rel"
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
	kpk=$(dpkg -l 'kamailio*' 2>/dev/null | awk '/^ii/ {print $2}') # only those not already held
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
	units=$(cd /etc/systemd/system && ls pyhss-*.service 2>/dev/null | sed 's/\.service$//')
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
	# shellcheck disable=SC2046
	[ -s "$dir/held-packages" ] && apt-mark unhold $(cat "$dir/held-packages") >/dev/null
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
	echo "rolled back to the legacy stack; verify with: $0 verify-core"
	;;

*)
	sed -n '2,20p' "$0" >&2
	exit 2
	;;
esac
