# Local PHM workspace

PHM uses this directory for local application data. Git tracks this README and
the ignore rules. Keep contracts, credentials, application source, and runtime
files in the ignored paths below.

| Path | Contents |
| --- | --- |
| `docs/` | Optional private handoff, backlog, and portfolio notes |
| `catalog/` | JSON contracts and the compatibility registry |
| `packaging/` | Reviewed app build files, overlays, and delivery scripts |
| `artifacts/` | Release inputs and verified archive cache |
| `state/` | Approvals, process state, Console settings and password verifier, and disposable app data |
| `logs/` | Native runtime diagnostics |
| `secrets/` | Owner-only local secret files |

Run `npm run phm -- list` to see installed contracts or launch the
[Console](../guides/console.md) to manage them.
A fresh checkout starts with an empty catalog. See the
[development guide](../guides/development.md) for registration and the
[operations guide](../guides/operations.md) for startup and recovery.

Use owner-only permissions for runtime data and mode `0600` for secret files.
Set `PHM_HOME` to an absolute path to use another workspace. The managed AWS service uses
`/var/lib/phm-managed`.
