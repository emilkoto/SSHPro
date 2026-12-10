#!/usr/bin/env bash
# Builds the Android app and signs it for installing on phones directly.
#
#   scripts/build-android.sh
#
# Result: dist/android/SSHPro-<version>.apk
#
# The APK is signed with the key in ~/.android/sshpro-release.jks (or
# $SSHPRO_ANDROID_KEYSTORE), alias "sshpro"; its password is asked for here and
# never stored. Android only installs an update over an app signed with the
# same key: keep a backup of that file, and keep it out of the repository.
#
# Needs the Android SDK and NDK (ANDROID_HOME, NDK_HOME), a JDK, the Rust
# Android targets, and the Android project created once with
# `npx tauri android init` in app/.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
keystore="${SSHPRO_ANDROID_KEYSTORE:-$HOME/.android/sshpro-release.jks}"
[ -f "$keystore" ] || { echo "No está la clave de firma: $keystore" >&2; exit 1; }

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
[ -n "${NDK_HOME:-}" ] || NDK_HOME="$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)"
export NDK_HOME
[ -n "${JAVA_HOME:-}" ] || JAVA_HOME="$(/usr/libexec/java_home)"
export JAVA_HOME
build_tools="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"

project="$root/app/src-tauri/gen/android"
[ -d "$project" ] || { echo "Falta el proyecto Android: ejecuta 'npx tauri android init' en app/" >&2; exit 1; }
# The generated project is not in the repository: its launcher icons are.
cp -R "$root/app/src-tauri/icons/android/" "$project/app/src/main/res/"

(cd "$root/app" && npx tauri android build --target aarch64 --apk)

version="$(sed -n 's/^ *"version": *"\(.*\)",*$/\1/p' "$root/app/src-tauri/tauri.conf.json" | head -1)"
unsigned="$project/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk"
out="$root/dist/android"
mkdir -p "$out"
aligned="$(mktemp -t sshpro-apk)"
trap 'rm -f "$aligned"' EXIT

"$build_tools/zipalign" -f -p 4 "$unsigned" "$aligned"
"$build_tools/apksigner" sign --ks "$keystore" --ks-key-alias sshpro \
  --out "$out/SSHPro-$version.apk" "$aligned"
rm -f "$out/SSHPro-$version.apk.idsig"
"$build_tools/apksigner" verify --print-certs "$out/SSHPro-$version.apk" | head -2
echo "→ $out/SSHPro-$version.apk"
