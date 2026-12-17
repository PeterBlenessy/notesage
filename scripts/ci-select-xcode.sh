#!/usr/bin/env bash
# Make Xcode 26 the active Xcode on a CI runner whose default is older.
#
# Every macOS job in `.github/workflows/test.yml` runs this first. On the
# primary runners (macOS 26) the default already is Xcode 26, and this does
# nothing. On the `macos-15` BACKUP runners the default is Xcode 16, with
# Xcode 26 installed beside it: the backup jobs exist to stand in for the
# primary ones when no macOS 26 runner can be had, and they only stand in for
# them if they build with the same Xcode major.
#
# XCODE_APPS_DIR and XCODE_WANTED_MAJOR exist for the unit test
# (`src/lib/__tests__/macos-backup-ci.test.ts`), which runs this against a
# made-up Applications folder.
set -euo pipefail

apps_dir="${XCODE_APPS_DIR:-/Applications}"
wanted="${XCODE_WANTED_MAJOR:-26}"

current="$(xcodebuild -version | awk 'NR==1 { split($2, v, "."); print v[1] }')"
case "$current" in
  ''|*[!0-9]*) echo "::error::Could not read the active Xcode version."; exit 1 ;;
esac

if [ "$current" -ge "$wanted" ]; then
  echo "Xcode $current is active; nothing to select."
  exit 0
fi

# The newest installed Xcode of the wanted major. Runner images name them
# `Xcode_26.3.app` (and `Xcode_26.3.0.app`, a link to the same thing).
# Betas and release candidates are left out: the primary runners build with
# a released Xcode.
newest="$(find "$apps_dir" -maxdepth 1 -name "Xcode_${wanted}*.app" \
  ! -iname '*beta*' ! -iname '*candidate*' 2>/dev/null | sort -V | tail -1)"
if [ -z "$newest" ]; then
  echo "::error::Xcode $current is active and no Xcode $wanted is installed in $apps_dir."
  exit 1
fi

echo "Xcode $current is active; selecting $newest."
sudo xcode-select -s "$newest/Contents/Developer"
xcodebuild -version
