#!/bin/sh
set -eu
src=$(CDPATH='' cd -P "$(dirname "$0")/gui" && pwd)
id=$(sed -n 's/^id = "\(smore-[a-z0-9-]*\)"$/\1/p' "$src/plugin.toml")
case "$id" in ""|*[!a-z0-9-]*) exit 1 ;; esac
dir=${OPENCODE_CONFIG_DIR:-"$HOME/.config/opencode"}/plugins
dest=$dir/$id
owned() {
  [ -L "$dest" ] && [ "$(readlink "$dest")" = "$src" ]
}
case "${1:-install}" in
  install)
    if owned; then exit 0; fi
    if [ -e "$dest" ] || [ -L "$dest" ]; then
      printf 'Another plugin exists at %s\n' "$dest" >&2
      exit 1
    fi
    mkdir -p "$dir"
    ln -s "$src" "$dest"
    ;;
  --uninstall)
    owned || exit 1
    unlink "$dest"
    ;;
  *) printf 'Usage: sh install.sh [--uninstall]\n' >&2; exit 2 ;;
esac
