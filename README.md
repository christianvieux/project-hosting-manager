# GA Portfolio Projects Deployment

This repository deploys several portfolio applications to one Debian/Ubuntu
systemd server, such as an AWS EC2 Ubuntu instance:

```text
browser -> DNS -> Nginx -> 127.0.0.1:<app port> -> systemd service -> app
```

The deployment checkout may live under any normal Linux user or directory. No
configuration contains `/home/ubuntu` or another machine-specific checkout
path. Application repositories remain separate checkouts under `apps/`.

This is an **EC2/VPS deployment**, not an Amazon ECS deployment. ECS runs
containers from task definitions and normally terminates TLS at an Application
Load Balancer. Supporting ECS cleanly would be a separate containerization and
infrastructure project; these scripts intentionally manage Nginx and systemd on
one persistent virtual machine.

## Current applications

| Service | Hostname | Local port |
| --- | --- | ---: |
| recipe-app | `recipes.projects.christianvieuxdev.com` | 3000 |
| famous-quotes-api | `quotes-api.projects.christianvieuxdev.com` | 3001 |
| famous-quotes-frontend | `quotes.projects.christianvieuxdev.com` | 3002 |
| chapterlist-api | `reading-api.projects.christianvieuxdev.com` | 3003 |
| chapterlist-frontend | `reading.projects.christianvieuxdev.com` | 3004 |
| file-sharing-api | `files-api.projects.christianvieuxdev.com` | 3005 |
| file-sharing-frontend | `files.projects.christianvieuxdev.com` | 3006 |

Only ports 80 and 443 should be public in the EC2 security group. Application
ports bind to `127.0.0.1` and should not be opened publicly.

## Fix the currently broken Nginx installation

After pulling this version of the repository, run:

```bash
cd /path/to/GA_Portfolio_Projects_Setup
bash scripts/install-nginx-site.sh --check --all
bash scripts/install-nginx-site.sh --all
```

`--all` is important for the first repair. It replaces every managed
`/etc/nginx/conf.d/*.conf` symlink/file together, installs the managed proxy and
TLS snippets, tests the complete Nginx configuration, and reloads Nginx. If
validation or reload fails, it restores the previous files.

This repairs both original failure modes:

- stale `conf.d` entries no longer block a one-at-a-time install;
- installed configs no longer include a snippet through `/home/ubuntu/...`.

## Fresh EC2 setup

These scripts target a Debian/Ubuntu host with `apt` and systemd. The bootstrap
installs Git, Node.js/npm, build tools, Python, Nginx, Certbot, and the other
host dependencies that a minimal instance may not contain.

### 1. Clone the deployment repository

Git is the only bootstrap dependency needed before the repository exists:

```bash
sudo apt-get update
sudo apt-get install -y git
git clone https://github.com/christianvieux/GA_Portfolio_Projects_Setup.git
cd GA_Portfolio_Projects_Setup
```

The checkout location and login username do not matter. Run deployment scripts
as the normal login user, not by prefixing the entire command with `sudo`; the
scripts elevate only the operations that write to `/etc` or control services.

### 2. Prepare DNS, networking, and environment values

Before requesting HTTPS certificates:

- attach an Elastic IP to the EC2 instance;
- point every hostname in `config/*.conf` to that IP;
- allow inbound TCP 80 and 443 in the EC2 security group;
- restrict inbound SSH (22) to your own IP where practical.

Review every file under `env/` before deploying. These files are copied into
the application checkouts with mode `0600`.

Never commit production credentials to a public repository. This repository has
historically tracked its `.env` inputs, so treat its Git history as sensitive.
If real AWS, database, or session credentials have ever been pushed to a remote,
rotate them before making that remote public.

### 3. Bootstrap the complete server

```bash
bash scripts/bootstrap-server.sh --email you@example.com
```

This runs the dependency install, non-destructive preflight, application
deployment, Nginx installation, certificate issuance, HTTPS redirect setup,
and automatic-renewal setup in order. It is safe to rerun: Git pulls are
fast-forward-only, npm uses lockfiles when present, Certbot keeps certificates
that are not near expiry, and Nginx changes are transactional.

If DNS is not ready yet, deploy HTTP first and enable HTTPS later:

```bash
bash scripts/bootstrap-server.sh --skip-https
bash scripts/setup-https.sh --email you@example.com --all
```

