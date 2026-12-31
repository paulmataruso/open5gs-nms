#!/bin/bash
# Build the EasyCore Kamailio (6.0.8 + EasyIMS's master P-CSCF modules + the
# EasyIMS patches + the open5gs-nms patches that still apply) into a STAGING
# tree laid out like a real install (usr/sbin/kamailio,
# usr/lib/x86_64-linux-gnu/kamailio/...). Nothing outside the work and stage
# directories is written and no service is touched: installing the stage is
# install-stage.sh's job (or the NMS's own kamailio-source-build.ts swap),
# done with every CSCF stopped and by same-directory rename, never cp over a
# mapped .so (CLAUDE.md: the cdp.so SIGILL incident).
#
# Shared by the NMS backend (kamailio-source-build.ts, both the stage-only
# migration build and a full rebuild on an EasyCore host) and anything else
# that needs the same build (bootstrap), so all of them build the same thing.
#
#   build-kamailio.sh [--work DIR] [--stage DIR] [--jobs N] [--src DIR] [--no-deps]
#     --work     where the source tree is built   (/opt/easycore-src/kamailio)
#     --stage    where the result is staged        (/opt/easycore-stage/kamailio)
#     --jobs     make -j                           (3)
#     --src      copy this pristine 6.0.8 checkout instead of fetching one
#                (it is verified against the pinned commit when it is a git
#                checkout); for offline/scratch builds
#     --no-deps  do not install missing build dependencies, fail instead
#
# Output: <stage>/FILES (paths relative to /, install-stage.sh's format),
# <stage>/BUILD_INFO, <stage>/mysql/ims_usrloc_pcscf-create.sql, and the
# installable tree itself under <stage>/usr. Prints "==STEP:<name>==" markers
# for the NMS's streamed log. MATRIX.md (next to this script) records why
# every patch is applied or not.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)

# The tag the patch set was verified against. Every patch below applies to
# exactly this tree at --fuzz=0; a different tag must be re-verified first.
KAMAILIO_TAG=6.0.8
KAMAILIO_COMMIT=73c93991e31cea52304b96e7bc5b3d1c9f3caa33
KAMAILIO_REPO=https://github.com/kamailio/kamailio.git
VENDORED="ims_ipsec_pcscf ims_usrloc_pcscf ims_registrar_pcscf ims_qos"
MULTIARCH=x86_64-linux-gnu

WORK=/opt/easycore-src/kamailio
STAGE=/opt/easycore-stage/kamailio
JOBS=3
SRC=
DEPS=1
while [ $# -gt 0 ]; do
	case "$1" in
	--work) WORK=$2; shift 2 ;;
	--stage) STAGE=$2; shift 2 ;;
	--jobs) JOBS=$2; shift 2 ;;
	--src) SRC=$2; shift 2 ;;
	--no-deps) DEPS=0; shift ;;
	*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done
case "$JOBS" in '' | *[!0-9]*) echo "--jobs must be a number" >&2; exit 2 ;; esac

