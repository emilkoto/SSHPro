#!/usr/bin/env bash
# Builds the Windows installer (x64, unsigned) from macOS.
#
# Needs, once:
#   rustup target add x86_64-pc-windows-msvc
#   brew install llvm lld
#   cargo install --locked cargo-xwin
#   Docker Desktop, running
#
# cargo-xwin downloads the Microsoft CRT and Windows SDK on first use; running
# this script accepts their licence (XWIN_ACCEPT_LICENSE).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
target=x86_64-pc-windows-msvc
image=sshpro-makensis

brew_prefix="$(brew --prefix)"
export PATH="$root/scripts/windows:$brew_prefix/opt/llvm/bin:$brew_prefix/opt/lld/bin:$PATH"
export XWIN_ACCEPT_LICENSE=1
export SSHPRO_ROOT="$root"

for tool in clang-cl lld-link llvm-rc cargo-xwin docker; do
  command -v "$tool" >/dev/null || { echo "Falta $tool; mira la cabecera de este script." >&2; exit 1; }
done
docker info >/dev/null 2>&1 || { echo "Docker no está en marcha; abre Docker Desktop." >&2; exit 1; }

# Homebrew's makensis 3.13 crashes on current macOS, so the installer is
# packed by the Linux makensis in a container (scripts/windows/makensis).
docker image inspect "$image" >/dev/null 2>&1 ||
  docker build -t "$image" "$root/scripts/windows"
mkdir -p "$HOME/Library/Caches/tauri"

cd "$root/app"
# Extra arguments go to `tauri build` (scripts/make-update.sh uses this).
npm run tauri build -- --runner cargo-xwin --target "$target" --bundles nsis "$@"

echo
echo "Instalador:"
ls -lh "$root/target/$target/release/bundle/nsis/"*-setup.exe
