#!/bin/bash
# Install the default Open5GS configuration on a FRESH host: what a stock
# Open5GS c0ec755 install puts in /etc/open5gs (the 18 NF yamls, tls/, hnet/)
# and /etc/freeDiameter (mme, hss, smf, pcrf .conf), rendered for the stock
# paths. EasyCore's build stage ships no configuration (build-core.sh drops
# it), so a fresh EasyCore host needs this; the NMS edits these files from
# then on. Same rule as the upstream installer: a file that already exists
# is never overwritten, so re-running is safe and an existing host is never
# touched.
#
# Usage: install-default-configs.sh [--work DIR] [--root DIR]
#   --root installs under DIR instead of / (tests).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=pins.env
. "$here/pins.env"

WORK=/opt/easycore-src/default-configs
ROOT=
while [ $# -gt 0 ]; do
	case "$1" in
	--work) WORK=$2; shift 2 ;;
	--root) ROOT=$2; shift 2 ;;
	*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done

echo "==STEP:default_configs=="
if [ "$(git -C "$WORK" rev-parse HEAD 2>/dev/null || true)" != "$DEFAULT_CONFIG_REF" ]; then
	rm -rf "$WORK"
	mkdir -p "$WORK"
	git -C "$WORK" init -q
	git -C "$WORK" fetch -q --depth 1 "$CORE_REPO" "$DEFAULT_CONFIG_REF"
	git -C "$WORK" checkout -q FETCH_HEAD
	[ "$(git -C "$WORK" rev-parse HEAD)" = "$DEFAULT_CONFIG_REF" ] || { echo "ERROR: fetched commit is not $DEFAULT_CONFIG_REF" >&2; exit 1; }
fi

C=$WORK/configs
render() { # render <template> <dest>: copy-if-absent, stock path substitutions
	local dest=$ROOT$2
	if [ -e "$dest" ]; then echo "  kept     ${2}"; return; fi
	install -d -m 0755 "$(dirname "$dest")"
	sed -e 's|@sysconfdir@|/etc|g' -e 's|@localstatedir@|/var|g' \
	    -e 's|@libdir@|/usr/lib/x86_64-linux-gnu|g' "$1" >"$dest.new"
	chmod 0644 "$dest.new"
	mv "$dest.new" "$dest"
	echo "  installed ${2}"
}
copy() { # copy <file> <dest> <mode>: copy-if-absent
	local dest=$ROOT$2
	if [ -e "$dest" ]; then echo "  kept     ${2}"; return; fi
	install -D -m "$3" "$1" "$dest"
	echo "  installed ${2}"
}

for nf in mme sgwc sgwu smf amf upf hss pcrf nrf scp sepp1 sepp2 ausf udm udr pcf nssf bsf; do
	render "$C/open5gs/$nf.yaml.in" "/etc/open5gs/$nf.yaml"
done
for f in mme hss smf pcrf; do
	render "$C/freeDiameter/$f.conf.in" "/etc/freeDiameter/$f.conf"
done
for f in "$C"/open5gs/tls/*.crt "$C"/open5gs/tls/*.key; do
	copy "$f" "/etc/open5gs/tls/$(basename "$f")" 0644
done
for f in "$C"/open5gs/hnet/*.key; do
	copy "$f" "/etc/open5gs/hnet/$(basename "$f")" 0644
done
install -d -m 0755 "$ROOT/var/log/open5gs" "$ROOT/var/log/open5gs/tls"
leftover=$(grep -rl '@[a-z_]*@' "$ROOT/etc/open5gs" "$ROOT/etc/freeDiameter" 2>/dev/null || true)
[ -z "$leftover" ] || { echo "ERROR: unrendered template variables in: $leftover" >&2; exit 1; }
echo "default configs in place"
