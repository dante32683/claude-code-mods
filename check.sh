#!/usr/bin/env bash
# Check every mod, or only the folders named: `claude plugin validate --strict` (plugins
# only), the plugin tests (tests/*.test.ts*), and any Python tests (tests/test_*.py).
# With no arguments it also checks the rules build and this machine's setup (hosts/setup.py),
# in a repo that has them (the public copy of this script has neither).
# Usage: ./check.sh [mod ...]    Prints one line per mod and the full log of a failure.
set -uo pipefail
cd "$(dirname "$0")"

mods=("$@")
if [ ${#mods[@]} -eq 0 ]; then
  for d in */.claude-plugin; do mods+=("${d%/.claude-plugin}"); done
fi

# Claude Code 2.1.336's validator warns "claude.ai refuses a plugin with files in its bin/ folder",
# and --strict makes that fatal. These mods load from disk and are never published to claude.ai,
# and bin/ is how their commands reach PATH, so that one warning passes (decided 2026-12-03).
# Every other strict warning stays fatal.
BIN_WARNING='bin: claude.ai refuses a plugin with files in its bin/ folder'

# Exit 0 when a failed `validate --strict` warned only about bin/: the plain validate passes,
# and every line in its "⚠ Found N warning(s):" block is the bin/ warning.
only_bin_warning() {
  local mod=$1 out=$2
  (cd "$mod" && claude plugin validate .) >/dev/null 2>&1 || return 1
  awk -v want="$BIN_WARNING" '
    /^⚠ Found [0-9]+ warnings?:$/ { block = 1; next }
    block && /^ *❯ / { seen++; line = $0; sub(/^ *❯ /, "", line); if (index(line, want) != 1) other++; next }
    block && /^ *$/ && seen { block = 0 }
    END { exit !(seen && !other) }
  ' <<<"$out"
}

log=$(mktemp)
trap 'rm -f "$log"' EXIT
failed=()
for m in "${mods[@]}"; do
  : > "$log"
  ok=1
  # A folder that isn't a plugin (hosts, docs) has only its tests to run.
  if [ -d "$m/.claude-plugin" ]; then
    out=$(cd "$m" && claude plugin validate --strict . 2>&1) || only_bin_warning "$m" "$out" || ok=0
    printf '%s\n' "$out" >>"$log"
  fi
  if compgen -G "$m/tests/*.test.ts*" >/dev/null; then
    # `claude plugin test` exits 0 even when tests fail, so its summary decides.
    out=$(cd "$m" && claude plugin test 2>&1) || ok=0
    printf '%s\n' "$out" >>"$log"
    grep -qE '^ *[1-9][0-9]* fail$|^\(fail\)' <<<"$out" && ok=0
    grep -qE '^ *[0-9]+ pass$' <<<"$out" || ok=0
  fi
  if compgen -G "$m/tests/test_*.py" >/dev/null; then
    (cd "$m" && python -m unittest discover -s tests -p 'test_*.py') >>"$log" 2>&1 || ok=0
  fi
  if [ $ok = 1 ]; then
    echo "pass  $m"
  else
    echo "FAIL  $m"
    sed 's/^/      /' "$log"
    failed+=("$m")
  fi
done

if [ $# -eq 0 ] && [ -f rules/build.py ]; then
  if python rules/build.py --check; then echo "pass  rules"; else echo "FAIL  rules"; failed+=(rules); fi
  # hosts: the per-machine setup list's tests, then this machine against it (plugins, settings, tools).
  if python -m unittest discover -s hosts/tests -p 'test_*.py' >"$log" 2>&1 && python hosts/setup.py --check >>"$log" 2>&1; then
    echo "pass  hosts"
  else
    echo "FAIL  hosts"; sed 's/^/      /' "$log"; failed+=(hosts)
  fi
fi

if [ ${#failed[@]} -gt 0 ]; then
  echo "${#failed[@]} of ${#mods[@]} mods failed: ${failed[*]}"
  exit 1
fi
echo "All ${#mods[@]} mods pass."
