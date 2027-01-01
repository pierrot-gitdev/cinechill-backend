#!/bin/bash
# Lance une campagne en parts parallèles.
#   ./pool.sh <campagne> <parts> [propositions par part]
cd "$(dirname "$0")" || exit 1
out="${SIM_DATA:-$HOME/.cache/cinechill-simulation}/out"
mkdir -p "$out" && rm -f "$out/$1"-*
for part in $(seq 0 $(($2 - 1))); do
  node run.cjs "$1" "$part" "$2" $3 > "$out/$1-$part.txt" 2>&1 &
done
wait
cat "$out/$1"-*.txt
