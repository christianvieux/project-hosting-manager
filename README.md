# GA Portfolio Projects Deployment

This repository deploys several portfolio applications to one Debian/Ubuntu
server (such as an AWS EC2 Ubuntu instance):

```text
browser -> DNS -> Nginx -> 127.0.0.1:<app port> -> systemd service -> app
```

The deployment checkout may live under any normal Linux user or directory. No
configuration contains `/home/ubuntu` or another machine-specific checkout
path. Application repositories remain separate checkouts under `apps/`.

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
`/etc/nginx/conf.d/*.conf` symlink/file together, installs the shared snippet at
`/etc/nginx/snippets/portfolio-proxy-common.conf`, tests the complete Nginx
configuration, and reloads Nginx. If validation or reload fails, it restores
the previous files.

This repairs both original failure modes:

- stale `conf.d` entries no longer block a one-at-a-time install;
- installed configs no longer include a snippet through `/home/ubuntu/...`.

## Fresh EC2 setup

These scripts target a Debian/Ubuntu host with `apt`, Nginx, and systemd.

### 1. Clone the deployment repository

```bash
git clone <this-repository-url> GA_Portfolio_Projects_Setup
cd GA_Portfolio_Projects_Setup
```

The checkout location and login username do not matter. Run deployment scripts
as the normal login user, not by prefixing the entire command with `sudo`; the
scripts elevate only the operations that write to `/etc` or control services.

### 2. Add environment values

Review every file under `env/` before deploying. These files are copied into
the application checkouts with mode `0600`.

Never commit production credentials to a public repository. This repository has
historically tracked its `.env` inputs, so treat its Git history as sensitive.
If real AWS, database, or session credentials have ever been pushed to a remote,
rotate them before making that remote public.

### 3. Install host dependencies

```bash
bash scripts/install-deps.sh
```

The default is Node.js 22. Override it when needed:

```bash
NODE_MAJOR=24 bash scripts/install-deps.sh
```

Node 20 is end-of-life. Node 22 and 24 are supported LTS lines as of this
update; see the [official Node.js release table](https://nodejs.org/en/about/previous-releases).

The file-sharing API still targets `net9.0`, so its app-specific setup installs
the .NET 9 SDK when necessary. Microsoft lists .NET 9 support ending November
10, 2026. Moving it to .NET 10 LTS should be handled in that application's own
repository rather than changing files under `apps/` here. See the
[official .NET support policy](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core).

### 4. Run a non-destructive preflight

```bash
bash scripts/deploy-all.sh --check
```

This validates every app config, renders every systemd unit, renders every
Nginx site, and runs a local `nginx -t`. It does not clone, pull, install app
dependencies, modify `/etc`, or restart anything.

### 5. Deploy everything

```bash
bash scripts/deploy-all.sh
```

That command deploys every application first and then installs every Nginx
site. It stops on the first failure.

To deploy only one application or one Nginx site:

```bash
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
7. prints service status automatically if startup fails.

It will not overwrite divergent Git history or a non-Git directory. Resolve
those conditions inside the relevant app checkout and rerun deployment.

`scripts/install-nginx-site.sh`:

1. loads hostname and port from the matching app config;
2. renders the selected `nginx/sites-available/*.conf` template;
3. locally checks the rendered Nginx syntax;
4. copies the shared snippet and rendered sites into `/etc/nginx`;
5. tests the complete installed configuration;
6. reloads (or starts) Nginx;
7. rolls back its installed files if testing or reload fails.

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

Get all apps working over HTTP first. Then use either:

- Certbot on the EC2 host for Nginx-managed TLS; or
- CloudFront plus an ACM certificate for an AWS-managed public TLS layer.

If CloudFront is used, preserve the original `Host` header behavior required by
these Nginx virtual hosts and avoid caching dynamic API responses unless that is
intentional.

## Repository layout

```text
apps/                    cloned application repositories (not edited here)
config/                  app, service, hostname, and port definitions
env/                     deployment environment inputs
nginx/sites-available/   rendered site templates
nginx/snippets/          shared reverse-proxy directives
scripts/                 bootstrap, preflight, and deployment automation
systemd/                 systemd unit template
```
