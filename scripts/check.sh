#!/usr/bin/env bash
# The gate a change must pass before it is pushed: format, lint, typecheck and
# tests. `pnpm run build` and the DCE checks stay in CI, which runs them too.
#
#   scripts/check.sh            everything
#   scripts/check.sh --changed  only the files that differ from the base
#                               branch, committed or not, the tests that
#                               import them and the tests that scan the tree;
#                               typecheck still covers the whole program,
#                               since a type error surfaces far from the edit
#                               that caused it
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

if [[ ${1:-} != --changed ]]; then
  pnpm -s format:check
  pnpm -s lint
  pnpm -s typecheck
  pnpm -s test
  exit 0
fi

# Without a merge base (a shallow clone, no origin/main) committed changes
# cannot be told apart, so check everything rather than pass them unseen.
if ! base=$(git merge-base HEAD origin/main 2>/dev/null || git merge-base HEAD main 2>/dev/null); then
  echo "check: no merge base with main, running the full gate"
  exec "$0"
fi
mapfile -t files < <({
  git -c core.quotePath=off diff --name-only --diff-filter=d "$base"
  git -c core.quotePath=off ls-files --others --exclude-standard
} | sort -u)

if ((${#files[@]} == 0)); then
  echo "check: nothing differs from $(git rev-parse --short "$base")"
  exit 0
fi

# Prettier applies .prettierignore to paths it is handed, so ignored files pass.
pnpm -s exec prettier --check --ignore-unknown "${files[@]}"

mapfile -t code < <(printf '%s\n' "${files[@]}" | grep -E '\.(ts|tsx|js|jsx|mjs|cjs)$' || true)
if ((${#code[@]})); then
  pnpm -s exec eslint --no-warn-ignored "${code[@]}"
fi

pnpm -s typecheck

# A change to what every test loads can break any of them, so run them all.
if printf '%s\n' "${files[@]}" | grep -qE '^(package\.json|pnpm-lock\.yaml|vite\.config\.ts|vitest\.config\.ts|tsconfig\.json|src/test/setup-env\.ts)$'; then
  pnpm -s test
  exit 0
fi

# Some tests read files instead of importing them (vercel.json, the source
# tree), so the import graph alone misses them: those always run.
mapfile -t scanners < <(git grep -l -E 'readdirSync|ls-files|globSync' -- 'src/**/*.test.ts' 'src/**/*.test.tsx')
pnpm -s test:related --passWithNoTests "${files[@]}" "${scanners[@]}"
