#!/usr/bin/env bash
# Run on the static file host. Only the symlink change affects live traffic.
set -euo pipefail
cd /srv/momo-download
exec 9>.publish.lock
flock -x 9
release=$1
expected=$2
[[ "$release" =~ ^[0-9]+-[0-9]+$ ]]
incoming="incoming/$release"
snapshot="releases/$release"
test ! -e "$snapshot"
test -f "$incoming/manifests/catalog.json"
test -s "$incoming/index.html"
test -s "$incoming/SHA256SUMS"
(cd "$incoming" && sha256sum --check --quiet SHA256SUMS)
if [[ -d runtime-ready ]]; then
  test -s runtime-ready/SHA256SUMS
  test -d runtime-ready/runtime
  (cd runtime-ready && sha256sum --check --quiet SHA256SUMS)
fi
if [[ -e current ]]; then
  actual=$(sha256sum current/manifests/catalog.json | cut -d' ' -f1)
  [[ "$actual" == "$expected" ]] || { echo "The live catalog changed. Rebuild against the new catalog."; exit 1; }
else
  [[ "$expected" == initial ]]
fi
mkdir -p releases
mkdir "$snapshot"
if [[ -d current ]]; then
  cp -al current/. "$snapshot/"
fi
# Unlink each target before replacing it, preserving every previous hard link.
cp -a --remove-destination "$incoming/." "$snapshot/"
if [[ -d runtime-ready ]]; then
  cp -a --remove-destination runtime-ready/runtime "$snapshot/"
  cp --remove-destination runtime-ready/SHA256SUMS "$snapshot/runtime.SHA256SUMS"
fi
(cd "$snapshot" && sha256sum --check --quiet SHA256SUMS)
if [[ -e "$snapshot/runtime.SHA256SUMS" ]]; then
  (cd "$snapshot" && sha256sum --check --quiet runtime.SHA256SUMS)
fi
ln -s "$snapshot" "current-$release"
mv -Tf "current-$release" current
rm -r -- "$incoming"
