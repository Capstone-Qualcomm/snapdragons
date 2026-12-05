#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

# Run tests at the backend root (shared modules), then each backend package's
# complete test script so package-local tests and setup run in the right folder.
(
  cd "$ROOT/backend"
  node --test *.test.mts
)

for dir in "$ROOT"/backend/*/; do
  if [[ -f "$dir/package.json" ]] && node -e 'const p=require(process.argv[1]); process.exit(p.scripts?.test ? 0 : 1)' "$dir/package.json"; then
    (cd "$dir" && npm test --silent)
  fi
done
