#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: lab.sh up [--up-rate 8mbit] [--down-rate 40mbit]
       lab.sh down
       lab.sh run <script> [args ...]

Run as root inside the lab VM. NODE_BIN may be an absolute path to Node.
EOF
}

state=/run/tracvpn-congestion-lab

shape() {
  local ns=$1 dev=$2 rate=$3
  local cmd=(ip netns exec "$ns" tc qdisc add dev "$dev" root netem rate "$rate" delay 20ms limit 1000)
  printf '%s\n' "${cmd[*]}"
  "${cmd[@]}"
  ip netns exec "$ns" tc qdisc show dev "$dev"
}

up() {
  local upstream=8mbit downstream=40mbit
  while (($#)); do
    case "$1" in
      --up-rate) upstream=${2:?missing uplink rate} ;;
      --down-rate) downstream=${2:?missing downlink rate} ;;
      *) usage >&2; return 2 ;;
    esac
    shift 2
  done
  if [[ ! $upstream =~ ^[1-9][0-9]*(kbit|mbit|gbit)$ || ! $downstream =~ ^[1-9][0-9]*(kbit|mbit|gbit)$ ]]; then
    echo 'Rates must be positive integers followed by kbit, mbit or gbit.' >&2
    return 2
  fi
  if [[ -e /run/netns/tvclient || -e /run/netns/tvexit ]]; then
    echo 'tvclient or tvexit already exists.' >&2
    return 1
  fi
  mkdir "$state"
  trap 'down' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  ip netns add tvclient
  ip netns add tvexit
  ip -n tvclient link add tvc0 type veth peer name tve0 netns tvexit
  ip -n tvclient address add 10.77.0.1/24 dev tvc0
  ip -n tvexit address add 10.77.0.2/24 dev tve0
  ip -n tvclient link set lo up
  ip -n tvexit link set lo up
  ip -n tvclient link set tvc0 up
  ip -n tvexit link set tve0 up
  shape tvclient tvc0 "$upstream"
  shape tvexit tve0 "$downstream"
  trap - EXIT INT TERM
}

down() {
  [[ -d $state ]] || return 0
  local ns pid pids attempt
  for ns in tvclient tvexit; do
    [[ -e /run/netns/$ns ]] || continue
    pids=$(ip netns pids "$ns")
    if [[ -n $pids ]]; then
      for pid in $pids; do kill -TERM "$pid" 2>/dev/null || true; done
      for ((attempt=0; attempt<50; attempt++)); do
        sleep 0.1
        pids=$(ip netns pids "$ns")
        [[ -n $pids ]] || break
      done
      for pid in $pids; do kill -KILL "$pid" 2>/dev/null || true; done
    fi
    ip netns delete "$ns"
  done
  rmdir "$state"
}

case "${1:-}" in
  up|down|run) ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
if ((EUID != 0)); then
  echo 'Run lab.sh as root inside the lab VM.' >&2
  exit 1
fi

command=$1
shift
case "$command" in
  up) up "$@" ;;
  down) (($# == 0)) || { usage >&2; exit 2; }; down ;;
  run) (($# > 0)) || { usage >&2; exit 2; }; exec ip netns exec tvclient "${NODE_BIN:-node}" "$@" ;;
esac
