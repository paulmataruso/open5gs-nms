#!/bin/sh
# monitoring-init.sh — run once by the `monitoring-init` service before
# Prometheus and Grafana start.
#
#   1. Hands the two data directories to the users the images run as.
#   2. Makes sure Grafana has an admin password file to read
#      (GF_SECURITY_ADMIN_PASSWORD__FILE in docker-compose.yml).
#   3. Seeds Prometheus's generated scrape config (see below).
#
# The admin password:
#   - GF_ADMIN_PASSWORD set in .env  -> that value is used.
#   - otherwise, a fresh install     -> a random password is generated and
#                                       printed once to this container's log.
#   - otherwise, Grafana already has a database -> nothing is generated.
#
# Grafana reads admin_password only when it creates the admin user, which it
# does once, on the first start against an empty database. After that the
# stored password is the one that counts (change it in Grafana's UI or with
# `grafana cli admin reset-admin-password`), so this script never rotates the
# password of a deployment that is already running. An existing Grafana that
# predates this file was initialised with the old compose default, `open5gs`,
# and that is what gets recorded for it.
#
# The file lives inside Grafana's own data directory, readable only by the
# Grafana user, so `docker compose down` / `up` keep it and a backup of the
# data directory carries it along.

set -eu

PROMETHEUS_DATA="${PROMETHEUS_DATA:-/prometheus_data}"
GRAFANA_DATA="${GRAFANA_DATA:-/grafana_data}"
PASSWORD_FILE="$GRAFANA_DATA/.nms-admin-password"
LEGACY_DEFAULT_PASSWORD="open5gs"
GF_ADMIN_USER="${GF_ADMIN_USER:-admin}"
GF_ADMIN_PASSWORD="${GF_ADMIN_PASSWORD:-}"

mkdir -p "$PROMETHEUS_DATA" "$GRAFANA_DATA"

write_password() {
  umask 077
  printf '%s' "$1" > "$PASSWORD_FILE.tmp"
  mv "$PASSWORD_FILE.tmp" "$PASSWORD_FILE"
}

if [ -n "$GF_ADMIN_PASSWORD" ]; then
  write_password "$GF_ADMIN_PASSWORD"
  echo "Grafana admin password: taken from GF_ADMIN_PASSWORD"
elif [ -s "$PASSWORD_FILE" ]; then
  echo "Grafana admin password: unchanged"
elif [ -f "$GRAFANA_DATA/grafana.db" ]; then
  write_password "$LEGACY_DEFAULT_PASSWORD"
  echo "Grafana admin password: Grafana is already initialised, its password is unchanged"
else
  generated="$(tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 24)"
  if [ "${#generated}" -ne 24 ]; then
    echo "Could not generate a Grafana admin password" >&2
    exit 1
  fi
  write_password "$generated"
  echo "════════════════════════════════════════════════════"
  echo "  GRAFANA FIRST RUN — admin password generated"
  echo "  Username : $GF_ADMIN_USER"
  echo "  Password : $generated"
  echo "  Change this password after first login!"
  echo "════════════════════════════════════════════════════"
fi

# ── Prometheus scrape config ──────────────────────────────────────────
# Prometheus reads generated/prometheus.yml, which the backend regenerates on
# every start and every Apply Config. It is git-ignored: the backend used to
# rewrite the TRACKED monitoring/prometheus.yml, which left every deployment
# with a modified file in `git status`, and a later `git pull` that changed
# that file would have been refused.
#
#   - No generated file yet: seed it from monitoring/prometheus.yml. On a
#     host upgrading from a release that wrote that file, it holds the live
#     scrape config, including any job the operator added by hand, so
#     nothing is lost. On a fresh host it is the shipped copy.
#   - Then put monitoring/prometheus.yml back to the shipped copy
#     (prometheus.template.yml, byte-identical to it), so the working tree is
#     clean. The tracked file is kept, unchanged, so the `git pull` that brings
#     this release can never conflict on it.
MONITORING_DIR="${MONITORING_DIR:-/monitoring}"
if [ -d "$MONITORING_DIR" ]; then
  LEGACY="$MONITORING_DIR/prometheus.yml"
  TEMPLATE="$MONITORING_DIR/prometheus.template.yml"
  GENERATED="$MONITORING_DIR/generated/prometheus.yml"
  mkdir -p "$MONITORING_DIR/generated"
  if [ ! -s "$GENERATED" ]; then
    if [ -s "$LEGACY" ]; then src="$LEGACY"; else src="$TEMPLATE"; fi
    cp "$src" "$GENERATED.tmp"
    chmod 644 "$GENERATED.tmp"
    mv "$GENERATED.tmp" "$GENERATED"
    echo "Prometheus config: seeded generated/prometheus.yml from $(basename "$src")"
  fi
  if [ -s "$TEMPLATE" ] && [ -f "$LEGACY" ] && ! cmp -s "$TEMPLATE" "$LEGACY"; then
    cat "$TEMPLATE" > "$LEGACY"
    echo "Prometheus config: restored the shipped prometheus.yml"
  fi
fi

if [ "${SKIP_CHOWN:-0}" != "1" ]; then
  chown -R 65534:65534 "$PROMETHEUS_DATA"
  chown -R 472:472 "$GRAFANA_DATA"
fi
chmod 600 "$PASSWORD_FILE"
echo "Monitoring data directories initialised"
