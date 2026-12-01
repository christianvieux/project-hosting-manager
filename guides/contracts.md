# Version 1 application contracts

A contract is a JSON document of at most 64 KiB. The CLI and Console share
the [validator](../src/catalog.ts). Fields marked required must be supplied.
The editor prepopulates example values for a new draft. The validator
supplies the defaults documented below.

## Identity and runtime

| Field | Required | Accepted values and behavior |
| --- | --- | --- |
| `version` | Yes | Integer `1`. |
| `id` | Yes | 1–63 lowercase letters, digits, or internal hyphens. Example `hello-web`. Must match the catalog filename. |
| `displayName` | Optional | Up to 80 characters for the production launchers and Console. PHM uses a readable form of the application ID when omitted. |
| `sources` | Yes | Array of up to eight source pins. It can be empty when a reviewed driver is present. Production uses the first pin as the expected OCI source label and revision. |
| `sources[].url` | Per source | HTTPS repository URL, with a path and without credentials, query, or fragment. Example `https://github.com/example-org/hello`. |
| `sources[].commit` | Per source | Full 40-character lowercase hexadecimal Git commit. |
| `runtime.mode` | Yes | `native` or `docker`. Native runs one service. Driver-free local Docker and managed production support one service. |
| `runtime.driver` | Native only | Required for native. Optional for a reviewed local Docker driver. Omit for managed production. |
| `runtime.driver.entry` | With driver | Workspace-relative path using letters, digits, underscores, hyphens, and interior dots. Parent paths are invalid. Example `packaging/hello/server.mjs`. |
| `runtime.driver.sha256` | With driver | 64 lowercase hex characters, without a prefix. PHM verifies the file before approval and execution. |
| `runtime.driver.args` | With driver | Array of up to 16 strings of at most 512 characters, without control characters. Use `[]` for image or entry defaults. |

## Services and routing

| Field | Required | Accepted values and behavior |
| --- | --- | --- |
| `services` | Yes | One to eight services in the schema. The first serves the application route. |
| `services[].id` | Per service | Unique lowercase ID following the application ID pattern. |
| `services[].image` | Docker only | `sha256:<64 hex>` or `registry/repository@sha256:<64 hex>` without a tag. Managed production requires a local `sha256:…` identity that matches the archive. |
| `services[].port` | First service | Distinct local TCP port from 1024 to 65535. Example `4329`. |
| `services[].containerPort` | Optional | TCP port from 1024 to 65535. Defaults to the service port. |
| `services[].memoryMiB` | Per service | Integer 16–896. Managed production caps this at 256. The native runtime passes it to Node as a heap limit. Docker applies a container limit. |
| `services[].args` | Optional | Up to 24 argument strings, 1–512 characters per string without control characters. Passed directly after the Docker image name. Omit to use image defaults. |
| `services[].health` | First service | HTTP GET readiness check. |
| `services[].health.path` | With health | Root or absolute path using letters, digits, underscores, hyphens, and slash separators. Example `/health`. |
| `services[].health.status` | With health | Exact HTTP status from 200 to 599. Example `200`. |
| `routing.path` | Yes | `/` or `/app`. Managed production requires `/app`. |
| `routing.cookies` | Yes | Up to eight distinct forwarded cookie names, each 1–80 letters, digits, dots, underscores, or hyphens. Public releases require the `__Host-` prefix. Use `[]` if unused. |

Set `routing.browserCache` to opt in for explicitly reviewed, public assets.
Omit the field to disable CSS, JavaScript, and font caching. Use up to
32 exact application paths and a lifetime of 1–3,600 seconds.

```json
{
  "path": "/app",
  "cookies": [],
  "browserCache": {
    "maxAgeSeconds": 300,
    "paths": ["/app/assets/site.a1b2c3.css", "/app/assets/main.d4e5f6.js", "/app/assets/site.woff2"]
  }
}
```

Only list assets whose bytes are public and independent of the visitor or
session. The origin must return a matching static media type and an explicit
`Cache-Control: public, max-age=N` with a positive age. PHM uses the smaller
of the two ages and emits a private browser cache policy. Query strings,
credentials, cookies, ranged requests, and responses other than HTTP 200
are excluded. Use filenames that change with the content so that a new
release's HTML can reference the new bytes immediately. A browser can keep
a previously cached URL until its age expires, including after disabling
the policy or unpublishing. Reapprove and republish changes to the cache
policy. The change requires the corresponding managed host and proxy versions.

## Settings, secrets, and lifecycle

| Field | Required | Accepted values and behavior |
| --- | --- | --- |
| `environment` | Yes | Object with `required` and `secrets` arrays. Use empty arrays for unused entries. |
| `environment.required` | Yes | Up to 16 ordinary environment names. Uppercase letters, digits, and underscores, with a letter or underscore first. Names are 1–96 characters. |
| `environment.secrets` | Yes | Up to 16 references. Their names follow the same pattern and must be distinct from ordinary names. |
| `environment.secrets[].name` | Per secret | Environment name the app consumes locally. Production supplies the path as `<NAME>_FILE`. |
| `environment.secrets[].parameter` | Per secret | Exact path `/phm/apps/<id>/<NAME>`. The value belongs in Parameter Store or a local secret file. |
| `environment.secrets[].local` | Optional | Boolean, default `false`. When `true`, local starts read `secrets/<id>/<NAME>`. |
| `lifecycle.idleTimeoutMinutes` | Yes | Integer 1–20 and at most the maximum runtime. |
| `lifecycle.maxRuntimeMinutes` | Yes | Integer 1–60. Applies to native supervision and managed production. Direct local Docker is a manual run until stopped. |
| `lifecycle.stopSeconds` | Yes | Graceful stop duration from 1 to 30 seconds. |

