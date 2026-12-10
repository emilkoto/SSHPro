#!/usr/bin/env bash
# Builds the signed update packages of the current version and lays them out
# as the backend serves them (server/README.md, "Actualizaciones de la app").
#
#   scripts/make-update.sh [--notes "Qué cambia"] [--only macos|windows]
#
# Result: dist/updates/ with manifest.json and one package per platform.
# Publish it by copying that folder's CONTENT into the server's updates/
# directory, for example:
#
#   rsync -a dist/updates/ usuario@servidor:/opt/sshpro/updates/
#
# The packages are signed with the private key in
# ~/.tauri/sshpro-updater.key (or $SSHPRO_UPDATER_KEY). Installed apps accept
# only updates signed with it: keep a backup, and never put it on the server.
# The Windows package needs what scripts/build-windows.sh needs.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
notes=""
only=""
while [ $# -gt 0 ]; do
  case "$1" in
    --notes) notes="${2:?--notes necesita un texto}"; shift 2 ;;
    --only) only="${2:?--only necesita macos o windows}"; shift 2 ;;
    *) echo "Opción desconocida: $1" >&2; exit 1 ;;
  esac
done

key="${SSHPRO_UPDATER_KEY:-$HOME/.tauri/sshpro-updater.key}"
[ -f "$key" ] || { echo "No encuentro la clave de firma en $key" >&2; exit 1; }
export TAURI_SIGNING_PRIVATE_KEY="$key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

version="$(sed -nE 's/^  "version": "([^"]+)".*/\1/p' "$root/app/src-tauri/tauri.conf.json")"
[ -n "$version" ] || { echo "No pude leer la versión" >&2; exit 1; }
artifacts='{"bundle":{"createUpdaterArtifacts":true}}'
out="$root/dist/updates"
rm -rf "$out"
mkdir -p "$out"
platforms=()

# add <platform> <package> : copies the package and records its signature.
add() {
  local platform="$1" source="$2" name
  [ -f "$source" ] && [ -f "$source.sig" ] || { echo "Falta $source o su firma" >&2; exit 1; }
  name="$3"
  cp "$source" "$out/$name"
  platforms+=("$platform" "$name" "$(cat "$source.sig")")
}

if [ -z "$only" ] || [ "$only" = macos ]; then
  arch="$(uname -m)"
  [ "$arch" = arm64 ] && arch=aarch64
  (cd "$root/app" && npm run tauri build -- --bundles app --config "$artifacts")
  add "darwin-$arch" "$root/target/release/bundle/macos/SSHPro.app.tar.gz" \
    "SSHPro_${version}_${arch}.app.tar.gz"
fi

if [ -z "$only" ] || [ "$only" = windows ]; then
  "$root/scripts/build-windows.sh" --config "$artifacts"
  add "windows-x86_64" \
    "$root/target/x86_64-pc-windows-msvc/release/bundle/nsis/SSHPro_${version}_x64-setup.exe" \
    "SSHPro_${version}_x64-setup.exe"
fi

VERSION="$version" NOTES="$notes" python3 - "$out/manifest.json" "${platforms[@]}" <<'PY'
import datetime, json, os, sys
path, rest = sys.argv[1], sys.argv[2:]
manifest = {
    "version": os.environ["VERSION"],
    "notes": os.environ["NOTES"],
    "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "platforms": {
        rest[i]: {"file": rest[i + 1], "signature": rest[i + 2]}
        for i in range(0, len(rest), 3)
    },
}
with open(path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY

echo
echo "Actualización $version lista en $out:"
ls -lh "$out"
