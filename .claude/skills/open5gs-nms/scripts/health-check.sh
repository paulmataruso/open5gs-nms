#!/usr/bin/env bash
# open5gs-nms host health check. Run as root ON the host. Exit 1 on any problem.
# Read-only: it restarts nothing.
set -u
fail=0
bad() { echo "  FAIL: $*"; fail=1; }
ok()  { echo "  ok:   $*"; }

echo "== Core stack"
if [[ -r /etc/open5gs-nms/stack.json ]]; then ok "$(tr -d '\n ' < /etc/open5gs-nms/stack.json)"; else echo "  note: no stack.json (reads as legacy)"; fi

echo "== Core network functions (by name)"
down=()
for nf in nrf scp amf smf upf ausf udm udr pcf nssf bsf mme hss pcrf sgwc sgwu sepp; do
  [[ "$(systemctl is-active "open5gs-${nf}d" 2>/dev/null)" == active ]] || down+=("$nf")
done
if ((${#down[@]})); then bad "not active: ${down[*]}"; else ok "17/17 active"; fi

echo "== Failed units"
failed=$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}' | tr '\n' ' ')
if [[ -n "${failed// /}" ]]; then bad "$failed"; else ok "none"; fi

echo "== Module services (installed ones only)"
for u in bind9 named kamailio-pcscf kamailio-icscf kamailio-scscf pyhss-diameter rtpengine \
         osmo-stp osmo-hlr osmo-msc osmo-bsc osmo-mgw osmo-sgsn osmo-hnbgw vectorcore-smsc \
         vectorcore-mms asterisk asterisk-2g strongswan ocs frr kea-dhcp4-server twamp-server chrony; do
  systemctl cat "$u" >/dev/null 2>&1 || continue
  [[ "$(systemctl is-enabled "$u" 2>/dev/null)" == enabled ]] || continue
  s=$(systemctl is-active "$u" 2>/dev/null)
  if [[ "$s" == active ]]; then ok "$u"; else bad "$u is $s"; fi
done

echo "== Containers"
if command -v docker >/dev/null; then
  while read -r name status; do
    # One-shot init containers (cert-init, monitoring-init, genieacs-init)
    # finish with status 0; that is success, not a stopped service.
    case "$status" in *unhealthy*|Restarting*) bad "$name $status" ;; "Exited (0)"*) ok "$name (one-shot, finished)" ;; Exited*) bad "$name $status" ;; *) ok "$name $status" ;; esac
  done < <(docker ps -a --format '{{.Names}} {{.Status}}')
fi

echo "== MongoDB"
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx mongodb; then
  n=$(docker exec mongodb mongo --quiet open5gs --eval 'db.subscribers.count()' 2>/dev/null)
  [[ "$n" =~ ^[0-9]+$ ]] && ok "container up, $n subscribers" || bad "mongodb container not answering"
elif systemctl is-active --quiet mongod; then ok "host mongod active"; else bad "no MongoDB running"; fi

echo "== DNS"
if command -v dig >/dev/null && { systemctl is-active --quiet named 2>/dev/null || systemctl is-active --quiet bind9 2>/dev/null; }; then
  zone=$(grep -hoE '5gc\.mnc[0-9]{3}\.mcc[0-9]{3}\.3gppnetwork\.org' /etc/bind/named.conf.local 2>/dev/null | head -1)
  if [[ -n "$zone" ]]; then
    a=$(dig +short +time=2 +tries=1 @127.0.0.1 "nrf.$zone" A)
    [[ -n "$a" ]] && ok "nrf.$zone -> $a" || bad "nrf.$zone does not resolve"
  else echo "  note: no 5GC zone (core on IP addresses)"; fi
fi

echo "== PLMN"
grep -A3 -m1 'plmn_id' /etc/open5gs/mme.yaml 2>/dev/null | grep -oE '(mcc|mnc): *[^ ]+' | tr '\n' ' '; echo

echo "== OSPF"
if systemctl is-active --quiet frr 2>/dev/null && vtysh -c 'show daemons' 2>/dev/null | grep -qw ospfd; then
  vtysh -c 'show ip ospf neighbor' 2>/dev/null | tail -n +2
  vtysh -c 'show ip ospf neighbor' 2>/dev/null | grep -q Full || bad "no Full OSPF neighbor"
else echo "  note: ospfd not running"; fi

exit $fail