The default is Node.js 24. Override it for a known application compatibility
requirement with `NODE_MAJOR=<version>`. See the
[official Node.js release table](https://nodejs.org/en/about/previous-releases).
Package installation waits up to five minutes when Ubuntu's automatic updater
is already using `apt`; override that window with `APT_LOCK_TIMEOUT=<seconds>`.

The chapter-list API is pinned upstream to Django 4.2 and therefore uses Python
3.12 even when the host's default is newer (for example, Python 3.14 on Ubuntu
26.04). The bootstrap installs a pinned `uv` binary, and the app setup uses it
to obtain Python 3.12 and create the virtual environment. Override the runtime
only after verifying the upstream dependency set with
`CHAPTERLIST_PYTHON_VERSION=<major.minor>`; `UV_VERSION=<version>` controls the
bootstrap's pinned `uv` release.

The file-sharing API still targets `net9.0`, so its app-specific setup installs
the .NET 9 SDK when necessary, publishes a Release build, and runs the stable
published DLL under systemd. Microsoft lists .NET 9 support ending November 10,
2026. Moving it to .NET 10 LTS should be handled in that application's own
repository rather than changing files under `apps/` here. See the
[official .NET support policy](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core).

### 4. Run individual operations when needed

Run a non-destructive preflight:

```bash
bash scripts/deploy-all.sh --check
```

This validates every app config, renders every systemd unit, renders every
Nginx site, and runs a local `nginx -t`. It does not clone, pull, install app
dependencies, modify `/etc`, or restart anything.

Deploy everything, or deploy only one application/site:

```bash
bash scripts/deploy-all.sh
bash scripts/deploy-app.sh famous-quotes-api.conf
bash scripts/install-nginx-site.sh famous-quotes-api.conf
```

You may also pass several filenames to either script.

## What deployment does

`scripts/deploy-app.sh`:

1. loads and validates the selected `config/*.conf` file;
2. clones a missing app repo or performs a fast-forward-only pull;
3. copies its environment file with owner-only permissions;
4. runs the configured setup script, or `npm ci` for a lockfile-based Node app;
5. renders a location-independent systemd unit;
6. enables and restarts the service;
7. waits for the application to answer locally over HTTP and prints its status
   and recent logs automatically if startup fails.

It will not overwrite divergent Git history or a non-Git directory. Resolve
those conditions inside the relevant app checkout and rerun deployment.
The local readiness timeout defaults to 30 seconds and can be changed with
`SERVICE_START_TIMEOUT=<seconds>` for an unusually slow application.

`scripts/install-nginx-site.sh`:

1. loads hostname and port from the matching app config;
2. detects whether that hostname already has a managed certificate;
3. renders HTTP-only or HTTPS-plus-redirect Nginx configuration accordingly;
4. always exposes the dedicated HTTP ACME challenge path;
5. locally checks the rendered Nginx syntax;
6. copies the shared snippets and rendered sites into `/etc/nginx`;
7. tests the complete installed configuration;
8. reloads (or starts) Nginx;
9. rolls back its installed files if testing or reload fails.

`scripts/setup-https.sh`:

1. installs and locally verifies the ACME HTTP challenge route;
2. obtains one Let's Encrypt certificate per configured hostname;
3. rerenders successful sites with TLS and an HTTP-to-HTTPS redirect;
4. installs an Nginx reload hook for renewed certificates;
5. enables and verifies the Certbot systemd renewal timer.

Certbot only writes certificate state under `/etc/letsencrypt`; it does not edit
the managed Nginx files. A later application deploy therefore cannot silently
erase HTTPS configuration.

Installed sites are regular files, not symlinks into this repository. Moving or
removing the checkout later therefore does not break a running Nginx instance.

## Configuration reference

Each app has one matching pair:

```text
config/<app-name>.conf
nginx/sites-available/<app-name>.conf
```

The app config is the source of truth for both systemd and Nginx.

| Setting | Purpose |
| --- | --- |
| `APP_NAME` | systemd service name and matching config filename |
| `APP_HOSTNAME` | Nginx `server_name` |
| `APP_PORT` | loopback port used by the app and Nginx |
| `APP_REPO_URL` | application Git remote |
| `APP_REPO_BRANCH` | branch cloned and pulled |
| `APP_DIR` | app path relative to this repository; must stay under `apps/` |
| `APP_ENV_SOURCE` | source environment file relative to this repository |
| `APP_ENV_FILE` | destination environment file under the app directory |
| `APP_SETUP_SCRIPT` | optional app-relative script, or `root/scripts/...` |
| `APP_START_COMMAND` | systemd `ExecStart` command |
| `APP_RUN_USER` | optional service account; defaults to the deploying user |

The start command supports these placeholders:

- `{{ROOT_DIR}}` — absolute deployment repository path;
- `{{APP_DIR}}` — absolute application path;
- `{{APP_PORT}}` — configured local port.

