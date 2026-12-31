#!/bin/bash
# Verify a staged core tree (from build-core.sh) the way the INSTALLED system
# will see it, without installing anything.
#
# Why this needs a private mount namespace: the fork links its daemons with
# DT_RPATH=/usr/lib/x86_64-linux-gnu (meson --disable-new-dtags +
# install_rpath), and DT_RPATH takes precedence over LD_LIBRARY_PATH. Run in
# place, a staged daemon would load the LIVE upstream libogs*, so ldd and -v
# could pass on a broken stage or crash on ABI drift. Instead, in a private
# mount namespace, the stage's library directory is overlaid on top of the
# real one (read-only overlayfs: stage first, real system below) and the
# staged binaries run against exactly the library set the install produces.
# The namespace, and the overlay with it, disappears when this script exits;
# nothing on the host changes.
#
# Usage: verify-stage.sh <stage>
set -euo pipefail
stage=${1:?stage dir}
LIBDIR=usr/lib/x86_64-linux-gnu
NFS="nrf scp amf smf upf ausf udm udr pcf nssf bsf mme hss pcrf sgwc sgwu sepp"

[ -f "$stage/FILES" ] || { echo "ERROR: $stage has no FILES list" >&2; exit 1; }
[ -d "$stage/$LIBDIR" ] || { echo "ERROR: $stage has no $LIBDIR" >&2; exit 1; }

echo "==STEP:verifying_stage=="
# Every NMS core patch must have been applied by the build.
for p in "$(dirname "$0")"/patches/core/*.patch; do
	[ -e "$p" ] || continue
	grep -q "$(basename "$p")" "$stage/BUILD_INFO" ||
		{ echo "ERROR: BUILD_INFO does not list $(basename "$p")" >&2; exit 1; }
done

unshare -m --propagation private bash -s "$stage" "$LIBDIR" "$NFS" <<'INNER'
set -euo pipefail
stage=$1 libdir=$2 nfs=$3
mount -t overlay easycore-verify -o "lowerdir=$stage/$libdir:/$libdir" "/$libdir"
fail=0
for nf in $nfs; do
	b=$stage/usr/bin/open5gs-${nf}d
	if ldd "$b" | grep -q 'not found'; then
		echo "ERROR: open5gs-${nf}d has unresolved libraries:" >&2
		ldd "$b" | grep 'not found' >&2
		fail=1
		continue
	fi
	# Every libogs*/libfd* it loads must be the staged copy, not a leftover.
	while read -r lib; do
		[ -n "$lib" ] || continue
		base=$(basename "$lib")
		if [ ! -e "$stage/$libdir/$base" ]; then
			echo "ERROR: open5gs-${nf}d loads $base, which the stage does not provide" >&2
			fail=1
		fi
	done < <(ldd "$b" | awk '/libogs|libfdcore|libfdproto|libprom/ {print $3}')
	v=$("$b" -v 2>&1 | head -n1)
	case $v in
	*EasyCore-gOpen5GS*) ;;
	*) echo "ERROR: open5gs-${nf}d -v printed: $v" >&2; fail=1 ;;
	esac
done
[ "$fail" = 0 ] || exit 1
echo "verified 17 daemons against the staged libraries: $("$stage/usr/bin/open5gs-nrfd" -v 2>&1 | head -n1)"
INNER
