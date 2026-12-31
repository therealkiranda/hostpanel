#!/usr/bin/env bash
# Run inside your hostpanel repo folder AFTER unzipping hostpanel-1_1_6.zip over it.
# Commits the PHP-FPM duplicate-pool fix as v1.1.6 and pushes main + tag (release workflow starts on the tag).
set -e
grep -q '"version": "1.1.6"' package.json || { echo "package.json is not 1.1.6 - unzip hostpanel-1_1_6.zip over this folder first"; exit 1; }
git config user.name  >/dev/null || git config user.name  "therealkiranda"
git config user.email >/dev/null || git config user.email "therealkiranda@gmail.com"
git config --global --add safe.directory "$(pwd)" 2>/dev/null || true
rm -f .git/index.lock 2>/dev/null || true
git fetch origin --tags --force
git add -A -- . ':!publish.sh'
git commit -m "Release HostPanel v1.1.6: fix duplicate PHP-FPM pools when changing PHP version"
git push origin main
git tag -f v1.1.6
git push origin v1.1.6
echo "Done: https://github.com/therealkiranda/hostpanel/actions"
