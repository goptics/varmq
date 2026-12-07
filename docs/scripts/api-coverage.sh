#!/usr/bin/env bash
# Fails when an exported identifier of the varmq package is never mentioned in
# the docs. An identifier counts as covered when it appears in backticks,
# `Name`, `Name(`, `Name[T]` or qualified like `worker.Name()`, or in a
# pkg.go.dev anchor link, #Name or #Type.Method. A bare word does not count,
# and neither does code inside a fenced block.
#
# The API is read from the varmq release docs/examples/go.mod pins, the one the
# docs describe, not from the source at the repo root.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
cd "$(git rev-parse --show-toplevel)"

pkg=github.com/goptics/varmq
docs="docs/src/content/docs/(go)"

# One "name<TAB>label" line per exported identifier, read from `go doc -all`:
# funcs, types, single const/var lines, every name in a const or var group
# (go doc -short collapses those), and the methods of each interface. A name
# whose doc says Deprecated: is skipped: the site shows only the current API.
# go doc does not fetch modules, so download the pinned one first.
wanted() {
  (cd docs/examples && go mod download "$pkg" && go doc -all "$pkg") | awk -F'\t' '
    function flush() { if (pend != "" && !dep) print pend; pend = ""; dep = 0 }
    /^func [A-Z]/      { flush(); split($0, a, /[ (\[]/); pend = a[2] "\t" a[2]; next }
    /^type [A-Z]/      { flush(); split($0, a, /[ \[]/);  pend = a[2] "\t" a[2]
                         iface = ($0 ~ / interface \{$/) ? a[2] : ""; next }
    /^(const|var) [A-Z]/ { flush(); split($0, a, /[ ,]/); pend = a[2] "\t" a[2]; next }
    /^(const|var) \($/ { flush(); group = 1; next }
    /^\)$/             { group = 0; next }
    /^}$/              { iface = ""; next }
    /^    Deprecated:/ { dep = 1; next }
    /^\t\/\/ Deprecated:/ { mdep = 1; next }
    group && /^\t[A-Z]/ { split($0, a, /[ \t]/); print a[2] "\t" a[2]; next }
    iface != "" && /^\t[A-Z][A-Za-z0-9_]*\(/ {
      split($0, a, /[\t(]/); if (!mdep) print a[2] "\t" iface "." a[2]; mdep = 0
    }
    END { flush() }' |
    # ponytail: handles only the deprecated binders return; drop once their types say Deprecated: too.
    grep -vE '^(PersistentQueue|PersistentPriorityQueue|DistributedQueue|DistributedPriorityQueue)[[:space:]]'
}

# Every name the docs mention, one per line. awk drops fenced blocks first.
covered=$(find "$docs" -type f -name '*.md*' -exec awk '
    FNR == 1 { fence = 0 }
    /^[ \t]*```/ { fence = !fence; next }
    !fence' {} + |
  grep -oE \
  -e '`([A-Za-z0-9_]+\.)*[A-Za-z_][A-Za-z0-9_]*[`(\[]' \
  -e "pkg\.go\.dev/${pkg}#([A-Za-z0-9_]+\.)?[A-Za-z_][A-Za-z0-9_]*" |
  sed -E 's/[`(\[]$//; s/^.*[`.#]//' | sort -u)

# Read into a variable first, so a failing `go doc` stops the script instead of
# leaving an empty list that would pass.
names=$(wanted | sort -u -t$'\t' -k1,1)
if [[ -z $names ]]; then
  echo "API coverage: go doc listed no identifiers for $pkg." >&2
  exit 1
fi

missing=()
while IFS=$'\t' read -r name label; do
  if ! grep -qxF "$name" <<<"$covered"; then
    missing+=("$label")
  fi
done <<<"$names"

# A version the pages name, in `go get ...@v` or a source link, must be the
# pinned one, so a Dependabot bump fails here until the pages are updated.
version=$(cd docs/examples && go list -m -f '{{.Version}}' "$pkg")
# grep exits 1 when the pages name no version, which passes; 2 means the scan failed.
named=$({ grep -rhoE "goptics/varmq(@|/blob/)v[0-9]+\.[0-9]+\.[0-9]+" "$docs" || [[ $? -eq 1 ]]; } | sed -E 's/.*[@/]//' | sort -u)
if [[ -n $named && $named != "$version" ]]; then
  echo "API coverage: the pages name varmq" $named "but docs/examples pins $version." >&2
  exit 1
fi

if ((${#missing[@]} > 0)); then
  echo "API coverage: ${#missing[@]} exported identifiers of $pkg are not documented:" >&2
  printf '  %s\n' "${missing[@]}" >&2
  exit 1
fi
echo "API coverage: every exported identifier of $pkg is documented."