say() { echo "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }
step() { echo "==STEP:$1=="; }

MODULES=$(grep -v '^[[:space:]]*\(#\|$\)' "$here/modules.txt" | tr '\n' ' ' | sed 's/ *$//')
[ -n "$MODULES" ] || die "$here/modules.txt lists no modules"

step preparing
avail_kb=$(df -Pk "$(dirname "$WORK")" 2>/dev/null | tail -1 | awk '{print $4}')
if [ -n "$avail_kb" ] && [ "$avail_kb" -lt 3000000 ]; then
	die "less than ~3GB free for $WORK (have ${avail_kb}KB)"
fi
# The legacy build's dependencies, plus libnghttp2-dev and libevent-dev for the
# nghttp2 module. NOT default-libmysqlclient-dev: libmariadb-dev satisfies
# db_mysql and the two conflict (kamailio-source-build.ts BUILD_APT_DEPS).
BUILD_DEPS="build-essential dpkg-dev bison flex pkg-config git
	libxml2-dev libmnl-dev libsctp-dev uuid-dev
	libjansson-dev libssl-dev libpcre2-dev libunistring-dev libcurl4-openssl-dev
	libjson-c-dev libnghttp2-dev libevent-dev"
missing=
for p in $BUILD_DEPS; do dpkg -s "$p" >/dev/null 2>&1 || missing="$missing $p"; done
if ! dpkg -s libmariadb-dev >/dev/null 2>&1 && ! dpkg -s default-libmysqlclient-dev >/dev/null 2>&1; then
	missing="$missing libmariadb-dev"
fi
if [ -n "$missing" ]; then
	[ "$DEPS" -eq 1 ] || die "missing build dependencies:$missing (--no-deps given)"
	say "installing:$missing"
	DEBIAN_FRONTEND=noninteractive apt-get update -q
	# shellcheck disable=SC2086
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing
else
	say "all build dependencies present"
fi

step building_kamailio
pin=$(sed -n 's/^pin=//p' "$here/upstream/UPSTREAM")
[ -n "$pin" ] || die "$here/upstream/UPSTREAM has no pin"
inputs=$(cd "$here" && find upstream patches modules.txt build-kamailio.sh -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -c1-16)
say "kamailio $KAMAILIO_TAG ($KAMAILIO_COMMIT), P-CSCF modules from master ${pin:0:10}, inputs $inputs"
mkdir -p "$WORK"
src=$WORK/kamailio-src
rm -rf -- "$src"
if [ -n "$SRC" ]; then
	[ -f "$SRC/src/Makefile" ] || die "--src $SRC is not a Kamailio source tree"
	if [ -d "$SRC/.git" ]; then
		[ "$(git -C "$SRC" rev-parse HEAD)" = "$KAMAILIO_COMMIT" ] || die "--src $SRC is not at $KAMAILIO_COMMIT"
		[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] || die "--src $SRC has local changes; it must be pristine"
	fi
	cp -a "$SRC" "$src"
else
	git init -q "$src"
	git -C "$src" fetch -q --depth 1 "$KAMAILIO_REPO" "refs/tags/$KAMAILIO_TAG"
	git -C "$src" -c advice.detachedHead=false checkout -q FETCH_HEAD
	[ "$(git -C "$src" rev-parse HEAD)" = "$KAMAILIO_COMMIT" ] || die "tag $KAMAILIO_TAG is not $KAMAILIO_COMMIT any more"
fi
cd "$src"

step patching
# The four P-CSCF modules come whole from Kamailio master (EasyIMS's vendored
# copy): their tunnel life cycle changes structures the four share, so they
# are replaced together, .c and .h only (Makefiles and docs stay 6.0.8's), as
# EasyIMS's build-pcscf-modules.sh does.
for m in $VENDORED; do
	[ -d "src/modules/$m" ] || die "src/modules/$m is missing from the tree"
	ls "$here/upstream/src/modules/$m"/*.c >/dev/null 2>&1 || die "no vendored sources for $m"
	rm -f "src/modules/$m"/*.c "src/modules/$m"/*.h
	cp "$here/upstream/src/modules/$m"/*.c "$here/upstream/src/modules/$m"/*.h "src/modules/$m/"
	say "  overlay $m (master ${pin:0:10})"
done
# Every patch is dry-run first, at --fuzz=0: a patch that no longer applies
# exactly stops the build with its name, before anything is half-applied.
n=0
while IFS= read -r p; do
	case "$p" in '' | '#'*) continue ;; esac
	f=$here/patches/$p
	[ -f "$f" ] || die "patches/series names $p, which does not exist"
	if ! out=$(patch -p1 --forward --batch --fuzz=0 --dry-run <"$f" 2>&1); then
		echo "$out" >&2
		die "patch $p does not apply to kamailio $KAMAILIO_TAG (see MATRIX.md before changing the series)"
	fi
	patch -s -p1 --forward --batch --fuzz=0 <"$f"
	say "  PATCH $p"
	n=$((n + 1))
done <"$here/patches/series"
say "$n patches applied"

say "Selected modules: $MODULES"
make include_modules="$MODULES" cfg
# print-modules shows what this include_modules= selection resolves to: a
# misspelt or missing module stops the build here, not after the compile.
make print-modules >"$WORK/print-modules.log" 2>&1 || true
for m in $MODULES; do
	grep -q "\\b$m\\b" "$WORK/print-modules.log" || die "module '$m' is not in 'make print-modules' (see $WORK/print-modules.log)"
done
nice -n 10 make -j"$JOBS" all

step staging
rm -rf -- "$STAGE"
mkdir -p "$STAGE"
# Same install as the legacy build (prefix=/usr, Debian multiarch libdir), into
# the stage: basedir is Kamailio's DESTDIR.
make install basedir="$STAGE" prefix=/usr LIBDIR="lib/$MULTIARCH" >"$WORK/install.log" 2>&1 ||
	{ tail -30 "$WORK/install.log" >&2; die "make install into the stage failed (see $WORK/install.log)"; }
# Only binaries, libraries and modules are installed over the live system:
# never the sample configs (the CSCFs' configs are the NMS's own, under
# /etc/kamailio_*), the man pages or the docs.
rm -rf -- "$STAGE/etc" "$STAGE/usr/etc" "$STAGE/usr/share/man" "$STAGE/usr/share/doc"
moddir=$STAGE/usr/lib/$MULTIARCH/kamailio/modules
core=$STAGE/usr/sbin/kamailio
[ -x "$core" ] || die "the stage has no usr/sbin/kamailio"

# The core refuses a module whose version string or compile flags differ from
# its own (the ABI check every Kamailio module load does): check all of them
# now, against the core they will run with, before anything is installed.
version_of() { strings -n 8 "$1" | awk '/^kamailio [0-9]/ && !n++'; }
flags_of() { strings -n 40 "$1" | awk '/USE_TCP/ && !n++'; }
ver=$(version_of "$core")
flags=$(flags_of "$core")
[ -n "$ver" ] && [ -n "$flags" ] || die "cannot read the version and flags of the staged core"
for m in $MODULES; do
	so=$moddir/$m.so
	[ -f "$so" ] || die "the build did not produce $m.so"
	[ "$(version_of "$so")" = "$ver" ] || die "$m.so: version string differs from the staged core's ($ver)"
	[ "$(flags_of "$so")" = "$flags" ] || die "$m.so: compile flags differ from the staged core's"
done
say "ABI check passed: $(echo "$MODULES" | wc -w) modules match the staged core ($ver)"
# Load check: the staged core loads every module (dlopen RTLD_NOW, so an
# unresolved symbol fails here) and parses a config naming all of them.
lc=$WORK/load-check.cfg
{
	echo '#!KAMAILIO'
	echo "mpath=\"$moddir/\""
	for m in $MODULES; do echo "loadmodule \"$m.so\""; done
	echo 'request_route { drop; }'
} >"$lc"
if ! out=$(LD_LIBRARY_PATH="$STAGE/usr/lib/$MULTIARCH/kamailio" "$core" -c -f "$lc" 2>&1); then
	echo "$out" | tail -20 >&2
	die "the staged core cannot load the staged modules (see above)"
fi
say "load check passed: the staged core loads all $(echo "$MODULES" | wc -w) modules"
if [ -x /usr/sbin/kamailio ]; then
	live=$(version_of /usr/sbin/kamailio)
	say "installed core: ${live:-unknown} (the stage replaces it with $ver)"
fi

mkdir -p "$STAGE/mysql"
# pcscf_location is table version 10 with the master ims_usrloc_pcscf (6.0.8's
# is 7): the table must be recreated from this schema before a P-CSCF on this
# build starts (the migration does it; the contacts are re-registered).
cp "$here/upstream/utils/kamctl/mysql/ims_usrloc_pcscf-create.sql" "$STAGE/mysql/"
(cd "$STAGE" && find usr \( -type f -o -type l \) | LC_ALL=C sort) >"$STAGE/FILES"
{
	echo "kamailio_tag=$KAMAILIO_TAG"
	echo "kamailio_commit=$KAMAILIO_COMMIT"
	echo "upstream_pin=$pin"
	echo "inputs=$inputs"
	echo "version=$ver"
	echo "modules=$MODULES"
	echo "patches=$(grep -v '^[[:space:]]*\(#\|$\)' "$here/patches/series" | tr '\n' ' ')"
	echo "built=$(date -u +%FT%TZ)"
} >"$STAGE/BUILD_INFO"
say "staged $(wc -l <"$STAGE/FILES") files in $STAGE"
