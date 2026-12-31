#!/bin/bash
# Build EasyCore-gOpen5GS into a STAGING tree laid out exactly like a stock
# Open5GS install (/usr/bin/open5gs-<nf>d, /usr/lib/x86_64-linux-gnu/libogs*,
# /usr/lib/x86_64-linux-gnu/freeDiameter/*.fdx). Nothing outside the work and
# stage directories is written: installing the stage over the live system is
# install-stage.sh's job, so a build can run while the core keeps serving.
#
# Shared by bootstrap-fresh-host.sh (fresh install) and the NMS backend
# (existing-host migration), so both build the same thing.
#
# Usage: build-core.sh [--work DIR] [--stage DIR] [--jobs N] [--test]
# Prints "==STEP:<name>==" markers for the NMS's streamed log, and on success
# writes <stage>/BUILD_INFO.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=pins.env
. "$here/pins.env"

WORK=/opt/easycore-src/core
STAGE=/opt/easycore-stage/core
JOBS=
TEST=0
while [ $# -gt 0 ]; do
	case "$1" in
	--work) WORK=$2; shift 2 ;;
	--stage) STAGE=$2; shift 2 ;;
	--jobs) JOBS=$2; shift 2 ;;
	--test) TEST=1; shift ;;
	*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done

# The 17 NFs the NMS runs. EIR is built by the fork but not installed: the
# NMS does not run it, and an unused daemon on disk is only a trap.
NFS="nrf scp amf smf upf ausf udm udr pcf nssf bsf mme hss pcrf sgwc sgwu sepp"
LIBDIR=lib/x86_64-linux-gnu

say() { echo "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }
step() { echo "==STEP:$1=="; }

step installing_build_deps
# libcurl: the fork only asks pkg-config for "libcurl", so whichever flavour is
# already installed satisfies it. Do NOT install libcurl4-gnutls-dev when the
# OpenSSL flavour is present: the two -dev packages conflict, and apt would
# remove the one Kamailio's source build links against.
curl_dev=libcurl4-openssl-dev
dpkg -s libcurl4-gnutls-dev >/dev/null 2>&1 && curl_dev=libcurl4-gnutls-dev
DEPS="build-essential git cmake pkg-config python3 meson ninja-build flex bison
	libsctp-dev libgnutls28-dev libgcrypt20-dev libssl-dev libidn-dev
	libmongoc-dev libbson-dev libyaml-dev libnghttp2-dev libmicrohttpd-dev
	$curl_dev libtins-dev libtalloc-dev libc-ares-dev"
missing=
for p in $DEPS; do dpkg -s "$p" >/dev/null 2>&1 || missing="$missing $p"; done
if [ -n "$missing" ]; then
	say "installing:$missing"
	DEBIAN_FRONTEND=noninteractive apt-get update -q
	# shellcheck disable=SC2086
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing
else
	say "all build dependencies present"
fi

step fetching_source
fetch() { # fetch <dir> <url> <sha>: exactly that commit, verified
	rm -rf "$1"
	git init -q "$1"
	git -C "$1" fetch -q --depth 1 "$2" "$3"
	git -C "$1" -c advice.detachedHead=false checkout -q FETCH_HEAD
	[ "$(git -C "$1" rev-parse HEAD)" = "$3" ] || die "$2: fetched commit is not $3"
}
mkdir -p "$WORK"
fetch "$WORK/src" "$CORE_REPO" "$CORE_REF"
say "core $CORE_REF"
for sub in freeDiameter prometheus-client-c; do
	wrap=$WORK/src/subprojects/$sub.wrap
	[ -f "$wrap" ] || die "the source has no subprojects/$sub.wrap"
	dir=$(sed -n 's/^[[:space:]]*directory[[:space:]]*=[[:space:]]*//p' "$wrap" | head -n1)
	case $sub in
	freeDiameter) url=$CORE_FREEDIAMETER_REPO sha=$CORE_FREEDIAMETER_REF ;;
	prometheus-client-c) url=$CORE_PROMETHEUS_REPO sha=$CORE_PROMETHEUS_REF ;;
	esac
	fetch "$WORK/src/subprojects/${dir:-$sub}" "$url" "$sha"
	say "$sub $sha"
done