The engine reserves `AWS_`, `PHM_`, `NODE_`, `LD_`, `DYLD_`, `DOCKER_`,
and `NPM_` prefixes and the names `PATH`, `HOME`, `PORT`, `HOST`, `ENV`,
`IFS`, `SHELL`, and `BASH_ENV`. PHM sets the runtime port and host details.

## Managed release

| Field | Required | Accepted values and behavior |
| --- | --- | --- |
| `release` | Docker only, optional | Archive metadata. Required for publication. |
| `release.archiveSha256` | With release | SHA-256 of the exact compressed archive, 64 lowercase hex characters without a prefix. |
| `release.bytes` | With release | Archive size in bytes, integer 1–536870912. The verifier permits up to 768 MiB expanded. |
| `release.production` | For managed publication | Single-service, driver-free Docker profile with routing at `/app`, at most 256 MiB memory, and one primary source pin. |
| `release.production.manifestSha256` | With production | Digest of the single Linux amd64 OCI manifest, without `sha256:`. |
| `release.production.settings` | With production | Object with exactly the names declared in `environment.required`. Each value is a nonempty ordinary string of at most 512 characters and contains no control characters. Use `{}` if unused. |

The optional `release.production.network` defaults to `{"mode":"isolated"}`.
For outbound TCP, declare up to eight distinct, exact DNS names and each
approved port. Ports 53 and the application listener are reserved. HTTPS
keeps the original hostname for TLS verification. For MongoDB SRV discovery,
set `srv` to the TCP service label, normally `mongodb`. PHM checks that all
members remain in the seed's parent DNS domain and use the approved port.

```json
{
  "mode": "outbound",
  "destinations": [
    {"host": "api.example.com", "port": 443},
    {"host": "cluster.example.net", "port": 27017, "srv": "mongodb"}
  ]
}
```

Managed outbound uses TCP and public IPv4 upstreams. The in-container
resolver only answers approved names and discovery records. The host
refreshes the upstream addresses during the lease. The app must validate
TLS certificates and use hostnames for approved services.

Set `release.production.storage` to `{"persistent":true}` to mount the
application's own writable directory at `/var/lib/phm-data`. The app runs as
UID/GID 1000. Keep initialization and migration in the reviewed container.
Shared production limits that filesystem to 256 MiB. The published catalog
derives a reservation from the approved service memory, outbound policy,
and storage opt-in. The same contract format applies to existing releases.
Local drivers keep their existing configuration.

Visitor access is a catalog option selected at publication, using
`publish --public` or the Console checkbox. An existing compatibility
registry block takes precedence. Within one managed catalog, cookie names
must remain distinct across releases. The archive tag is
`phm-managed/<id>:<commit>` and its source and revision labels must match the
first pin.

## Native example

The reusable example prepares this contract with the entry digest derived
from [server.mjs](../examples/hello/server.mjs).

```json
{
  "version": 1,
  "id": "hello",
  "sources": [],
  "runtime": {
    "mode": "native",
    "driver": {
      "entry": "packaging/hello/server.mjs",
      "sha256": "e6e0bc9ca7211821a973397e4e2bd5e338d0bf251e169ad7ff2f556445f9d3f9",
      "args": []
    }
  },
  "services": [{ "id": "web", "port": 4329, "memoryMiB": 128, "health": { "path": "/health", "status": 200 } }],
  "environment": { "required": [], "secrets": [] },
  "lifecycle": { "idleTimeoutMinutes": 5, "maxRuntimeMinutes": 15, "stopSeconds": 5 },
  "routing": { "path": "/", "cookies": [] }
}
```

## Production Docker example

Replace the illustrative revision, IDs, digests, and archive size with the
reviewed build's values. The app serves `/app`, reads `PORT` and `APP_MODE`,
and reads the key from the file named by `APP_SIGNING_KEY_FILE`.

```json
{
  "version": 1,
  "id": "hello-docker",
  "sources": [{
    "url": "https://github.com/example-org/hello",
    "commit": "0123456789abcdef0123456789abcdef01234567"
  }],
  "runtime": { "mode": "docker" },
  "services": [{
    "id": "web",
    "image": "sha256:f5f6061d272705b5038fa6262b71fbecadf542d6deca9c4fdd5f307130ca3d38",
    "port": 4330,
    "containerPort": 8080,
    "memoryMiB": 128,
    "health": { "path": "/health", "status": 200 }
  }],
  "environment": {
    "required": ["APP_MODE"],
    "secrets": [{ "name": "APP_SIGNING_KEY", "parameter": "/phm/apps/hello-docker/APP_SIGNING_KEY" }]
  },
  "lifecycle": { "idleTimeoutMinutes": 5, "maxRuntimeMinutes": 15, "stopSeconds": 5 },
  "routing": { "path": "/app", "cookies": ["__Host-hello_session"] },
  "release": {
    "archiveSha256": "c9e8d5b4012fbc6fbe798e0353a62b87b868aa7278be4fd8c482521860a2a645",
    "bytes": 80558504,
    "production": {
      "manifestSha256": "f5f6061d272705b5038fa6262b71fbecadf542d6deca9c4fdd5f307130ca3d38",
      "settings": { "APP_MODE": "demo" }
    }
  }
}
```

[Docker template](../examples/hello/contract.docker.json) · [Publication walkthrough](operations.md#publish-a-managed-application)