For example:

```bash
APP_START_COMMAND="\"{{APP_DIR}}/env/bin/python\" manage.py runserver 127.0.0.1:{{APP_PORT}}"
```

Changing an app's routing hostname or port requires editing its `config/*.conf`
file and then redeploying the app and Nginx site. Also update any frontend API
URLs or backend CORS origins under `env/` that refer to the old public hostname.

## Adding another app

1. Copy `config/example.conf` to `config/<app-name>.conf` and fill every field.
2. Copy an existing Nginx site template to
   `nginx/sites-available/<app-name>.conf`.
3. Add `env/<app-name>.env` outside public version control.
4. Add a repository-level setup script only if the default Node setup is not
   sufficient.
5. Validate and deploy:

```bash
bash scripts/deploy-app.sh --check <app-name>.conf
bash scripts/install-nginx-site.sh --check <app-name>.conf
bash scripts/deploy-app.sh <app-name>.conf
bash scripts/install-nginx-site.sh <app-name>.conf
```

## Useful checks

Check all managed configs without changing the machine:

```bash
bash scripts/deploy-all.sh --check
```

Inspect services:

```bash
sudo systemctl status famous-quotes-api.service --no-pager
sudo journalctl -u famous-quotes-api.service -n 50 --no-pager
```

Test apps directly from the server:

```bash
curl http://127.0.0.1:3000/
curl http://127.0.0.1:3001/
```

Test hostname routing without waiting for DNS:

```bash
curl -H 'Host: quotes-api.projects.christianvieuxdev.com' http://127.0.0.1/
```

Check Nginx:

```bash
sudo nginx -t
sudo systemctl status nginx.service --no-pager
sudo tail -n 50 /var/log/nginx/error.log
```

Use this debugging order:

1. systemd service status and logs;
2. direct `127.0.0.1:<port>` response;
3. Nginx config and Host-header routing;
4. DNS resolution;
5. EC2 security group and browser behavior.

`502 Bad Gateway` normally means Nginx matched the hostname but the service on
the configured local port is not reachable. A default Nginx page normally means
the requested Host header did not match a managed site.

## DNS and HTTPS

Point the `projects` and `*.projects` DNS records at the EC2 public IP (ideally
an Elastic IP), or point individual hostnames there. Nginx chooses the app from
the hostname.

This project uses [Let's Encrypt HTTP-01 validation](https://letsencrypt.org/docs/challenge-types/#http-01-challenge).
Public DNS must reach this machine and port 80 must remain open; normal HTTP
requests redirect to HTTPS, while `/.well-known/acme-challenge/` remains
available for renewal. Certbot's packaged systemd timer checks regularly and
only renews certificates that are near expiry, as described in the
[Certbot renewal guide](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates).

Check certificate inventory and the renewal schedule with:

```bash
sudo certbot certificates
systemctl list-timers certbot.timer
sudo certbot renew --dry-run
```

Do not put CloudFront in front of this setup unless you intentionally redesign
the TLS boundary. The alternative AWS-native design is an ACM certificate on a
CloudFront distribution or Application Load Balancer; in that design AWS owns
public-certificate renewal and the instance-level Certbot flow is unnecessary.

## Known production-hardening work

The host deployment and TLS lifecycle are automated, but several application
repositories still contain development-oriented behavior that should be fixed
there rather than hidden in this deployment repository:

- production environment files are currently tracked in this repository's Git
  history; rotate exposed secrets, remove those files from tracking, keep only
  sanitized examples, and store live values on the instance or in a secret
  manager;
- the two Vite frontends run `npm run dev`; production should build immutable
  assets and let Nginx serve them;
- the chapter-list backend uses Django `runserver`, enables debug/all-origin
  behavior, contains a source-level secret key, and remains pinned to the
  unsupported Django 4.2 line; upgrade it to a supported Django release, move
  those settings to the environment, and use a production WSGI/ASGI server;
- the file-sharing API targets .NET 9, which reaches end of support on November
  10, 2026, and uses static AWS credential variables; migrate it to .NET 10 LTS
  and an EC2 IAM role/SDK default credential chain;
- one EC2 instance is a single point of failure. High availability would need
  multiple instances/containers, externalized state, and a load balancer.

## Repository layout

```text
apps/                    cloned application repositories (not edited here)
config/                  app, service, hostname, and port definitions
env/                     deployment environment inputs
nginx/sites-available/   rendered site templates
nginx/snippets/          shared reverse-proxy and TLS directives
scripts/                 bootstrap, preflight, and deployment automation
systemd/                 systemd unit template
```
