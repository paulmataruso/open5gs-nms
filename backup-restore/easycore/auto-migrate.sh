#!/bin/bash
# The automatic legacy -> EasyCore migration, run by the NMS backend after an
# update (application/use-cases/easycore/easycore-auto-migrate.ts). Each phase
# runs as the transient systemd unit open5gs-nms-easycore-migrate, so it
# belongs to the host, not to the backend container: a backend restart or a
# `docker compose up -d` mid-build does not interrupt it, and the single unit
# name means two phases can never run at once. It drives the same scripts the
# manual procedure in docs/easycore.md uses.
#
#   auto-migrate.sh detect                  what this host needs built (key=value)
#   auto-migrate.sh stage                   build + verify every stage; touches nothing live
#   auto-migrate.sh cutover  <backup-dir>   backup, swap, verify; rolls back by itself on failure
#   auto-migrate.sh rollback <backup-dir>   migrate-host.sh rollback, then verify the legacy core
#   auto-migrate.sh remove-stock <backup-dir>  migrate-host.sh remove-stock
#
# Every phase writes its exit status to $STATE_DIR/<phase>.exit when it ends,
# which is how the backend learns the outcome of a phase it did not watch end.
# cutover exit codes:
#   0   cutover complete, stack.json says easycore
#   10  refused before anything was stopped (missing stage, failed pre-flight)
#   20  failed after the stack was stopped, and rolled back to the legacy core
#   30  failed, and the rollback did not bring the legacy core back
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
STATE_DIR=${EC_STATE_DIR:-/var/lib/open5gs-nms/easycore-migrate}
STAGE_ROOT=${EC_STAGE_ROOT:-/opt/easycore-stage}
LOCK=${EC_LOCK:-/run/lock/open5gs-nms-easycore-migrate.lock}
STACK_FILE=${EC_STACK_FILE:-/etc/open5gs-nms/stack.json}
# shellcheck source=pins.env
. "$here/pins.env"

phase=${1:-}
shift || true
step() { echo "==STEP:$1=="; }
log() { echo "[$(date -u +%FT%TZ)] $*"; }
die() { echo "ERROR: $*" >&2; exit "${2:-1}"; }

# What is installed, and so what has to be built. IMS is installed when its
# CSCF units exist; pyHSS when /opt/pyhss does; VoWiFi when its ePDG binary
# does. The same tests at stage and at cutover, so both agree.
detect() {
	kamailio=0 pyhss=0 vowifi=0
	systemctl cat kamailio-pcscf.service >/dev/null 2>&1 && kamailio=1
	[ -d /opt/pyhss ] && pyhss=1
	[ -x /opt/vectorcore/epdg/bin/epdg ] && vowifi=1
	core=0
	[ -x /usr/bin/open5gs-nrfd ] && core=1
	# An if, not `grep && stack=easycore`: as the function's last command that
	# list returns grep's status, and a legacy host has no stack.json at all
	# (grep exits 2), so under set -e every phase died in detect with exit 2
	# on exactly the hosts this script exists to migrate.
	stack=legacy
	if grep -qE '"stack"[[:space:]]*:[[:space:]]*"easycore"' "$STACK_FILE" 2>/dev/null; then stack=easycore; fi
}

# A stage is usable only when it was built from exactly the pinned commit.
stage_ok() { # stage_ok <name>
	local d=$STAGE_ROOT/$1
	case $1 in
	core) [ -f "$d/FILES" ] && grep -qx "core_ref=$CORE_REF" "$d/BUILD_INFO" 2>/dev/null ;;
	kamailio) [ -f "$d/FILES" ] && [ -x "$d/usr/sbin/kamailio" ] ;;
	pyhss) [ -x "$d/.venv/bin/python" ] && grep -qx "pyhss_ref=$PYHSS_REF" "$d/BUILD_INFO" 2>/dev/null ;;
	epdg) [ -f "$d/FILES" ] && grep -qx "epdg_ref=$EPDG_REF" "$d/BUILD_INFO" 2>/dev/null ;;
	esac
}

case "$phase" in detect | stage | cutover | rollback | remove-stock) ;; *)
	sed -n '2,24p' "$0" >&2
	exit 2
	;;
esac

detect
if [ "$phase" = detect ]; then
	printf 'stack=%s\ncore=%s\nkamailio=%s\npyhss=%s\nvowifi=%s\ncore_ref=%s\n' "$stack" "$core" "$kamailio" "$pyhss" "$vowifi" "$CORE_REF"
	exit 0
fi

install -d -m 0755 "$STATE_DIR"
rm -f "$STATE_DIR/$phase.exit"
# The exit status, written whatever happens (set -e, die, a signal).
trap 'rc=$?; echo "$rc" >"$STATE_DIR/$phase.exit.new" && mv -f "$STATE_DIR/$phase.exit.new" "$STATE_DIR/$phase.exit"' EXIT
exec 9>"$LOCK"
flock -n 9 || die "another EasyCore migration phase holds $LOCK"
log "phase $phase: stack=$stack core=$core kamailio=$kamailio pyhss=$pyhss vowifi=$vowifi"

