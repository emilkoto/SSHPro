#!/usr/bin/env bash
# Sets the app version everywhere it is written down.
#   scripts/set-version.sh 0.2.0
set -euo pipefail

version="${1:?uso: scripts/set-version.sh X.Y.Z}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Versión no válida: $version" >&2; exit 1; }
root="$(cd "$(dirname "$0")/.." && pwd)"

# The workspace version (core, crypto and the app crate inherit it).
sed -i.bak -E "/^\[workspace\.package\]/,/^\[/ s/^version = \".*\"/version = \"$version\"/" "$root/Cargo.toml"
sed -i.bak -E "s/^(  \"version\": )\"[^\"]*\"/\1\"$version\"/" \
  "$root/app/src-tauri/tauri.conf.json" "$root/app/package.json"
rm -f "$root/Cargo.toml.bak" "$root/app/src-tauri/tauri.conf.json.bak" "$root/app/package.json.bak"

(cd "$root" && cargo update --workspace --offline >/dev/null 2>&1 || cargo update --workspace >/dev/null)
(cd "$root/app" && npm install --package-lock-only --silent)
echo "Versión $version"
