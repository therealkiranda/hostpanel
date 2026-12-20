# Repairing a duplicate PHP-FPM pool (HostPanel 1.1.6)

Symptom: `ERROR: Another FPM instance seems to already listen on /run/php/<user>.sock` - the same website pool exists in two PHP versions.
The PHP version stored in the panel database is the authority. Run as root on the server.

## 1. Read the authoritative version (read-only)
    jq -r '.sites[] | select(.domain=="primelogic.com.np") | "\(.domain)  user=\(.user)  php=\(.php)"' /opt/hostpanel/data/db.json
    ls -l /etc/php/*/fpm/pool.d/primelogic.conf
    ss -xlpn | grep primelogic.sock

## 2. Back up (the fix also backs up what it removes, into /opt/hostpanel/data/pool-backups/)
    mkdir -p /root/hp-backup-$(date +%F) && cp -a /etc/php /etc/nginx /opt/hostpanel/data/db.json /root/hp-backup-$(date +%F)/

## 3. Install 1.1.6, restart the panel, then repair
    sudo hostpanel-cli pools                 # DRIFT lines = duplicates
    sudo hostpanel-cli fix-pools --dry-run   # shows what would change, changes nothing
    sudo hostpanel-cli fix-pools             # removes stray pools, reloads ONLY the PHP-FPM versions involved
(The panel also runs the same repair by itself at every start.)

## 4. Verify
    for v in 8.4 8.5 8.6; do php-fpm$v -t; done
    systemctl is-active php8.4-fpm php8.5-fpm php8.6-fpm
    ss -xlpn | grep primelogic.sock          # must show php-fpm<assigned version>
    nginx -t
    sudo hostpanel-cli pools                 # every line OK