case "$phase" in

stage)
	# Everything is built and verified while the legacy core keeps serving.
	# Nothing outside the work and stage directories is written (build
	# dependencies from apt aside), so a failure here leaves the host as it was.
	[ "$stack" = legacy ] || die "this host already runs EasyCore"
	[ "$core" = 1 ] || die "no Open5GS core on this host"
	step auto_stage_core
	bash "$here/build-core.sh" --stage "$STAGE_ROOT/core"
	bash "$here/smoke-stage.sh" "$STAGE_ROOT/core"
	if [ "$kamailio" = 1 ]; then
		step auto_stage_kamailio
		bash "$here/kamailio/build-kamailio.sh" --stage "$STAGE_ROOT/kamailio" --jobs 2
	fi
	if [ "$pyhss" = 1 ]; then
		step auto_stage_pyhss
		bash "$here/build-pyhss.sh" --stage "$STAGE_ROOT/pyhss"
	fi
	if [ "$vowifi" = 1 ]; then
		step auto_stage_epdg
		bash "$here/build-epdg.sh" --stage "$STAGE_ROOT/epdg"
	fi
	step auto_stage_done
	log "every stage built and verified"
	;;

cutover)
	D=${1:?backup dir}
	[ "$stack" = legacy ] || die "this host already runs EasyCore" 10
	[ "$core" = 1 ] || die "no Open5GS core on this host" 10
	# Refuse, with nothing stopped, unless every stage this host needs exists
	# and was built from the pinned commits.
	need="core"
	[ "$kamailio" = 1 ] && need="$need kamailio"
	[ "$pyhss" = 1 ] && need="$need pyhss"
	[ "$vowifi" = 1 ] && need="$need epdg"
	for s in $need; do stage_ok "$s" || die "the $s stage is missing or was not built from the pinned commit" 10; done
	bash "$here/verify-stage.sh" "$STAGE_ROOT/core" || die "the core stage does not verify" 10
	step auto_backup
	bash "$here/migrate-host.sh" backup "$D" || die "backup failed" 10
	bash "$here/migrate-host.sh" baseline "$D/baseline.txt" >/dev/null || die "baseline failed" 10
	bash "$here/migrate-host.sh" preflight || die "pre-flight refused the cutover" 10

	# From here on the stack is down: any failure rolls back.
	rollback_now() {
		trap - ERR
		set +e
		log "cutover failed; rolling back to the legacy core"
		bash "$here/migrate-host.sh" rollback "$D"
		sleep 5
		if bash "$here/migrate-host.sh" verify-core; then
			log "rolled back: the legacy core is running"
			exit 20
		fi
		log "ROLLBACK DID NOT RESTORE THE CORE; see this log and $D"
		exit 30
	}
	trap rollback_now ERR
	step auto_cutover
	echo "$D" >"$STATE_DIR/cutover.backup-dir"
	bash "$here/migrate-host.sh" stop-stack
	bash "$here/migrate-host.sh" core-install "$STAGE_ROOT/core" "$D"
	bash "$here/migrate-host.sh" host-tuning "$D"
	bash "$here/migrate-host.sh" start-core
	# The DB-backed NFs can take a few seconds to settle: allow up to a minute.
	ok=0
	for _ in 1 2 3 4 5 6; do
		if bash "$here/migrate-host.sh" verify-core; then ok=1; break; fi
		sleep 10
	done
	[ "$ok" = 1 ] || false
	if [ "$kamailio" = 1 ]; then bash "$here/migrate-host.sh" kamailio-install "$STAGE_ROOT/kamailio" "$D"; fi
	if [ "$pyhss" = 1 ]; then bash "$here/migrate-host.sh" pyhss-install "$STAGE_ROOT/pyhss"; fi
	if [ "$vowifi" = 1 ]; then bash "$here/install-stage.sh" install "$STAGE_ROOT/epdg" "$D/epdg"; fi
	bash "$here/migrate-host.sh" write-stack "$D"
	trap - ERR
	step auto_cutover_done
	log "core cutover complete; IMS and VoWiFi configuration is deployed by the NMS next"
	;;

rollback)
	D=${1:?backup dir}
	step auto_rollback
	set +e
	bash "$here/migrate-host.sh" rollback "$D" || log "rollback reported errors"
	sleep 5
	bash "$here/migrate-host.sh" verify-core || die "the legacy core is not fully running after the rollback" 30
	log "rolled back: the legacy core is running"
	;;

remove-stock)
	D=${1:?backup dir}
	[ "$stack" = easycore ] || die "this host is not marked EasyCore"
	bash "$here/migrate-host.sh" remove-stock "$D"
	;;
esac
