#!/usr/bin/env bash
# The Mac half of a desktop release (DP-1, 12-13), run on Chris's Mac once the tag's run (release-windows.yml) has made the GitHub release.
#
#   tools/release-mac.sh vX.Y.Z [--r2-test]          build both dmgs from the tag, check them, upload them to the tag's GitHub release,
#                                                    then start publish-mac.yml (--r2-test: its dry run under test/<run>/mac)
#   tools/release-mac.sh vX.Y.Z --publish-only [--r2-test]   start publish-mac.yml again for files already uploaded
#
# No R2 key is ever on this Mac: publish-mac.yml, on a GitHub runner, checks each file's sha512 and publishes to R2 mac/. No runner either:
# the repo is public, and a self-hosted runner would run anyone's pull request here (after CS-4 a runner may call this same script).
# Builds in a throwaway worktree at the tag (never touches the checkout it is run from), ad-hoc signed with the fuses and the minified
# pack, then: pack-verify and codesign on each .app, each dmg mounted read-only (no Finder window) and detached, and the packed app's
# hidden-run checks with a made-up camera (and vtuber-check when the reel is here). Anything that fails stops it before the upload.
set -euo pipefail
export PATH="$HOME/.local/node24/bin:$PATH"

TAG="${1:-}"
[ $# -gt 0 ] && shift
R2_TEST=false
PUBLISH_ONLY=0
for a in "$@"; do
  case "$a" in
    --r2-test) R2_TEST=true ;;
    --publish-only) PUBLISH_ONLY=1 ;;
    *) echo "unknown option $a"; exit 2 ;;
  esac
done
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: tools/release-mac.sh vX.Y.Z [--r2-test] [--publish-only]"; exit 2; }
[ "$(uname)" = Darwin ] || { echo "the Mac build runs on a Mac"; exit 2; }
V="${TAG#v}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
GH_REPO="$(cd "$REPO" && gh repo view --json nameWithOwner -q .nameWithOwner)"

gh release view "$TAG" --repo "$GH_REPO" > /dev/null || { echo "no GitHub release for $TAG yet: push the tag and let its run finish first"; exit 1; }
dispatch() {
  gh workflow run publish-mac.yml --repo "$GH_REPO" --ref main -f tag="$TAG" -f r2_test="$R2_TEST"
  echo "started publish-mac.yml (tag $TAG, dry run: $R2_TEST): gh run list --workflow publish-mac.yml --repo $GH_REPO"
}
if [ "$PUBLISH_ONLY" = 1 ]; then dispatch; exit 0; fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/lbcbot-mac-release.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)" # /var is /private/var: hdiutil and mount name the real path
MNT="$WORK/mnt"
cleanup() {
  if [ -d "$MNT" ]; then hdiutil detach -quiet "$MNT" 2> /dev/null || hdiutil detach -force -quiet "$MNT" 2> /dev/null || true; fi
  git -C "$REPO" worktree remove --force "$WORK/src" 2> /dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

git -C "$REPO" fetch -q origin "refs/tags/$TAG:refs/tags/$TAG"
git -C "$REPO" worktree add -q --detach "$WORK/src" "$TAG"
cd "$WORK/src"
t0=$(date +%s)
npm ci --no-audit --no-fund > "$WORK/npm-ci.log" 2>&1 || { tail -n 20 "$WORK/npm-ci.log"; exit 1; }
npm version "$V" --no-git-tag-version --allow-same-version > /dev/null
# Two dmgs, arm64 and x64: a universal one needs lipo from Xcode's tools and would be about twice either.
npx electron-builder --mac --publish never > "$WORK/build.log" 2>&1 || { tail -n 40 "$WORK/build.log"; exit 1; }
t1=$(date +%s)

for app in dist/mac-arm64/LBCBot.app dist/mac/LBCBot.app; do
  node tools/pack-verify.js "$app"
  codesign --verify --deep --strict "$app"
  got="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
  [ "$got" = "$V" ] || { echo "$app says $got, not $V"; exit 1; }
done
mkdir -p "$MNT"
for dmg in dist/LBCBot-arm64.dmg dist/LBCBot-x64.dmg; do
  hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$MNT" "$dmg" > /dev/null
  codesign --verify --deep --strict "$MNT/LBCBot.app"
  hdiutil detach -quiet "$MNT"
done
grep -Eq "^version: '?$V'?$" dist/latest-mac.yml || { echo "latest-mac.yml does not name $V"; exit 1; }

# The packed app run hidden (no window on screen), a made-up camera file as Chromium's fake one: never the real camera, no prompt.
PW="${PLAYWRIGHT_CORE:-}"
if [ -z "$PW" ]; then
  npm install --no-save --no-audit --no-fund --prefix "$WORK/pw" playwright-core@1.66.0 > /dev/null
  PW="$WORK/pw/node_modules/playwright-core"
fi
native=dist/mac-arm64
[ "$(uname -m)" = x86_64 ] && native=dist/mac
ASAR="$PWD/$native/LBCBot.app/Contents/Resources/app.asar"
node tools/fake-camera.js "$WORK/camera.y4m"
PLAYWRIGHT_CORE="$PW" CAPTURE_APP="$ASAR" node tools/capture-check.js "$WORK/camera.y4m" > "$WORK/capture-check.log" 2>&1 \
  || { cat "$WORK/capture-check.log"; exit 1; }
echo "capture-check: $(tail -n 1 "$WORK/capture-check.log")"
REEL="${VTUBER_REEL:-$HOME/.lbcbot/vtuber-fixtures/arms-reel.y4m}"
if [ -f "$REEL" ]; then
  PLAYWRIGHT_CORE="$PW" VTUBER_APP="$ASAR" node tools/vtuber-check.js "$REEL" "$WORK/vtout" > "$WORK/vtuber-check.log" 2>&1 \
    || { tail -n 40 "$WORK/vtuber-check.log"; exit 1; }
  echo "vtuber-check: $(tail -n 1 "$WORK/vtuber-check.log")"
else
  echo "vtuber-check skipped: no reel at $REEL"
fi
t2=$(date +%s)

ls -l dist/*.dmg dist/*.dmg.blockmap dist/latest-mac.yml
echo "build $((t1 - t0)) s, checks $((t2 - t1)) s"
gh release upload "$TAG" dist/LBCBot-arm64.dmg dist/LBCBot-x64.dmg dist/LBCBot-arm64.dmg.blockmap dist/LBCBot-x64.dmg.blockmap dist/latest-mac.yml \
  --repo "$GH_REPO" --clobber
dispatch
