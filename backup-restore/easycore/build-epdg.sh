#!/bin/bash
# Build EasyCore-ePDG and its vendored AAA into a STAGING tree laid out
# exactly like the NMS's live VoWiFi install:
#   /opt/vectorcore/epdg/bin/epdg            (unit vowifi-vectorcore-epdg)
#   /opt/vectorcore/aaa/bin/vectorcore-aaa   (unit vowifi-vectorcore-aaa)
#   /etc/open5gs-nms/easycore-epdg.build-info (what the NMS's staleness check reads)
# Nothing outside the work and stage directories is written; installing the
# stage over the live system is install-stage.sh's job (atomic rename, so the
# running ePDG/AAA keep their old inode until restarted).
#
# The ePDG is never run here: an ePDG start touches the kernel's XFRM state.
# Only "epdg -v" and "epdg -validate -c <file>" are run.
#
# Usage: build-epdg.sh [--work DIR] [--stage DIR] [--jobs N] [--validate-config FILE] [--no-test]
# Prints "==STEP:epdg_<name>==" markers (never the bare "done" step: the NMS's
# VoWiFi install log reserves that for its own end), and on success writes
# <stage>/BUILD_INFO and <stage>/FILES.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=pins.env
. "$here/pins.env"

WORK=/opt/easycore-src/epdg
STAGE=/opt/easycore-stage/epdg
JOBS=2
VALIDATE=
TEST=1
GO_ROOT=${GO_ROOT:-/opt/go1.26.9}
# Bumped whenever patches/epdg changes; the NMS compares it (EASYCORE_EPDG_PATCH_REV
# in vowifi-build.ts) with what the installed build-info records.
NMS_PATCH_REV=1
while [ $# -gt 0 ]; do
	case "$1" in
	--work) WORK=$2; shift 2 ;;
	--stage) STAGE=$2; shift 2 ;;
	--jobs) JOBS=$2; shift 2 ;;
	--validate-config) VALIDATE=$2; shift 2 ;;
	--no-test) TEST=0; shift ;;
	*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done