step patching
applied=
for p in "$here"/patches/core/*.patch; do
	[ -e "$p" ] || continue
	n=$(basename "$p")
	if git -C "$WORK/src" apply --check "$p" 2>/dev/null; then
		git -C "$WORK/src" apply "$p"
		applied="$applied $n"
		say "applied $n"
	elif git -C "$WORK/src" apply --reverse --check "$p" 2>/dev/null; then
		say "already in the source, skipped: $n"
	else
		die "patch $n does not apply to $CORE_REF"
	fi
done

step building
if [ -z "$JOBS" ]; then
	# About 1.2 GB per compile job at the peak; leave half the CPUs to the
	# live core this usually runs beside.
	mem_mb=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
	JOBS=$(( $(nproc) / 2 ))
	[ $((mem_mb / 1200)) -lt "$JOBS" ] && JOBS=$((mem_mb / 1200))
	[ "$JOBS" -ge 1 ] || JOBS=1
fi
rm -rf "$WORK/build"
# --libdir and --prefix put every file where a stock Open5GS install puts it.
# install_host_configuration=false: no sysctl, networkd, account or config
# files from the fork; the NMS owns those.
meson setup "$WORK/build" "$WORK/src" --buildtype=release --prefix=/usr \
	--bindir=bin --libdir="$LIBDIR" --sysconfdir=/etc --localstatedir=/var \
	--wrap-mode=nodownload -Dinstall_host_configuration=false
( while true; do echo "==HEARTBEAT:$(date +%s)=="; sleep 15; done ) &
hb=$!
trap 'kill $hb 2>/dev/null || true' EXIT
nice -n 10 ninja -C "$WORK/build" -j "$JOBS"
if [ "$TEST" = 1 ]; then
	step testing
	meson test -C "$WORK/build" --no-rebuild --print-errorlogs --suite unit
fi
kill $hb 2>/dev/null || true

step staging
rm -rf "$STAGE.new"
DESTDIR="$STAGE.new" meson install -C "$WORK/build" --no-rebuild --strip >/dev/null
root=$STAGE.new
# Stock names: the fork's globex5gs-<nf>d become real files named open5gs-<nf>d.
for nf in $NFS; do
	[ -x "$root/usr/bin/globex5gs-${nf}d" ] || die "the build has no globex5gs-${nf}d"
	mv "$root/usr/bin/globex5gs-${nf}d" "$root/usr/bin/open5gs-${nf}d"
done
# Keep only what a stock install of the 17 NFs puts on the host: the daemons,
# the shared libraries and the freeDiameter extensions. Everything else the
# fork installs (EIR, test tools, stock configs, units, headers, pkgconfig,
# webui, sysctl) is dropped so it can never overwrite host state.
find "$root" -mindepth 1 -maxdepth 1 ! -name usr -exec rm -rf {} +
find "$root/usr" -mindepth 1 -maxdepth 1 ! -name bin ! -name lib -exec rm -rf {} +
find "$root/usr/bin" -mindepth 1 ! -name 'open5gs-*d' -exec rm -rf {} +
find "$root/usr/lib" -mindepth 1 -maxdepth 1 ! -name x86_64-linux-gnu -exec rm -rf {} +
rm -rf "$root/usr/$LIBDIR/pkgconfig"
find "$root/usr/$LIBDIR" \( -name '*.a' -o -name '*.la' \) -delete

step verifying
for nf in $NFS; do
	[ -x "$root/usr/bin/open5gs-${nf}d" ] || die "missing open5gs-${nf}d"
done
ls "$root/usr/$LIBDIR/freeDiameter/"*.fdx >/dev/null 2>&1 || die "no freeDiameter extensions staged"
# The fork's VoLTE/VoWiFi fixes (EasyOpen5GS REQUIRED_STRINGS) and the NMS's
# own patches must be present in the daemons. Library resolution and -v are
# checked by verify-stage.sh, which can see the stage the way the installed
# system will (the daemons carry DT_RPATH=/usr/lib/x86_64-linux-gnu, which
# LD_LIBRARY_PATH cannot override, so they cannot be tested in place here).
while IFS='|' read -r nf text; do
	[ -n "$nf" ] || continue
	grep -qaF -- "$text" "$root/usr/bin/open5gs-${nf}d" || die "open5gs-${nf}d lacks \"$text\""
done <<'EOF'
smf|Handover to WLAN of the last E-UTRAN PDN connection
smf|WLAN to E-UTRAN handover keeps IPv4
smf|Delete Bearer Response without LBI for the default bearer
pcrf|Framed-IP binding kept: it belongs to another Gx session
smf|is not a bearer of this session, skipped
pcrf|not aborted: the UE's address continues on another Gx session
smf|S2b replace: Gx CCR-I of the new session succeeded
smf|Late/overlapping Create Session Request for an
EOF

{
	echo "core_repo=$CORE_REPO"
	echo "core_ref=$CORE_REF"
	echo "freediameter_ref=$CORE_FREEDIAMETER_REF"
	echo "prometheus_ref=$CORE_PROMETHEUS_REF"
	echo "patches=${applied# }"
	echo "built_at=$(date -u +%FT%TZ)"
} >"$root/BUILD_INFO"
(cd "$root" && find usr -type f -o -type l | LC_ALL=C sort) >"$root/FILES"
rm -rf "$STAGE"
mv "$STAGE.new" "$STAGE"
say "staged $(wc -l <"$STAGE/FILES") files in $STAGE"
"$here/verify-stage.sh" "$STAGE"
step done
