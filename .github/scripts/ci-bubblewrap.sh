#!/usr/bin/env bash
set -euo pipefail

# Only the disposable Ubuntu runners need this setup. Keep the system restriction on.
if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo 'This setup only runs on GitHub-hosted runners.' >&2
  exit 1
fi
grep -qx 'ID=ubuntu' /etc/os-release
grep -qx 'VERSION_ID="24.04"' /etc/os-release
test "$(command -v bwrap)" = /usr/bin/bwrap
test "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" = 1

# Ubuntu lets Bubblewrap set up the namespace, then denies capabilities to its children.
# Take only that profile from the signed archive. A changed policy needs another review.
cd "$(mktemp -d "$RUNNER_TEMP/bwrap.XXXXXXXX")"
apt-get download apparmor-profiles
profile=$(dpkg-deb --fsys-tarfile apparmor-profiles_*.deb |
  tar -xOf - ./usr/share/apparmor/extra-profiles/bwrap-userns-restrict)
digest=11d39094f044f0cda0febb3ad517b830301da6b2ce929664af09ee9e4dd264f9
if [ "$(printf '%s\n' "$profile" | sha256sum)" != "$digest  -" ]; then
  echo 'The Ubuntu Bubblewrap profile differs from the one I reviewed.' >&2
  exit 1
fi
for name in bwrap-userns-restrict unpriv_bwrap; do
  sudo test ! -s "/etc/apparmor.d/local/$name"
done

# Feed the checked bytes to the parser. Adding fails if a profile already owns either name.
printf '%s\n' "$profile" | sudo /usr/sbin/apparmor_parser --add --skip-cache
for name in bwrap unpriv_bwrap; do
  sudo grep -Fx "$name (enforce)" /sys/kernel/security/apparmor/profiles
done
test "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" = 1
