#!/bin/bash
# Start every staged core daemon against COPIES of this host's real configs,
# inside a private mount + network namespace, and check each one parses its
# config and comes up (or fails only for a reason the sandbox explains).
#
# Nothing leaves the sandbox: the network namespace holds only a loopback
# carrying the host's own addresses (so binds succeed, and nothing reaches
# the real RAN, NRF, MongoDB or Diameter peers), the staged libraries are
# overlaid on the real library directory exactly as in verify-stage.sh, logs
# go to a scratch directory, and /var/lib/open5gs (GTP-C restart counter) is a
# tmpfs. When the script exits, the namespaces and everything in them vanish.
#
# Usage: smoke-stage.sh <stage> [seconds-per-nf]
set -euo pipefail
stage=${1:?stage dir}
secs=${2:-6}
LIBDIR=usr/lib/x86_64-linux-gnu
NFS="nrf scp amf smf upf ausf udm udr pcf nssf bsf mme hss pcrf sgwc sgwu sepp"
addrs=$(ip -4 -o addr show | awk '$2 != "lo" {print $4}' | cut -d/ -f1 | tr '\n' ' ')
work=$(mktemp -d /var/tmp/easycore-smoke.XXXXXX)
trap 'rm -rf "$work"' EXIT
# The NFs resolve their own FQDNs at startup (CLAUDE.md #6), and BIND is not
# reachable from inside the sandbox: resolve every 3GPP FQDN the configs name
# out here, and hand the sandbox an /etc/hosts holding the answers.
# A name that does not resolve is skipped, not fatal: the stock sepp1/sepp2
# examples name peer PLMNs (epc.mnc002.mcc002...) that resolve nowhere, and
# under pipefail a failing getent would otherwise end the smoke test, and the
# whole staging, before a single NF had been started. EC_OPEN5GS_ETC exists
# for the tests only.
etc=${EC_OPEN5GS_ETC:-/etc/open5gs}
cp /etc/hosts "$work/hosts"
for h in $(grep -hoE '[A-Za-z0-9.-]+\.3gppnetwork\.org' "$etc"/*.yaml | sort -u); do
	ip=$(getent ahostsv4 "$h" | awk 'NR==1 {print $1}') || ip=
	if [ -n "$ip" ]; then echo "$ip $h" >>"$work/hosts"; fi
done
[ -z "${EC_SMOKE_RESOLVE_ONLY:-}" ] || { cat "$work/hosts"; exit 0; }

echo "==STEP:smoke_testing_stage=="
unshare -m -n --propagation private bash -s "$stage" "$LIBDIR" "$NFS" "$secs" "$work" "$addrs" <<'INNER'
set -uo pipefail
stage=$1 libdir=$2 nfs=$3 secs=$4 work=$5 addrs=$6
mount -t overlay easycore-smoke -o "lowerdir=$stage/$libdir:/$libdir" "/$libdir"
mount -t tmpfs tmpfs /var/lib/open5gs 2>/dev/null || { mkdir -p /var/lib/open5gs && mount -t tmpfs tmpfs /var/lib/open5gs; }
mount --bind "$work/hosts" /etc/hosts
ip link set lo up
for a in $addrs; do ip addr add "$a/32" dev lo 2>/dev/null || true; done
# A TUN device for the UPF to bind, under the name its config expects.
for dev in $(grep -hoE 'dev:[[:space:]]*[A-Za-z0-9_.-]+' /etc/open5gs/upf.yaml | awk '{print $2}' | sort -u) ogstun; do
	ip tuntap add name "$dev" mode tun 2>/dev/null && ip link set "$dev" up
done
fail=0
for nf in $nfs; do
	log=$work/$nf.log
	cfg=/etc/open5gs/$nf.yaml
	[ "$nf" = sepp ] && cfg=/etc/open5gs/sepp1.yaml
	"$stage/usr/bin/open5gs-${nf}d" -c "$cfg" -l "$log" >"$work/$nf.out" 2>&1 &
	pid=$!
	sleep "$secs"
	if kill -0 "$pid" 2>/dev/null; then
		state=running
		kill -TERM "$pid"; sleep 1; kill -KILL "$pid" 2>/dev/null
	else
		wait "$pid"; state="exited($?)"
	fi
	wait "$pid" 2>/dev/null
	fatal=$(grep -hE 'FATAL|ERROR|Segmentation|Assertion' "$log" "$work/$nf.out" 2>/dev/null | head -3)
	printf '%-5s %-11s %s\n' "$nf" "$state" "$(echo "$fatal" | head -1 | cut -c1-150)"
	case $state in
	running) ;;
	*)
		# The DB-backed NFs exit when MongoDB is unreachable, which it is in
		# here by construction; anything else is a real failure.
		if grep -qE 'Failed to (connect to server|initialize)' "$log" "$work/$nf.out" 2>/dev/null; then
			echo "      (expected in the sandbox: no MongoDB)"
		else
			fail=1
			echo "----- $nf output -----"; tail -15 "$log" "$work/$nf.out" 2>/dev/null
		fi
		;;
	esac
done
exit $fail
INNER
