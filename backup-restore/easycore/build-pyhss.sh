#!/bin/bash
# Build pyHSS 2.0.2 (Easy5GCore mirror, PYHSS_REF) + EasyIMS patches 0001-0010
# + NMS patch 0011 into a STAGING tree with its own virtualenv. Nothing outside
# the stage directory is written (apt packages aside), so a build can run while
# the live pyHSS keeps serving.
#
# Usage: build-pyhss.sh [--stage DIR]      (default /opt/easycore-stage/pyhss)
# Prints "==STEP:<name>==" markers and writes <stage>/BUILD_INFO on success.
#
# The stage holds ONLY the upstream tree (+ patches) and .venv. It carries no
# config.yaml, default_ifc.xml or default_sh_user_data.xml content of ours: the
# NMS generates those, and the swap copies the live ones across.
#
# CUTOVER CONTRACT (for the orchestrator):
#  * Units must run   <dir>/.venv/bin/python <dir>/services/<svc>.py   with
#      WorkingDirectory=/opt/pyhss and Environment=PYHSS_CONFIG=/opt/pyhss/config.yaml
#    (2.0 prefers /etc/pyhss/config.yaml, so the variable is mandatory).
#    Services: hssService, diameterService, apiService, metricService
#    (plus databaseService/logService/georedService/gsupService if the host runs them).
#  * The venv is built at the stage path and is MOVED with the tree. That works
#    when units invoke .venv/bin/python directly (python finds site-packages
#    relative to its own location; verified by moving a copy). Do NOT rely on
#    .venv/bin/pip or other console-script shebangs after the move: they hold
#    the stage path.
#  * DB schema: the live database_schema_version is already 1, which is what
#    2.0.2 expects; no migration. Take a mysqldump anyway. Rollback is code-only.
#  * Swap (services stopped, config files copied from the legacy tree):
#      systemctl stop pyhss-hss pyhss-diameter pyhss-api pyhss-metric ...   (all pyhss-*)
#      ts=$(date +%Y%m%d%H%M%S)
#      mv /opt/pyhss /opt/pyhss.legacy-$ts
#      mv /opt/easycore-stage/pyhss /opt/pyhss
#      for f in config.yaml default_ifc.xml default_sh_user_data.xml; do
#        cp -a /opt/pyhss.legacy-$ts/$f /opt/pyhss/$f; done
#      # rewrite ExecStart to /opt/pyhss/.venv/bin/python, daemon-reload, start
#    Rollback: stop, mv /opt/pyhss /opt/pyhss.easycore-failed; mv /opt/pyhss.legacy-$ts /opt/pyhss;
#      restore the unit files; start.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=pins.env
. "$here/pins.env"

STAGE=/opt/easycore-stage/pyhss
while [ $# -gt 0 ]; do
	case "$1" in
	--stage) STAGE=$2; shift 2 ;;
	*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done

die() { echo "ERROR: $*" >&2; exit 1; }
step() { echo "==STEP:$1=="; }
[ -n "${PYHSS_REPO:-}" ] && [ -n "${PYHSS_REF:-}" ] || die "PYHSS_REPO/PYHSS_REF missing from pins.env"

step installing_build_deps
# The mysqlclient wheel builds against either client library. A host running
# MariaDB already has libmariadb-dev, which CONFLICTS with
# default-libmysqlclient-dev, so only ask for the latter when neither exists.
DEPS="git ca-certificates python3-venv python3-dev build-essential pkg-config libsctp-dev"
if ! dpkg -s libmariadb-dev >/dev/null 2>&1; then DEPS="$DEPS default-libmysqlclient-dev"; fi
missing=
for p in $DEPS; do dpkg -s "$p" >/dev/null 2>&1 || missing="$missing $p"; done
if [ -n "$missing" ]; then
	echo "installing:$missing"
	DEBIAN_FRONTEND=noninteractive apt-get update -q
	# shellcheck disable=SC2086
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing
fi

step fetching_source
rm -rf "$STAGE"
mkdir -p "$STAGE"
git init --quiet "$STAGE"
git -C "$STAGE" fetch --quiet --depth 1 "$PYHSS_REPO" "$PYHSS_REF" || die "fetching $PYHSS_REF from $PYHSS_REPO failed"
git -C "$STAGE" -c advice.detachedHead=false checkout --quiet FETCH_HEAD
got=$(git -C "$STAGE" rev-parse HEAD)
[ "$got" = "$PYHSS_REF" ] || die "fetched $got, expected $PYHSS_REF"

step applying_patches
n=0
for p in "$here"/patches/pyhss/*.patch; do
	b=$(basename "$p")
	git -C "$STAGE" apply --check -p1 "$p" || die "patch $b does not apply cleanly to $PYHSS_REF"
	git -C "$STAGE" apply -p1 "$p"
	echo "applied $b"
	n=$((n + 1))
done
[ "$n" -eq 11 ] || die "expected 11 patches (0001-0011), applied $n"
# Drop git metadata: the stage is a plain tree.
rm -rf "$STAGE/.git"

step creating_venv
python3 -m venv "$STAGE/.venv"
PIP="$STAGE/.venv/bin/pip"
"$PIP" install --quiet --disable-pip-version-check --no-cache-dir -r "$STAGE/requirements.txt" mysqlclient waitress==3.0.2 \
	|| die "pip install failed"

step verifying_imports
# Import the service modules the units run. apiService is only compiled plus
# its third-party imports resolved: importing it runs lib/database.py, which
# waits for (and would probe) a live database, and a build must not touch one.
tmpcfg=$(mktemp /tmp/pyhss-importcheck.XXXXXX.yaml)
trap 'rm -f "$tmpcfg"' EXIT
cp "$STAGE/config.yaml" "$tmpcfg" 2>/dev/null || echo "hss: {}" >"$tmpcfg"
(
	cd "$STAGE"
	PYHSS_CONFIG=$tmpcfg "$STAGE/.venv/bin/python" -I -c '
import sys, os, importlib
sys.path[:0] = [os.path.join("'"$STAGE"'", "lib"), os.path.join("'"$STAGE"'", "services")]
for m in ("hssService", "diameterService", "metricService", "MySQLdb", "waitress", "flask", "flask_restx", "sqlalchemy", "requests"):
    importlib.import_module(m)
    print("import ok:", m)
import py_compile
for f in ("apiService", "databaseService", "logService"):
    py_compile.compile(os.path.join("'"$STAGE"'", "services", f + ".py"), doraise=True)
    print("compile ok:", f)
' ) || die "import check failed"

{
	echo "pyhss_ref=$PYHSS_REF"
	echo "easyims_ref=${EASYIMS_REF:-}"
	echo "patches=$n"
	echo "patches_sha=$(cat "$here"/patches/pyhss/*.patch | sha256sum | cut -c1-12)"
	echo "built=$(date -u +%FT%TZ)"
} >"$STAGE/BUILD_INFO"
step done
