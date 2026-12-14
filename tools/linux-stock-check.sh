#!/usr/bin/env bash
# What a person on this Ubuntu gets from the site's two Linux files (DP-2b, 12-14), on a machine changed only by what the .deb does:
#   - the .deb installs (with its AppArmor profile where the kernel restricts user namespaces), opens its window and its page runs in
#     Chromium's sandbox (seccomp filter on, its own namespaces, no --no-sandbox), --inspect ignored; removing it removes the profile;
#   - the AppImage: where the system lets it make user namespaces, the same sandboxed page; where Ubuntu keeps them from it, the notice
#     (sandboxNotice.js), its text on the terminal, and no page at all.
# Starts its own Xvfb. Screenshots and logs go to <out dir>.
#   tools/linux-stock-check.sh <dir with LBCBot.deb and LBCBot.AppImage> <out dir>
set -uo pipefail
dist="$(cd "$1" && pwd)"
mkdir -p "$2" && out="$(cd "$2" && pwd)"
fail() { echo "FAIL $*"; exit 1; }
restricted="$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo absent)"
echo "== $(lsb_release -ds), kernel $(uname -r), kernel.apparmor_restrict_unprivileged_userns: $restricted"
# The runner image is what we think it is (ubuntu-24.04 restricts, 22.04 doesn't): a different image fails here, not later.
if [ -n "${EXPECT_RESTRICTED:-}" ] && [ "$restricted" != "$EXPECT_RESTRICTED" ]; then fail "expected the restriction at $EXPECT_RESTRICTED, found $restricted"; fi

export DISPLAY=:97
Xvfb :97 -screen 0 1280x800x24 > /dev/null 2>&1 &
xvfb=$!
trap 'kill $xvfb 2> /dev/null' EXIT
for _ in $(seq 1 40); do xwininfo -root > /dev/null 2>&1 && break; sleep 0.25; done

# The first renderer of $1 (a path or mount pattern) within $2 seconds, by pid.
renderer_of() { local p; for _ in $(seq 1 "$2"); do p="$(pgrep -f -- "$1.*--type=renderer" | head -1)"; [ -n "$p" ] && { echo "$p"; return 0; }; sleep 1; done; return 1; }
window_up() { for _ in $(seq 1 "$1"); do xwininfo -root -tree | grep -q '"LBCBot"' && return 0; sleep 1; done; return 1; }
stop_all() { pkill -f -- "$1" || true; for _ in $(seq 1 20); do pgrep -f -- "$1" > /dev/null || return 0; sleep 0.5; done; pkill -9 -f -- "$1" || true; }
# Chromium's sandbox on a renderer: no --no-sandbox, a seccomp filter (mode 2), and a user or pid namespace of its own.
sandboxed() {
  local p="$1"
  if tr '\0' ' ' < "/proc/$p/cmdline" | grep -q -- '--no-sandbox'; then echo "renderer $p has --no-sandbox"; return 1; fi
  grep -q '^Seccomp:[[:space:]]*2' "/proc/$p/status" || { echo "renderer $p: $(grep '^Seccomp:' "/proc/$p/status")"; return 1; }
  if [ "$(sudo readlink "/proc/$p/ns/user")" = "$(readlink /proc/self/ns/user)" ] && [ "$(sudo readlink "/proc/$p/ns/pid")" = "$(readlink /proc/self/ns/pid)" ]; then
    echo "renderer $p shares this shell's user and pid namespaces"; return 1
  fi
  echo "renderer $p: seccomp 2, user ns $(sudo readlink "/proc/$p/ns/user") (this shell $(readlink /proc/self/ns/user))"
}

echo "== the .deb"
sudo apt-get install -y -qq "$dist/LBCBot.deb" > "$out/deb-install.log" 2>&1 || { tail -30 "$out/deb-install.log"; fail "the .deb didn't install"; }
grep -i 'apparmor' "$out/deb-install.log" || true
ls -l /opt/LBCBot/chrome-sandbox
grep '^Exec=' /usr/share/applications/lbcbot-desktop.desktop
grep '^Exec=' /usr/share/applications/lbcbot-desktop.desktop | grep -q -- '--no-sandbox' && fail "the menu entry turns the sandbox off"
if [ "$restricted" = 1 ]; then
  [ -f /etc/apparmor.d/lbcbot-desktop ] || fail "no AppArmor profile at /etc/apparmor.d/lbcbot-desktop"
  cat /etc/apparmor.d/lbcbot-desktop
  sudo grep -q '^lbcbot-desktop ' /sys/kernel/security/apparmor/profiles || fail "the profile isn't loaded"
fi
/opt/LBCBot/lbcbot-desktop --inspect=9339 > "$out/deb-app.log" 2>&1 &
r="$(renderer_of /opt/LBCBot/lbcbot-desktop 60)" || { tail -40 "$out/deb-app.log"; fail "the .deb's app opened no page in 60 s"; }
window_up 30 || fail "the .deb's app showed no LBCBot window"
sandboxed "$r" || fail "the .deb's page runs without the sandbox"
[ "$(ss -ltnH 'sport = :9339' | wc -l)" = 0 ] || fail "--inspect opened a debugger port"
sleep 3   # a settled frame for the picture only; every check above waited on its own condition
import -window root "$out/deb.png" || true
stop_all /opt/LBCBot/lbcbot-desktop
echo "PASS the .deb opens its window with its page in the sandbox"
sudo apt-get remove -y -qq lbcbot-desktop > "$out/deb-remove.log" 2>&1 || fail "the .deb didn't remove"
[ ! -e /etc/apparmor.d/lbcbot-desktop ] || fail "removing the .deb left its profile"
! sudo grep -q '^lbcbot-desktop ' /sys/kernel/security/apparmor/profiles || fail "removing the .deb left its profile loaded"
echo "PASS removing the .deb removes its profile"

echo "== the AppImage"
work="$(mktemp -d)"
cp "$dist/LBCBot.AppImage" "$work/LBCBot.AppImage" && chmod +x "$work/LBCBot.AppImage"
"$work/LBCBot.AppImage" > "$out/appimage-app.log" 2>&1 &
if [ "$restricted" = 1 ]; then
  for _ in $(seq 1 60); do grep -q "can't start safely from the AppImage" "$out/appimage-app.log" && break; sleep 1; done
  grep -q "can't start safely from the AppImage" "$out/appimage-app.log" || { tail -30 "$out/appimage-app.log"; fail "no notice from the AppImage in 60 s"; }
  window_up 30 || fail "the notice showed no window"
  sleep 3   # the picture only; also gives a page time to appear if one were (wrongly) started
  [ -z "$(pgrep -f -- '\.mount_LBCBot.*--type=renderer')" ] || fail "the AppImage loaded a page without the sandbox"
  import -window root "$out/appimage-notice.png" || true
  cat "$out/appimage-app.log"
  echo "PASS the AppImage, kept from the sandbox, says why and loads no page"
else
  r="$(renderer_of '\.mount_LBCBot' 60)" || { tail -40 "$out/appimage-app.log"; fail "the AppImage opened no page in 60 s"; }
  window_up 30 || fail "the AppImage showed no LBCBot window"
  sandboxed "$r" || fail "the AppImage's page runs without the sandbox"
  sleep 3   # the picture only
  import -window root "$out/appimage.png" || true
  echo "PASS the AppImage opens its window with its page in the sandbox"
fi
stop_all '\.mount_LBCBot'
rm -rf "$work"
echo "ALL PASS"