say() { echo "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }
step() { echo "==STEP:epdg_$1=="; }

( while true; do echo "==HEARTBEAT:$(date +%s)=="; sleep 15; done ) &
hb=$!
trap 'kill $hb 2>/dev/null || true' EXIT

step installing_build_deps
# clang/llvm/libbpf-dev: the XDP/TC programs (go generate). erlang/rebar3: the AAA.
DEPS="git make clang llvm libbpf-dev erlang rebar3 patch curl python3"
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
# The fork needs a newer Go than Ubuntu's golang-go: a pinned toolchain under
# /opt, installed here when absent (a host that ran the legacy VoWiFi build has
# only golang-go). The tarball is checked against the sha256 go.dev publishes
# for it, and unpacked beside its final path before a rename, so an
# interrupted download never leaves a half toolchain at $GO_ROOT.
if [ ! -x "$GO_ROOT/bin/go" ]; then
	gover=$(basename "$GO_ROOT")
	case "$(uname -m)" in x86_64) goarch=amd64 ;; aarch64) goarch=arm64 ;; *) die "no Go toolchain for $(uname -m)" ;; esac
	tarball="$gover.linux-$goarch.tar.gz"
	say "installing the Go toolchain $tarball into $GO_ROOT"
	gotmp=$(mktemp -d /var/tmp/easycore-go.XXXXXX)
	curl -fsSL -o "$gotmp/$tarball" "https://go.dev/dl/$tarball" || die "could not download https://go.dev/dl/$tarball"
	curl -fsSL -o "$gotmp/dl.json" 'https://go.dev/dl/?mode=json&include=all' || die "could not fetch the go.dev release list"
	want=$(python3 -I -c 'import json,sys
for r in json.load(open(sys.argv[1])):
    for f in r.get("files", []):
        if f.get("filename") == sys.argv[2]: print(f["sha256"]); sys.exit(0)' "$gotmp/dl.json" "$tarball")
	[ -n "$want" ] || die "go.dev publishes no checksum for $tarball"
	[ "$(sha256sum "$gotmp/$tarball" | cut -d' ' -f1)" = "$want" ] || die "$tarball does not match its published sha256"
	tar -C "$gotmp" -xzf "$gotmp/$tarball"
	rm -rf "$GO_ROOT.new"
	mv "$gotmp/go" "$GO_ROOT.new"
	mv -T "$GO_ROOT.new" "$GO_ROOT"
	rm -rf "$gotmp"
fi
[ -x "$GO_ROOT/bin/go" ] || die "no Go toolchain at $GO_ROOT (EasyCore-ePDG needs go >= the go.mod version)"
export PATH=$GO_ROOT/bin:$PATH GOTOOLCHAIN=local
export GOCACHE=$WORK/gocache GOMODCACHE=$WORK/gomodcache
export GOFLAGS="-p=$JOBS"
export GOMAXPROCS=$JOBS
say "$(go version)"

step fetching_source
mkdir -p "$WORK"
rm -rf "$WORK/src"
git init -q "$WORK/src"
git -C "$WORK/src" fetch -q --depth 1 "$EPDG_REPO" "$EPDG_REF"
git -C "$WORK/src" -c advice.detachedHead=false checkout -q FETCH_HEAD
[ "$(git -C "$WORK/src" rev-parse HEAD)" = "$EPDG_REF" ] || die "$EPDG_REPO: fetched commit is not $EPDG_REF"
aaa_pin=$(sed -n 's/^pin=//p' "$WORK/src/deploy/aaa/upstream/UPSTREAM")
[ -n "$aaa_pin" ] || die "deploy/aaa/upstream/UPSTREAM has no pin"
say "epdg $EPDG_REF, aaa upstream $aaa_pin"

step patching
applied=
for p in "$here"/patches/epdg/*.patch; do
	[ -e "$p" ] || continue
	n=$(basename "$p")
	if git -C "$WORK/src" apply --check "$p" 2>/dev/null; then
		git -C "$WORK/src" apply "$p"
		applied="$applied $n"
		say "applied $n"
	elif git -C "$WORK/src" apply --reverse --check "$p" 2>/dev/null; then
		say "already in the source, skipped: $n"
	else
		die "patch $n does not apply to $EPDG_REF"
	fi
done
# B1 must be in: the host-wide flush may never come back.
if grep -rqE 'netlink\.Xfrm(Policy|State)Flush\(' --include='*.go' "$WORK/src/cmd" "$WORK/src/internal"; then
	die "the source still calls netlink.XfrmPolicyFlush/XfrmStateFlush (host-wide XFRM flush)"
fi
if grep -rqE '^[^#]*ip (-[46] )?xfrm (state|policy) flush' "$WORK/src/deploy"; then
	die "a deploy script still runs a host-wide ip xfrm flush"
fi
grep -q 'xfrm.CleanupOwned' "$WORK/src/cmd/epdg/main.go" || die "main.go lacks the scoped XFRM cleanup"
grep -q 'ul_ringbuf SEC(".maps")' "$WORK/src/internal/gtpu/bpf/tc_gtpu_encap.c" || die "uplink ringbuf patch missing"

step building_epdg
version="1.5.0-easycore-${EPDG_REF:0:12}-nms$NMS_PATCH_REV"
nice -n 10 make -C "$WORK/src" build VERSION="$version" GOCACHE="$GOCACHE" GOMODCACHE="$GOMODCACHE"
if [ "$TEST" = 1 ]; then
	step testing_epdg
	(cd "$WORK/src" && nice -n 10 go test ./internal/xfrm/ ./internal/gtpu/ ./internal/config/)
fi

step building_aaa
rm -rf "$WORK/aaa"
cp -a "$WORK/src/deploy/aaa/upstream" "$WORK/aaa"
for p in "$WORK/src/deploy/aaa/patches"/*.patch; do
	[ -e "$p" ] || continue
	patch -p1 -d "$WORK/aaa" --forward --batch <"$p" >/dev/null || die "AAA patch $(basename "$p") does not apply"
	say "aaa: applied $(basename "$p")"
done
(cd "$WORK/aaa" && nice -n 10 rebar3 compile && nice -n 10 rebar3 escriptize)
[ -x "$WORK/aaa/_build/default/bin/vectorcore-aaa" ] || die "the AAA build has no vectorcore-aaa escript"

step staging
root=$STAGE.new
rm -rf "$root"
install -d "$root/opt/vectorcore/epdg/bin" "$root/opt/vectorcore/aaa/bin" "$root/etc/open5gs-nms"
install -m 0755 "$WORK/src/bin/epdg" "$root/opt/vectorcore/epdg/bin/epdg"
install -m 0755 "$WORK/aaa/_build/default/bin/vectorcore-aaa" "$root/opt/vectorcore/aaa/bin/vectorcore-aaa"

step verifying
vout=$("$root/opt/vectorcore/epdg/bin/epdg" -v)
say "$vout"
case "$vout" in *"$version"*) ;; *) die "epdg -v does not report $version" ;; esac
if [ -n "$VALIDATE" ]; then
	"$root/opt/vectorcore/epdg/bin/epdg" -validate -c "$VALIDATE" || die "epdg -validate rejected $VALIDATE"
fi
# grep the file itself: "strings | grep -q" fails under pipefail (SIGPIPE).
grep -qaF 'XFRM cleanup of own leftovers' "$root/opt/vectorcore/epdg/bin/epdg" || die "the staged epdg lacks the scoped XFRM cleanup"

info="epdg_repo=$EPDG_REPO
epdg_ref=$EPDG_REF
aaa_upstream_pin=$aaa_pin
nms_patch_rev=$NMS_PATCH_REV
patches=${applied# }
version=$version
built_at=$(date -u +%FT%TZ)"
echo "$info" >"$root/BUILD_INFO"
echo "$info" >"$root/etc/open5gs-nms/easycore-epdg.build-info"
(cd "$root" && find opt etc -type f -o -type l | LC_ALL=C sort) >"$root/FILES"
rm -rf "$STAGE"
mv "$root" "$STAGE"
say "staged $(wc -l <"$STAGE/FILES") files in $STAGE ($version)"
step staged
