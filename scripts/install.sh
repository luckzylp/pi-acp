#!/usr/bin/env bash
# Install the pi-acp prebuilt binary on Linux or macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/luckzylp/pi-acp/main/scripts/install.sh | bash
#   curl -fsSL .../install.sh | bash -s -- --version 0.4.0
#
# The binary is self-contained (Bun runtime embedded): no Node.js, npm or node_modules
# needed. `pi` itself is a separate install — see the README.
set -euo pipefail

REPO="luckzylp/pi-acp"
BIN_NAME="pi-acp"

err() {
  printf 'pi-acp: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Install the pi-acp prebuilt binary (Linux/macOS).

Usage: install.sh [options]

Options:
  -v, --version <version>  Release to install (e.g. 0.4.0). Default: latest.
      --dir <path>         Install directory. Default: ~/.local/bin (Linux),
                           /usr/local/bin when writable (macOS), else ~/.local/bin.
  -h, --help               Show this help.

Environment:
  PI_ACP_VERSION           Same as --version.
  PI_ACP_INSTALL_DIR       Same as --dir.
EOF
}

version="${PI_ACP_VERSION:-}"
install_dir="${PI_ACP_INSTALL_DIR:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    -v | --version)
      [ $# -ge 2 ] || err "--version needs a value"
      version="$2"
      shift 2
      ;;
    --dir)
      [ $# -ge 2 ] || err "--dir needs a value"
      install_dir="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      err "unknown argument: $1 (see --help)"
      ;;
  esac
done

case "$(uname -s)" in
  Linux) os="linux" ;;
  Darwin) os="darwin" ;;
  *) err "unsupported OS: $(uname -s) — use scripts/install.ps1 on Windows" ;;
esac

case "$(uname -m)" in
  x86_64 | amd64) arch="x64" ;;
  arm64 | aarch64) arch="arm64" ;;
  *) err "unsupported architecture: $(uname -m)" ;;
esac

if [ -z "$install_dir" ]; then
  # macOS convention for CLI tools is /usr/local/bin; fall back to a user dir when
  # that is not writable, so the script never needs sudo.
  if [ "$os" = "darwin" ] && [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
    install_dir="/usr/local/bin"
  else
    install_dir="${HOME}/.local/bin"
  fi
fi

asset="pi-acp-${os}-${arch}"
if [ -n "$version" ]; then
  url="https://github.com/${REPO}/releases/download/v${version#v}/${asset}"
else
  url="https://github.com/${REPO}/releases/latest/download/${asset}"
fi

printf 'Installing %s (%s) to %s\n' "$BIN_NAME" "$asset" "$install_dir"

mkdir -p "$install_dir"
tmp="$(mktemp "${install_dir}/.${BIN_NAME}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

if command -v curl >/dev/null 2>&1; then
  curl -fsSL --retry 3 --retry-delay 1 -o "$tmp" "$url" || err "download failed: $url"
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$tmp" "$url" || err "download failed: $url"
else
  err "curl or wget is required"
fi

chmod 0755 "$tmp"
mv -f "$tmp" "${install_dir}/${BIN_NAME}"
trap - EXIT

installed="$("${install_dir}/${BIN_NAME}" --version 2>/dev/null || true)"
[ -n "$installed" ] || err "the installed binary did not run: ${install_dir}/${BIN_NAME}"

printf 'Installed %s %s\n' "$BIN_NAME" "$installed"

case ":${PATH}:" in
  *":${install_dir}:"*) ;;
  *)
    printf '\n%s is not on your PATH. Add it to your shell profile:\n' "$install_dir"
    printf '  export PATH="%s:$PATH"\n' "$install_dir"
    ;;
esac

cat <<EOF

Next steps:
  1. Install pi if you have not already:
       npm install -g @earendil-works/pi-coding-agent
  2. Point your ACP client at "${install_dir}/${BIN_NAME}" as a custom agent.
EOF
