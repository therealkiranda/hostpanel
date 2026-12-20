# Duplicate PHP-FPM pool: diagnosis, deployment and repair (HostPanel 1.1.7)

Incident: `primelogic.com.np` (Linux user `primelogic`) has a pool file in PHP 8.5 **and** PHP 8.6, both listening on
`/run/php/primelogic.sock`. PHP 8.6 owns the socket, `php8.5-fpm` is `failed` (`Another FPM instance seems to already listen`).
**Do not assume 8.5 is the assigned version until step 1 shows it.** The PHP version stored in the HostPanel database always wins.
Everything below is run as root on the server. Steps 0-1 are read-only.

> Starting the new panel code runs the same repair automatically at panel start. So: copy the files, do NOT restart the panel
> until you have reviewed the dry run (step 3).

## 0. Back up (changes nothing except creating a backup folder)
    B=/root/hp-backup-$(date +%F-%H%M); mkdir -p $B
    cp -a /etc/php/8.4/fpm/pool.d /etc/php/8.5/fpm/pool.d /etc/php/8.6/fpm/pool.d $B/ 2>/dev/null
    cp -a /etc/nginx/sites-available/primelogic.com.np.conf /opt/hostpanel/data/db.json $B/
    cp -a /opt/hostpanel $B/hostpanel-code   # the code, for a quick rollback

## 1. Diagnostic report (read-only)
    jq -r '.sites[] | select(.domain=="primelogic.com.np") | "database: domain=\(.domain) user=\(.user) php=\(.php) type=\(.type)"' /opt/hostpanel/data/db.json
    ls -l /etc/php/*/fpm/pool.d/primelogic.conf
    head -3 /etc/php/8.5/fpm/pool.d/primelogic.conf /etc/php/8.6/fpm/pool.d/primelogic.conf
    grep -n "fastcgi_pass" /etc/nginx/sites-available/primelogic.com.np.conf
    systemctl is-active php8.4-fpm php8.5-fpm php8.6-fpm
    ss -xlpn | grep primelogic.sock
    journalctl -u php8.5-fpm -n 15 --no-pager
    grep -l "primelogic.sock\|\[primelogic\]" /etc/php/*/fpm/pool.d/*.conf    # every file that claims the pool/socket
Decision: let **A** = the `php=` value from the database.
* A = 8.5 -> the repair removes the 8.6 pool and keeps/starts 8.5 (expected final state in your brief).
* A = 8.6 -> the repair removes the 8.5 pool instead. Nothing is "fixed" towards 8.5 unless you change the version in HostPanel first
  (*Manage -> PHP settings*, which now does it safely).
* The php= value is missing or not installed -> stop; nothing is changed automatically.

## 2. Deploy the new code (no restart yet)
    systemctl stop hostpanel                      # not needed for the files, avoids an automatic repair at the next start
    unzip -q hostpanel-1_1_7.zip -d /tmp/hp-new
    rsync -a --exclude data --exclude node_modules /tmp/hp-new/hostpanel/ /opt/hostpanel/
    (cd /opt/hostpanel && node --check lib/sites.js && node --check cli.js)

## 3. Review (read-only)
    hostpanel-cli pools
    hostpanel-cli fix-pools --dry-run
Check that the dry run lists exactly: remove the pool file of the NON-assigned version for primelogic, nothing for other sites,
no `www.conf`, no `hostpanel-pma.conf`. `ORPHAN` lines are informational (they are not touched without `--prune-orphans`).

## 4. Repair (only after you approve step 3)
    hostpanel-cli fix-pools
What it does for primelogic, in this order: backs up the stray file to `/opt/hostpanel/data/pool-backups/`, removes it, tests and reloads
only the PHP version that gave the pool up (releasing the socket), waits for the socket, then tests and starts/reloads the assigned
version. PHP 8.4 and every other website are not touched. No restart of any PHP-FPM service.

## 5. Verify
    for v in 8.4 8.5 8.6; do php-fpm$v -t; done
    systemctl is-active php8.4-fpm php8.5-fpm php8.6-fpm
    ss -xlpn | grep primelogic.sock                # must show php-fpm<A>
    ls /etc/php/*/fpm/pool.d/ | grep -n "www.conf\|hostpanel-pma"   # default + PMA pools still there
    grep -n "fastcgi_pass" /etc/nginx/sites-available/primelogic.com.np.conf   # unchanged: unix:/run/php/primelogic.sock
    nginx -t
    hostpanel-cli pools                            # every line OK, no CONFLICT
    curl -sk -o /dev/null -w "%{http_code}\n" --resolve primelogic.com.np:443:127.0.0.1 https://primelogic.com.np/
    systemctl start hostpanel
Repeat the `curl` (or open the site) for your other websites.

## 6. Rollback
    systemctl stop hostpanel
    cp -a $B/pool.d/primelogic.conf /etc/php/<version>/fpm/pool.d/   # only the file(s) you want back; backups are also in /opt/hostpanel/data/pool-backups/
    systemctl reload php<version>-fpm
    rsync -a --delete --exclude data $B/hostpanel-code/ /opt/hostpanel/ && systemctl start hostpanel

## Manual fallback (only if hostpanel-cli cannot run), assuming step 1 proved A = 8.5
    cp -a /etc/php/8.6/fpm/pool.d/primelogic.conf /root/primelogic-8.6-pool.bak
    rm /etc/php/8.6/fpm/pool.d/primelogic.conf
    php-fpm8.6 -t && systemctl reload php8.6-fpm      # releases the socket; 8.6 keeps serving its other sites
    sleep 2; ss -xlpn | grep primelogic.sock || echo "socket released"
    php-fpm8.5 -t && systemctl reset-failed php8.5-fpm && systemctl start php8.5-fpm
