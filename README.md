# 🚀 HostPanel 1.1.9

![Ubuntu](https://img.shields.io/badge/Ubuntu-E95420?style=for-the-badge&logo=ubuntu&logoColor=white)
![Nginx](https://img.shields.io/badge/Nginx-009639?style=for-the-badge&logo=nginx&logoColor=white)
![PHP](https://img.shields.io/badge/PHP-777BB4?style=for-the-badge&logo=php&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![MariaDB](https://img.shields.io/badge/MariaDB-003545?style=for-the-badge&logo=mariadb&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)
![Let's Encrypt](https://img.shields.io/badge/Let's%20Encrypt-003A70?style=for-the-badge&logo=letsencrypt&logoColor=white)

> A multi-tenant hosting control panel for **Ubuntu + Nginx + PHP-FPM + MariaDB + PM2**.
> *Think "CloudPanel / cPanel, but open, minimal, and entirely yours."*

---

## 📌 Overview

HostPanel gives you absolute control over your web server without the bloat of traditional panels. It provides automated security, effortless SSL provisioning, background backup routines, and isolated site environments—all optimized for low-resource VPS setups.

- 🌐 **Websites & Proxies:** Native support for PHP / WordPress, Laravel, or custom reverse-proxies (Node.js, Python, Go, etc.).
- 🔒 **SSL:** Free Let's Encrypt certificates, issued with one click from each website's SSL card (auto-renewing afterwards).
- 🎯 **Custom Panel Domain:** Run your control panel securely under `https://panel.yourdomain.com` with valid certificates alongside standard direct port access (`IP:8443`).
- 📁 **File & Site Management:** Built-in web File Manager, 1GB upload limit, embedded code editor, and dedicated Linux SSH users for every website, with isolated home directories and per-user package environments.
- 🧩 **App Installer:** one-click WordPress (and Laravel) on a new or existing site — website, database, configuration and first admin created for you.
- 💾 **Backups & Recovery:** Scheduled or manual backups, easy multi-point restores, and off-server destination sync powered by `rclone`.
- 🛡️ **Hardened Security:** Security score analysis, Fail2ban integration, UFW status monitoring, 2FA authentication, activity audit logging, and automated updates.

---

## ⚙️ System Requirements

| Requirement | Specification |
| :--- | :--- |
| **OS** | Fresh installation of **Ubuntu 22.04 LTS / 24.04 LTS / 26.04 LTS** |
| **Resources** | Minimum **1 GB RAM** |
| **Access** | `root` or a user with elevated `sudo` privileges via SSH |
| **Inbound Ports** | Open ports: **`22`**, **`80`**, **`443`**, and **`8443`** |

> [!TIP]
> **First time installing?** Take a server **snapshot** prior to running the installer so you can easily roll back if necessary.

---

## ⚡ Quick Start & Installation

The installation routine takes approximately 5–10 minutes and automatically configures Nginx, PHP-FPM, MariaDB (bound to localhost), Certbot, Fail2ban, UFW, security updates, swap memory, and the core panel application.

### 1. Upload Assets
From your local terminal or Termux, upload the release package to your server:
```bash
scp hostpanel-1.0.12.zip root@YOUR_SERVER_IP:/root/
```

### 2. Execute Installer
Connect via SSH and execute the setup script:
```bash
ssh root@YOUR_SERVER_IP
apt-get update && apt-get install -y unzip
unzip hostpanel-1.0.12.zip
cd hostpanel
sudo bash install.sh
```

Upon completion, your terminal will display your initial login details:
```text
Open:           https://YOUR_SERVER_IP:8443
Panel user:     admin
Panel password: <generated-password>
```
*(Credentials are temporarily mirrored at `/root/hostpanel-credentials.txt` until changed.)*

### 3. Initial Configuration
1. Navigate to `https://YOUR_SERVER_IP:8443` in your browser. *(Bypass the initial self-signed SSL warning).*
2. Sign in and immediately update your password (minimum 12 characters).
3. Set up your authenticator app when asked (**required** for every login, from this version on).

---

## 🌐 Custom Panel Domain Setup

Bind your administrative dashboard to your own domain name (e.g., `panel.yourdomain.com`):

1. **DNS Setup:** Create an `A` record pointing `panel.yourdomain.com` to your server's IP address.
   > *Note for Cloudflare users:* Set proxy mode to **DNS Only** (grey cloud) during initial SSL issuance. You may re-enable proxying afterwards.
2. **Enable Domain:** Inside HostPanel, navigate to **Settings → Panel domain**. Enter `panel.yourdomain.com` and your contact email, then click **Enable panel domain**.
3. **Verify:** Monitor the **Tasks** window. Once complete, visit `https://panel.yourdomain.com` to confirm valid Let's Encrypt SSL termination.
4. *(Optional)* **Restrict Direct Access:** Go to **Settings → Direct access on port 8443** to restrict raw port access to specific IPs while keeping domain routing open.

---

## 🧩 App Installer (WordPress, Laravel)

Open **App Installer** in the left menu, pick an application and fill the short form:

- **Install on:** a brand-new website (enter the domain; HostPanel creates the site, PHP pool, nginx config and SSH user) or an existing one.
- **Folder:** optional sub-folder such as `blog` (WordPress). Empty = site root.
- **HTTPS:** tick it to use `https://` URLs and have a free Let's Encrypt certificate requested automatically a few minutes after the install (DNS must already point to the server).
- WordPress asks for site title, administrator username/email/password (a strong password is pre-generated — copy it, it is not stored) and language.

Progress and the final login URLs appear on the **Tasks** page. Installed apps are listed on the App Installer page and on each website's page.

What it does for you: creates a dedicated database and user (random name and password), downloads the application, writes the configuration (`wp-config.php` / `.env`, mode 600), runs the installation, and records the result. Everything application-related runs **as the website's own Linux user**, never as root.

Safety rules: it never overwrites files (the target folder must be empty — only HostPanel's "site is ready" page is replaced); input is validated before anything is created; if any step fails, the database and files created by *that attempt* are removed and the placeholder page is restored, so you can simply retry. Uninstalling is not automated yet: delete the files in the File Manager and the database on the Databases page.

WordPress uses [WP-CLI](https://wp-cli.org) (downloaded once to `/opt/hostpanel/bin`, checked against a SHA-256 pinned in `lib/apps/wpcli.js`; WP-CLI itself verifies the WordPress.org checksum). Laravel uses Composer. Laravel is marked **Beta**.

### Adding another application
Add an entry to `lib/apps/catalog.js` and a handler module exporting `validate(input)`, `install({ x, site, target, db, host, log })` and `fields(env)` (copy `lib/apps/wordpress.js`). Use only the `host` adapters (`php`, `writeFile`, `readFile`, `ensureTool`, ...) so the engine can roll back and tests can fake the machine. Cover it in `test/apps-handlers.js`.

---

## 🔑 SSH login banner

The installer adds `/etc/update-motd.d/00-hostpanel`, which Ubuntu shows on **every interactive SSH login** (password or key; `scp`/`sftp`/`ssh host command` stay clean):

```text
########################################################
###               Welcome to Hostpanel               ###
########################################################

* Website:         https://www.khadkakiran.com.np
* Documentation:   coming soon
```

Edit `/etc/hostpanel/motd` to change the text (upgrades never overwrite it). The standard Ubuntu greeting is left in place; `sudo hostpanel-cli motd quiet` hides its noisy parts (help text, news, ESM ads) and `sudo hostpanel-cli motd default` restores them. Update-available and reboot-required notices are never hidden. Remove the banner with `sudo hostpanel-cli motd remove`.

---

## 💻 Managing Websites

### Adding a New Site
1. Go to **Websites → Add a website**.
2. Enter your domain, select your runtime (PHP version or Reverse Proxy), keep **Let's Encrypt** toggled, and submit.
3. Save the generated **SSH credentials** (shown once).

### SSH shell access and per-site packages
Every website receives a dedicated Linux account with a normal Bash shell and password-based SSH login. The account owns its home directory and cannot traverse another website's home. Website users are not members of `sudo` or the shared `www-data` group.

```bash
ssh wXXXXXXXXXX@YOUR_SERVER_IP
```

Package installation is user-scoped so one customer cannot replace another customer's runtime or system packages:

- Node.js: `npm install` inside the project; `npm install -g <package>` installs under `~/.local`.
- Python: use a project virtual environment (`python3 -m venv venv`) or `pip install --user <package>`.
- Composer: project dependencies stay in the project; Composer global packages use the account's private `COMPOSER_HOME`.
- OS packages (`apt`), system services, Nginx, PHP-FPM and global runtimes remain administrator-only. Website users receive no `sudo` privileges.

SSH public keys can be managed from the website's SSH card. Password authentication remains enabled for HostPanel website accounts. The legacy SFTP-only group setting applies only to pre-existing non-HostPanel accounts; migrated HostPanel website users use the shell policy.

### Node.js + PM2 hosting
Node.js websites receive a private Linux account, a selected Node.js major version, and a PM2 process namespace under that account's `~/.pm2` directory. HostPanel installs the system PM2 executable as a root-owned binary executable only by members of the `hpnode` group; only Node.js website accounts are added to that group. Each PM2 daemon runs as its website user and cannot manage another site's processes.

The installer provisions managed Node.js 20, 22 and 24 runtimes under `/opt/hostpanel/node/versions/`. Every website type selects its own Node.js version during creation and can change it from **Website → Manage → SSH shell access**. This version is used by that account for SSH commands and frontend build tools; Node.js websites also use it as their PM2 application interpreter. A version change on a Node.js website restarts its PM2 app using the selected interpreter. Node package installs and npm global packages remain inside that website's home directory.

Use `node server.js`, `npm start`, or `npm run <script>` as the start command. From SSH, the site owner can use `pm2 list`, `pm2 logs`, `pm2 restart <name>`, and other PM2 commands for their own PM2 daemon. The panel controls the named application and persists the PM2 process list for reboot recovery.

### Stack Configuration Guides
- **WordPress:** Create a database via **Databases**, upload WordPress core files, and set `localhost` as your database host.
- **Python / Go Apps:** Select **Reverse Proxy** during creation and specify the internal port your process binds to (e.g., `3000`). For managed Node.js applications, select the **Node.js** website type so HostPanel configures PM2, version selection and process recovery. HostPanel handles Nginx proxying and SSL termination for both.

---

## 💾 Backups & Disaster Recovery

HostPanel offers robust local and remote data preservation workflows:

- **Local Backups:** Initiate single-site or full-server snapshots directly from the **Backups** tab.
- **Automated Schedule:** Configure daily automated backup cycles within the dashboard UI.
- **Remote / Off-Server Copies:** Integrate `rclone` to automatically offload backups to S3-compatible storage (Cloudflare R2, AWS S3, Backblaze B2, etc.):
  ```bash
  apt install rclone
  rclone config   # Configure remote target (e.g., "r2")
  ```
  Specify your destination string (`r2:my-bucket/hostpanel`) in the HostPanel backup settings.
- **Safe Restores & Deletions:** Restores automatically trigger a temporary safety backup before execution. Deleting sites or databases automatically creates a final preservation dump.

---

## 🛠️ Maintenance & CLI Commands

If you lose access or encounter system issues, use the built-in emergency CLI utility via SSH:

```bash
# Reset Panel Admin Password
sudo hostpanel-cli reset-password

# Disable Two-Factor Authentication (2FA)
sudo hostpanel-cli disable-2fa

# Remove IP restrictions on Port 8443
sudo hostpanel-cli open-port

# PHP-FPM: show each website's pool vs. the PHP version in the panel database, and repair duplicates
sudo hostpanel-cli pools
sudo hostpanel-cli fix-pools --dry-run
sudo hostpanel-cli fix-pools            # add --prune-orphans to also remove unclaimed managed pools
```

### Troubleshooting Quick Reference

| Issue | Resolution / Diagnostic Command |
| :--- | :--- |
| **Panel won't start** | `journalctl -u hostpanel -n 50 --no-pager` |
| **Nginx Syntax Errors** | `nginx -t` |
| **SSL Issuance Failure** | Check **Tasks** log. Ensure `A` records are propagated and Cloudflare proxying is temporarily disabled. |

---

## 🔄 Upgrade Procedure

Upgrading to new versions preserves all existing sites, settings, databases, and credentials:

```bash
unzip hostpanel-new-version.zip
cd hostpanel-new-version
sudo bash install.sh
```

---

## 📋 Changelog (v2 → v1.0)

### 🐛 Bug Fixes
- **UI Metrics Fix:** Resolved issue where RAM and disk consumption indicators appeared continuously full due to strict Content Security Policies blocking inline styles.
- **Session Leak Prevention:** Mitigated session inflation caused by external scanners by isolating sessions strictly to login workflows and active users.
- **Services Control:** Fixed an issue where managing services could inadvertently disable UFW. System firewall and SSH are now read-only status monitors.
- **Dashboard Optimization:** Offloaded update and security evaluation routines to background cached execution.

### 🛡️ Security Hardening
- **Isolated Environments:** Every website has a dedicated Linux account with a normal Bash shell, private home directory, optional SSH keys and no sudo privileges. Node.js accounts alone can execute the root-managed PM2 binaries.
- **Strict File Permissions:** Files are constrained per-site using `640`/`750` permission masks to prevent cross-site file reading.
- **PHP Hardening:** Blocked direct execution of PHP files within upload directories; disabled high-risk system functions by default.
- **Accidental Deletion Prevention:** Site/Database removal requires typing full entity names and forces a final backup generation.
- **IP Spoofing Protection:** Proxy headers (`X-Real-IP`) are strictly validated against local proxy origin to ensure accurate Fail2ban IP capturing.

---

## 📂 System Layout

```text
/opt/hostpanel/           # Panel runtime assets (server.js, worker.js, lib/, public/)
/opt/hostpanel/data/      # Internal SQLite database, panel SSL certs, audit logs
/opt/hostpanel/backups/   # Local backup repository
/home/wXXXXXXXXXX/        # Isolated site roots (public_html, tmp, logs)
```

---

## 🧪 Testing & Verification Note

This release has undergone extensive dry-run verification (form validations, session handling, path traversal/symlink attack prevention, error rollbacks, and Nginx syntax verification). Server-level dependencies requiring live internet environments (Node.js runtime downloads, PM2 installation, SSH policy, Let's Encrypt validation and runtime PHP-FPM pools) should be validated on a test VPS or snapshot before production deployment.

## Version 1.0.12

### Multi-tenant SSH and Node.js process management
- Every HostPanel website gets a dedicated Bash SSH account with a generated password and optional authorized public keys. Existing SFTP-only site accounts are migrated to shell access on panel startup.
- Website home directories are private; website users are not added to the shared `www-data` group and receive no sudo privileges. Web-server read access is provided through the web-root group permissions.
- npm global packages, Python user packages and Composer global packages are configured to stay in each account home. System package management remains administrator-only.
- Node.js websites use PM2 with a private `PM2_HOME` and per-user PM2 daemon. Only Node.js site accounts join the `hpnode` group that can execute the root-managed PM2 binaries.
- Managed Node.js 20, 22 and 24 runtimes are installed side by side. Every website account selects its own major version for shell/build tools; Node.js sites also use that version for their app runtime.
- Node.js start/restart/stop, dependency installation, application logs and version selection are integrated into the website management page.

## Version 1.0.11
- **First sign-in is now one step at a time, for the administrator and for clients.** Step 1: choose a new password. Step 2: set up two-factor authentication, with a **QR code** to scan (the key and an "open in my authenticator app" button are still there for people who cannot scan). Step 2 cannot be started before step 1, and on success the person lands on the dashboard. The QR code is drawn by the panel itself as inline SVG (`lib/qr.js`, no library, no external service, the strict CSP is unchanged) and was decoded back with OpenCV for every version it can produce.
- **"Invalid credentials" no longer hides the real problem.**
  - Passwords that **start or end with a space** are refused where they are set (administrator, client, reset link, billing API) with a clear message. Phone keyboards often add a trailing space after a suggestion; the person then types the password without it and is locked out. Spaces inside a passphrase are still fine.
  - A correct authenticator code that was **already used** (for example the one you just typed to turn 2FA on) now says so and asks you to wait for the next code, instead of the generic message. This can only be reached by someone who already holds the secret.
  - Every failed sign-in now records its reason in the **Audit Log** (unknown username, wrong password, login disabled, no code, wrong code, code already used). The sign-in page itself still does not say which part was wrong.
  - Username fields no longer auto-capitalise or auto-correct on phones.
- **SSH login banner shows the panel address and the CLI**, like CloudPanel: `{{panel_url}}` is filled in at every login (panel domain when set, otherwise server IP and port) from `/etc/hostpanel/panel-url`, which the panel keeps current. An unedited 1.0.10 banner is upgraded automatically; a banner you edited is never touched, and you can add the same `{{panel_url}}` line to it.
- New tests: `test/qr.js`, `test/passwords.js`; the client, administrator and banner tests cover the new flow.

## Version 1.0.10
- **Fix: duplicate "Install WordPress" button.** The website page offered **Install WordPress** (or Laravel) even when it was already installed in the site root. It is now hidden once the application is there; for WordPress the button becomes **Install another WordPress in a sub-folder**. The server-side check that refuses a second install in the same place is unchanged.
- **Fix: http links on https sites.** Application links (site and Admin) in the Applications card now use `https://` when the site has an active certificate.

## Version 1.0.9
- **New interface.** The retro "Ledger" look is gone. HostPanel now uses a modern, neutral design: Geist (bundled, OFL) for text and Geist Mono only for paths, IPs, code and logs; light (`#F8F9FB`) and dark (deep charcoal) themes with one restrained cobalt accent; 12px cards with 1px borders; no gradients, glass or decoration. Compact resource cards on the dashboard, a sidebar with a mobile drawer (Escape and the close button work), a user chip and theme toggle in the top bar, tables that turn into stacked cards on phones, and a centred sign-in card. Every page and dialog uses the same system.
- Nothing functional changed: routes, forms, sessions, CSRF, permissions and the Content Security Policy are untouched. Fonts are now served as `woff2` only.
- Release note for updating: the in-panel updater needs a strict `X.Y.Z` tag, so this ships as `v1.0.9` (not `1.0.8+1`).

## Version 1.0.8
- **Billing API (`/api/v1`).** Free and open-source billing software (FOSSBilling, Paymenter, your own scripts) can now provision hosting: create a service (client login + website), suspend and unsuspend, change password, reset the website SSH password, change plan, read disk usage and terminate. Keys are created under **Billing API** in the panel, shown once, stored only as a hash, scoped `read` / `write`, and can be limited to the billing server's IP. Creating a service is safe to retry (same `domain` + `externalId`), failed requests leave nothing behind, and secrets never reach the audit log. Full reference: `docs/BILLING-API.md`; machine-readable spec at `/api/v1/openapi.json`.
- **Suspension is a real state now.** A suspended website answers 503 (certificates keep renewing), the site user's SFTP/SSH/cron login is closed and its processes stopped, Node.js / Python services are stopped, and the client cannot open that website in the panel. Reversible from the API.
- **FOSSBilling module** in `integrations/fossbilling/Hostpanel.php` (written against the interface of FOSSBilling's bundled server managers; try it on a test order first).
- **New look ("Ledger").** One paper tone, one ink, one accent (`#BA3407` light / `#FF6A3D` dark, 4.9:1 and 6.5:1 on paper); Instrument Serif for titles, Instrument Sans for text, JetBrains Mono for data; fonts are bundled (OFL, `public/fonts/LICENSES.txt`), so the strict CSP only gained `font-src 'self'`. 12-column grid with 80px page margins, asymmetric 7/5 layouts, no gradients, no shadows, square corners, and status shown by shape as well as colour. `test/source-check.sh` now fails if a banned font or a violet gradient returns.
- Limits are **recorded and reported, not enforced**, and bandwidth is not measured; see section 6 of the API document.

## Version 1.0.7
- **Installing PHP 8.4 / 8.5 now works on newer Ubuntu releases.** The ondrej PPA has nothing for Ubuntu 26.04, and adding it broke every `apt-get update`. The task now picks the source by Ubuntu release: the Ubuntu archive when it already has the version (PHP 8.5 on 26.04), the ondrej PPA on 22.04 / 24.04, packages.sury.org on newer releases, and it stops without changing anything when no source exists. A leftover ondrej PPA entry from the failed attempt is removed automatically.

## Version 1.0.6
- **Two-factor authentication is mandatory** for the administrator and for every client. The first sign-in only opens the Account page until an authenticator app (Google Authenticator, Microsoft Authenticator, Aegis, Authy, 2FAS...) is set up; on a phone, tap *Open in my authenticator app*. Every later sign-in needs the 6-digit code, and a code works only once. There is no "turn 2FA off" button. A new phone: *Account -> Replace my authenticator* (needs password + current code). Lost phone: the administrator resets a client under *Clients -> Manage -> Reset 2FA*; the administrator runs `sudo hostpanel-cli reset-2fa` on the server (it clears the secret, setup is forced again; `sudo hostpanel-cli reset-2fa CLIENTNAME` does the same for a client).
- **PHP 8.4 and PHP 8.5** can be added from *Settings -> Server tools* (one click, shown as a task; the ondrej/php repository is added automatically when Ubuntu does not carry the version). Each website then picks its PHP version on its page; new websites default to 8.4. The exact patch release (for example 8.5.x) is whatever the repository currently ships. phpMyAdmin stays on the PHP version it already uses.
- **Log out** is now a button in the top bar on every page (it was only at the very bottom of the sidebar, out of reach on phones).
- WordPress administrator password: minimum **8** characters (was 16).
- Security: the phpMyAdmin sign-in script no longer creates a session file for unknown links, so bots cannot fill the disk; download file names can no longer contain quotes.
- **Password reset by email for everyone** (administrator and clients): *Forgot password?* on the login page. Configure it in *Settings -> Email* (Resend: host `smtp.resend.com`, port 465, user `resend`, password = API key, From on a domain verified in Resend), add your own email there and press *Send a test email*. Reset links work once for 30 minutes; only a hash of the token is stored; the answer never reveals whether an account exists.
- **phpMyAdmin link no longer "expires"**: the sign-in link is valid for 10 minutes and can be reloaded in the same browser (switching Chrome to Desktop site works); phpMyAdmin stays signed in for 8 hours.

## Version 1.0.4

### What is new
- **One "New website" flow.** *Websites -> New website* shows WordPress, Laravel, Node.js, PHP, Static HTML, Python and Reverse Proxy. Each one opens its own wizard. The separate *App Installer* page is gone (old `/apps` links redirect).
- **WordPress / Laravel wizards** ask for the site details, the first administrator, and a *separate* database name, database username, database password (and WordPress table prefix). Defaults are pre-filled and can be changed.
- **Stable releases only.** The newest stable version is looked up from WordPress.org / Packagist and pinned; Composer runs with `--stability=stable`; any beta / RC / dev version is refused.
- **Databases:** database, user and password are separate. A database can have several users, users can be added/removed and get new passwords, and a database can be assigned to a website.
- **Per-website phpMyAdmin** (Databases page, one click "Install and enable"): single sign-on through a one-time ticket as a MariaDB account that can only see that website's databases. Served by nginx on port **8444**.
- **Clients:** *Clients* page creates a login for a customer and assigns websites to it. The client signs in on the normal login page and can only manage those websites: files, databases, phpMyAdmin, backups, cron, logs, SSL, PHP settings, SSH keys and shell access, and WordPress/Laravel install on their own empty site. Everything else answers 403 (default deny). First login forces a new password.
- **Node.js sites** run under a per-site PM2 daemon, supervised by a hardened systemd unit for boot recovery; **Python sites** use a hardened per-site systemd service. Both support start/stop/restart and per-site dependency installation.
- Update from 1.0.3 through the panel's own auto-update: new files only live in `lib/`, `public/`, so the signed update path covers everything. phpMyAdmin and Python tools are installed on demand from *Settings -> Server tools* / *Databases*.

### Notes
- Port 8444 must be open in your cloud firewall for phpMyAdmin (the installer opens it in ufw).
- The panel still runs as root. Client logins are isolated by an allowlist, per-website ownership checks and the per-site Linux users, but a flaw in the panel itself would still be a root flaw. Test on a snapshot before putting real customers on it.

## Version 1.0.3 development notes

- The administrator username can be changed from **Account** after re-authentication; when 2FA is enabled, a fresh 2FA code is required.
- Static HTML sites are supported without creating a PHP-FPM pool.
- This release does **not** yet enable customer multi-tenancy or a privileged-helper boundary. The current root-run server still has a large privileged attack surface. Do not expose customer accounts or treat this development build as a production-ready shared-hosting service.
- Panel self-updates must be implemented with signed/checksummed release artifacts, staging, backups, health checks and rollback. A raw `git pull` from the running panel is intentionally not used.
- The App Installer (WordPress, Laravel) is available (see above). Full tenant isolation is still unfinished work. The installer's network steps (WP-CLI download, WordPress.org, Packagist) and a real MariaDB/PHP-FPM install should be validated on a test VPS snapshot before production use.

### 1.0.3 changes
- **Let's Encrypt is manual** (like CloudPanel): new websites and App Installer sites no longer request a certificate. Open *Manage -> SSL certificate* and press *Issue certificate* when the DNS points to the server. New sites answer on port 443 with the shared self-signed certificate until then, so Cloudflare "Full" and direct https:// visits no longer fail with 525 / QUIC errors.
- **Branded dialogs**: confirm / type-to-confirm / prompt / upload-error pop-ups are now HostPanel-styled modals (keyboard accessible, light and dark) instead of browser pop-ups.
- Release workflow runs scripts through `bash`; `install.sh` firewall step no longer stops under `pipefail`.

## Version 1.1.9
- Website creation no longer requires a managed Node.js runtime for PHP, Laravel, WordPress, Python, reverse-proxy or static websites. Node.js selection and provisioning are limited to Node.js sites; existing non-Node site migrations no longer fail when Node.js is absent.
- Static sites now return real 404 responses for missing files and do not use an unsafe global `/index.html` fallback that can cause redirect loops or hide broken assets.
- Separate hardened Nginx templates are used for static HTML, PHP, Laravel and root WordPress installations, with correct PHP-FPM socket routing and static asset handling.
- Vhost editor defaults expose dynamic `{{root}}`, `{{php_socket}}`, `{{ssl_certificate}}`, `{{ssl_certificate_key}}`, `{{nginx_access_log}}` and `{{nginx_error_log}}` placeholders. Saved templates are rendered before Nginx validation/reload and keep their editable placeholders in the panel. Legacy site-root, PHP socket, SSL and log paths are reconciled when related site settings change.
- Website management is organized into compact, mobile-friendly tabs. File Manager, Databases, Cron Jobs, Backups and Logs are opened in the context of the selected website instead of cluttering the global sidebar.
- Nginx still validates changes with `nginx -t` and restores the previous active configuration if validation fails.
- Regression coverage added for Node.js-independent site provisioning, static 404 behaviour, template selection, vhost placeholders and website navigation.
- Site Settings now supports a validated document-root change inside the website home, with symlink escape protection and Nginx rollback.
- Database and backup pages can be opened in the selected website context; backup lists are filtered to that website and its databases.
- Website lists show a basic health state (application running/stopped, missing static index, unavailable PHP-FPM socket), and common Nginx/PHP log errors display plain-language diagnostic hints.
- The dashboard stores one resource sample per minute for seven days, shows CPU/memory/disk history over 30 minutes, 24 hours or seven days, displays the instance hostname/IP, and refreshes while open.
- Per-site HTTP/3 can be enabled from SSL/TLS when the installed Nginx build includes the HTTP/3 module and a valid certificate is active. HostPanel generates QUIC listeners without duplicate `reuseport` directives across multiple site vhosts; UDP/443 must be permitted by the server and cloud firewalls.
- A real-Nginx syntax test validates HTTP and HTTPS templates for every supported site type, including multiple simultaneous HTTP/3 vhosts when the module is available.

## Version 1.1.7
- Includes the interim 1.1.6 build (installed by file copy on some servers, never tagged): it is replaced by this release, so panels that already show 1.1.6 now see an update.
- **Fix: the same website pool could end up in two PHP versions** (for example `/etc/php/8.5/fpm/pool.d/primelogic.conf` and `/etc/php/8.6/fpm/pool.d/primelogic.conf`, both listening on `/run/php/primelogic.sock`). The older PHP-FPM then failed with *Another FPM instance seems to already listen on /run/php/primelogic.sock*. Cause, in *Manage -> PHP settings*: the old version's pool was removed only from the one version the database remembered and any failure while doing so was ignored; the new version was reloaded while the old master still held the socket; and a failed change was rolled back by reloading only the old version, so the new version's master kept the socket and an empty pool file could be restored. Website creation had the same flaw in its undo (it reloaded FPM *before* removing the pool file).
- **A website now always has exactly one pool, in the PHP version stored in the panel database** (`site.php`, the only PHP-version field). Changing the version (1) checks the target version and its FPM service exist, (2) backs up the website record and its pool files, (3) writes the new pool, (4) validates the target version's configuration with its own `php-fpm -t` *before* anything is given up, (5) removes the website's pool from every other PHP version, (6) reloads the versions that gave it up so they release the socket, (7) waits for the socket, (8) reloads (or starts) the chosen version, (9) re-applies the Nginx vhost (same socket path, `nginx -t` first). The database is written only when all of that worked; any failure restores exactly one pool in the old version and reloads every involved version. Changing nothing (same version, same settings) touches no service. Changes to one website are serialised by a lock file, so the panel, its worker and the CLI cannot collide. Every step is written to the audit log.
- **Creating** a website refuses a socket that any other pool file already claims, writes the pool only in the selected version, validates before activating and undoes cleanly. **Deleting** removes only pools proven to belong to that website, in every PHP version, and reloads just those versions. Renaming the SSH username clears copies under the old name.
- **Ownership is proven, not assumed.** A pool file counts as a website's only if it holds exactly one section named after that website's Linux user and either carries the `; Managed by HostPanel` header or has the exact generated shape (that user, that socket). So an *older* pool written before the header existed is recognised, while `www.conf`, `hostpanel-pma.conf`, other websites' pools and hand-written files are never touched.
- **Existing problems are found and repaired.** At every panel start, and on demand: `sudo hostpanel-cli pools` lists each website's database version, pool files and socket owner, plus socket **conflicts** and **orphans** (HostPanel-managed pools no website claims); `sudo hostpanel-cli fix-pools --dry-run` shows what would change; `sudo hostpanel-cli fix-pools` removes stray pools of known websites (backups in `/opt/hostpanel/data/pool-backups/`) and reloads only the PHP-FPM versions involved; orphans are removed only with `--prune-orphans`. The version in the panel database always wins. The Nginx socket path, global PHP-FPM configuration and phpMyAdmin pool are never changed. See `docs/PHP-FPM-POOL-REPAIR.md`.

## Version 1.1.5
- **File manager menu fixed.** The right-click / press-and-hold / ⋯ menu no longer closes the instant it opens. Causes fixed: a late "click" after lifting your finger from a long press, and phone address-bar scroll/resize events, both closed the menu. The menu now closes only when you start a new press outside it, press Escape, or really scroll the page on a computer. On phones and tablets it is a bottom sheet with a **Close** button.
- **Extract** is now a button in the selection bar (select a ZIP/TAR file and tap **Extract**), as well as in the menu (Extract... / Extract here) and on tap/double-click. Success message shows how many items were extracted.
- Assets are versioned by the panel version, so browsers pick up the new file manager after updating.

## Version 1.1.4
- File manager: the **Upload** button now opens the file chooser directly (one tap on a phone or tablet), with a separate **Upload folder** button on computers. Upload errors are also shown as a message, not only in the progress panel. The hidden file inputs are no longer `display:none`, which some mobile browsers handle badly.

## Version 1.1.3
- **New file manager** (Files page, for administrators and clients): drag-and-drop upload of files *and whole folders* with progress, list and grid views, sorting, instant filter and subfolder search, multi-select (checkboxes, Ctrl/Shift-click, select all), and a context menu on right-click or **press-and-hold on a phone or tablet** with Open/Edit, Download, Rename, Copy, Cut, Paste, Duplicate, Compress (ZIP or TAR.GZ), Extract, Permissions (chmod with a checkbox grid and recursive option), Properties and Delete. Drag items onto a folder or breadcrumb to move them (hold Ctrl/Alt to copy). Built-in code editor (Tab, Ctrl+S, unsaved-change warning), image preview, keyboard shortcuts (Ctrl+A/C/X/V, Del, F2, Enter, Backspace) and a layout made for touch screens.
- Extracting a ZIP/TAR/TAR.GZ asks what to do when the archive contains one top-level folder: move its contents up one level (so `example/index.html` lands as `index.html`) or keep the folder. Archives with several top-level items are never flattened.
- Fix: the previous extractor read the archive listing as a single text line, so a ZIP with several top-level items could be treated as having one folder and lose files. Extraction now lists entries correctly, drops `__MACOSX`, `.DS_Store` and symbolic links pointing outside the site, and refuses entries that try to leave the destination.
- **Deleting a website now removes everything that belongs to it:** files, Linux user and group, SSH keys, cron jobs, PHP pool, Nginx vhost *and its access/error logs*, Let's Encrypt and imported certificates, phpMyAdmin login, **and all of its databases and database users** (previously they were only detached). Unless "skip the final backup" is ticked, one final backup of the files and the databases is kept in Backups; earlier backups of that website and its databases are removed. Other websites are never touched.
- Files copied, moved or extracted into `public_html` keep the group permissions Nginx needs, so they are served instead of returning 403.

## Version 1.1.2
- **Fix: SSL could not be activated on a website** (nginx error `unknown directive "\n"`). The 1.1.0/1.1.1 vhost generator wrote a literal backslash-n instead of a line break into the certificate lines, so Nginx refused every HTTPS vhost (Let's Encrypt and imported certificates alike). The vhost is generated correctly again, and a file written by the faulty version is regenerated at panel start.
- **Manual Nginx file for every website** (like CloudPanel): *Manage -> Nginx configuration (vhost)* shows the site's real file and lets the administrator edit it. A save is checked with `nginx -t` before Nginx is reloaded and the previous file is restored if Nginx refuses it; a rejected edit stays in the editor. While a custom file is saved HostPanel does not overwrite it (a suspension still always takes effect). *Load HostPanel default* puts the generated file in the editor and *Reset to default* hands the file back to HostPanel.
- Fix: SSH passwords containing the letters `r` or `n` were wrongly rejected when creating a website.
- Deleting a website now also removes a Let's Encrypt certificate that was issued but never activated, so re-creating the same domain starts clean.
- A private key protected by a passphrase is refused with clear instructions when importing a certificate.
- Client logins can import an SSL certificate for their own websites.

### Version 1.1.1
- Change an existing website's SSH/Linux username from Manage -> SSH shell access. The migration renames the Linux account and primary group, moves the home directory, preserves files and SSH keys, and rebuilds the related PHP-FPM or Node.js service configuration.
- Fix Node.js service validation so a safe custom Linux username is accepted instead of requiring the generated `w` + hexadecimal format.
- Extend safe site-home cleanup validation to support custom usernames without allowing paths outside the configured website home directory.

### Version 1.1.0
- Choose a memorable per-site SSH username and password while creating a website; generated credentials remain available when the fields are left empty.
- Import custom PEM SSL certificates and private keys from Cloudflare Origin CA or any other certificate provider, with certificate/key matching validation and atomic Nginx activation.
- Rebuild and validate each website's dedicated Nginx virtual-host configuration from the website management page; missing or broken per-site Nginx links are repaired at panel startup.
- Improved File Manager workflow, including search, clearer upload/create controls, move actions, and automatic flattening of ZIP archives containing a single top-level directory.
- Static HTML websites now fall back to `index.html` for client-side routes (React/Vite SPAs), preventing Nginx 404s on refreshed nested routes.
