#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

INSTALL_ROOT="${PI_MANAGED_INSTALL_ROOT:-$HOME/.pi/agent/install}"
PI_VER="$(tr -d '[:space:]' < "$INSTALL_ROOT/current-version")"
PI_NM="$INSTALL_ROOT/releases/$PI_VER/node_modules"

if [[ ! -d "$PI_NM" ]]; then
  echo "ERROR: Pi release node_modules missing at $PI_NM" >&2
  exit 1
fi

# 1. Package manifest invariant: host packages must stay in peerDependencies, never dependencies.
node -e '
const fs = require("node:fs");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const forbidden = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"];
for (const dep of forbidden) {
  if (pkg.dependencies && dep in pkg.dependencies) {
    console.error(`INVARIANT FAILED: ${dep} must be in peerDependencies, not dependencies`);
    process.exit(1);
  }
}
'

# 2. Generate version-agile tsconfig pointing to active Pi release types, then run tsc --noEmit.
cat > "$ROOT/.tsconfig.generated.json" <<EOF
{
  "compilerOptions": {
    "target": "ESNext",
    "lib": ["ESNext"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "typeRoots": ["$PI_NM/@types"],
    "paths": {
      "@earendil-works/pi-coding-agent": ["$PI_NM/@earendil-works/pi-coding-agent/dist/index.d.ts"],
      "@earendil-works/pi-tui": ["$PI_NM/@earendil-works/pi-tui/dist/index.d.ts"],
      "@earendil-works/pi-ai": ["$PI_NM/@earendil-works/pi-ai/dist/index.d.ts"],
      "@earendil-works/pi-agent-core": ["$PI_NM/@earendil-works/pi-agent-core/dist/index.d.ts"],
      "typebox": ["$PI_NM/typebox/build/index.d.mts"]
    }
  },
  "include": [
    "extensions/**/*.ts",
    "tests/**/*.ts"
  ]
}
EOF

tsc --noEmit -p "$ROOT/.tsconfig.generated.json"

# 3. Run unit & integration tests (unpiped exit code!).
shopt -s nullglob
TEST_FILES=(tests/*.test.ts)
if [[ ${#TEST_FILES[@]} -eq 0 ]]; then
  echo "ERROR: No tests/*.test.ts files found" >&2
  exit 1
fi
node --import ./tests/_pi-loader.mjs --test --test-timeout=30000 "${TEST_FILES[@]}"
