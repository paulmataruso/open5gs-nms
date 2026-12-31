#!/bin/bash
# Install a staged tree (from build-core.sh, or any stage with a FILES list)
# over the live system, and take the backup that undoes it.
#
#   install-stage.sh install  <stage> <backup-dir>
#   install-stage.sh rollback <backup-dir>
#
# Every file is placed by writing <dest>.easycore-new in the SAME directory
# and renaming it over <dest>. A rename swaps the directory entry atomically,
# so a running daemon that has the old binary or library mapped keeps its
# consistent old inode until it restarts; cp over a mapped .so corrupts the
# running processes (CLAUDE.md, the cdp.so SIGILL incident). Restarting the
# services is the caller's job.
#
# The backup is <backup-dir>/replaced.tar (every file this install overwrote,
# with owner and mode) plus <backup-dir>/added (files that did not exist
# before, removed again on rollback).
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }

place() { # place <src> <dest>: atomic same-directory rename
	local src=$1 dest=$2 tmp
	install -d -m 0755 "$(dirname "$dest")"
	tmp="$dest.easycore-new"
	rm -f -- "$tmp"
	if [ -L "$src" ]; then
		cp -P -- "$src" "$tmp"
	else
		cp -p -- "$src" "$tmp"
		chown root:root -- "$tmp"
	fi
	mv -fT -- "$tmp" "$dest"
}

cmd=${1:-}
case "$cmd" in
install)
	stage=${2:?stage dir}
	backup=${3:?backup dir}
	[ -f "$stage/FILES" ] || die "$stage has no FILES list"
	[ -e "$backup" ] && die "$backup already exists; refusing to overwrite a backup"
	install -d -m 0700 "$backup"
	: >"$backup/added"
	: >"$backup/replaced.list"
	while IFS= read -r rel; do
		[ -n "$rel" ] || continue
		if [ -e "/$rel" ] || [ -L "/$rel" ]; then
			echo "/$rel" >>"$backup/replaced.list"
		else
			echo "/$rel" >>"$backup/added"
		fi
	done <"$stage/FILES"
	# -P keeps absolute names; symlinks are archived as links.
	tar -cPf "$backup/replaced.tar" --files-from="$backup/replaced.list"
	cp "$stage/BUILD_INFO" "$backup/BUILD_INFO" 2>/dev/null || true
	echo "backup: $(wc -l <"$backup/replaced.list") replaced, $(wc -l <"$backup/added") added -> $backup"
	n=0
	while IFS= read -r rel; do
		[ -n "$rel" ] || continue
		place "$stage/$rel" "/$rel"
		n=$((n + 1))
	done <"$stage/FILES"
	ldconfig
	echo "installed $n files"
	;;
rollback)
	backup=${2:?backup dir}
	[ -f "$backup/replaced.tar" ] || die "$backup has no replaced.tar"
	tmp=$(mktemp -d /var/tmp/easycore-rollback.XXXXXX)
	trap 'rm -rf "$tmp"' EXIT
	tar -xpf "$backup/replaced.tar" -C "$tmp" 2>/dev/null  # leading / is stripped on extract
	while IFS= read -r abs; do
		[ -n "$abs" ] || continue
		place "$tmp$abs" "$abs"
	done <"$backup/replaced.list"
	while IFS= read -r abs; do
		[ -n "$abs" ] || continue
		rm -f -- "$abs"
	done <"$backup/added"
	ldconfig
	echo "rolled back $(wc -l <"$backup/replaced.list") files, removed $(wc -l <"$backup/added")"
	;;
*)
	echo "usage: $0 install <stage> <backup-dir> | rollback <backup-dir>" >&2
	exit 2
	;;
esac
