#!/usr/bin/env bash
# Run inside your hostpanel repo folder. Pushes clean v1.1.4 and moves the v1.1.4 tag.
set -e
git config user.name  >/dev/null || git config user.name  "therealkiranda"
git config user.email >/dev/null || git config user.email "therealkiranda@gmail.com"
git config --global --add safe.directory "$(pwd)" 2>/dev/null || true
rm -f .git/index.lock .git/*.lock 2>/dev/null || true
git fetch origin --tags --force
git reset origin/main                      # keep your files, sync history with origin
git add -A
git commit -m "Fix v1.1.4: remove leftover merge-conflict markers"
git push origin main
git tag -d v1.1.4 2>/dev/null || true
git push origin :refs/tags/v1.1.4 || true  # delete old tag on GitHub
git tag v1.1.4
git push origin v1.1.4                     # re-triggers the release workflow
echo "Done: https://github.com/therealkiranda/hostpanel/actions"
echo "If a broken v1.1.4 release already exists: gh release delete v1.1.4 -y  (or delete it on GitHub > Releases)"
