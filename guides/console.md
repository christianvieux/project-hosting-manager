# PHM Console

Start PHM Console from the repository root on Linux or WSL with Node.js 24.

```sh
npm run console -- init
npm run console
```

Initialize the password once per workspace. Type it twice at the hidden
terminal prompts, then open [http://127.0.0.1:4427/](http://127.0.0.1:4427/).
Use the exact URL in a browser on the same computer. The
`phm.localhost` hostname also works when the browser resolves it to IPv4
loopback. `PHM_CONSOLE_PORT` changes
the port. The Console uses this checkout's ignored `workspace/` by default.
To choose another workspace, set `PHM_HOME` to an absolute path before
initialization and use the same value at launch.

Run the Console in the foreground and use Ctrl+C to stop it. If the port
is occupied, identify the listening process with `ss -ltnp 'sport = :4427'` before
starting another process. In WSL, open the numeric loopback URL in the
Windows browser using WSL's localhost relay.

The console binds to IPv4 loopback. One password grants operator access
to the selected workspace and the configured AWS identity. Sessions use
an HttpOnly, Secure, host-only cookie and expire after 30 minutes of inactivity
or eight hours total. Sign out to revoke the current session. Restarting
revokes all sessions. For password recovery, stop the server, move
`state/console/password.json` aside within the workspace, and rerun initialization
in a private terminal. The workspace's Console files are owner-controlled.

## Work with a local app

Choose **Local** for contracts, runtime controls, diagnostics, and workspace
settings. Choose **AWS** for published releases, production status, and
connection settings.

- In **Contract editor**, create a version 1 contract or import JSON. Use
  **Preview and edit JSON** to work directly with the schema and **Export JSON**
  for a portable copy. Switch freely between the form and JSON even while a
  draft fails validation. Malformed text stays in the JSON editor and the form
  shows the last parsed contract object. If you edit both drafts, choose
  which one to keep before saving. The validator points to the first failing
  field. Required and optional indicators show which inputs depend on your
  runtime. For a source pin, copy the full commit SHA from GitHub or run
  `git rev-parse HEAD` in the reviewed source checkout.
- Place a reviewed native entry under `workspace/packaging/`. **Calculate
  entry digest** reads the SHA-256 from that file. For Docker, prepare or load
  the reviewed image before starting.
- After registration, open the app in **Applications** and review the contract,
  pinned source, and executable entry or image. Use the explicit approval
  action to permit startup. Approval binds the saved bytes and verifies the
  referenced native file. An earlier approved fingerprint can be inspected
  or restored from **Applications**.
- Use **Applications** to start, stop, or restart an approved application.
  The controls follow the runtime's state, including changes made from a
  terminal. Open the loopback URL when the app is ready and use
  **Diagnostics** for health checks and logs. Compatibility registry status
  is visible in the Console. Manage supervised compatibility sessions
  with the [legacy CLI workflow](development.md#legacy-isolated-onboarding).

### Read readiness and diagnostics

**Starting** means PHM is still waiting for the first successful health
check. **Ready** means the configured endpoint returned the expected HTTP
status. A later health failure is **Unhealthy**. A startup timeout or failed
process is **Failed**. **Stopping** and **Stopped** describe shutdown.
PHM retains readiness for the exact local Docker launch across browser and
Console refreshes. A replacement container must pass its own check. Use
**Check health** to refresh the result and check its timestamp.

Open an app's **Diagnostics** from its details to see the configured
health route, current state, latest result, and available operation links.
The **Dependencies** section identifies the evidence for each reported
dependency, including cases where the application's readiness check itself
runs a database query or ping.

The log viewer can refresh a bounded tail, filter it by text, copy the
visible lines, and poll while the page is visible. Runtimes that may expose
private configuration keep the local operator restriction. Reviewed legacy
adapters can provide allowlisted events from a verified container. Docker
can remove logs when a container exits.

Each environment's **Activity** page tracks its operations across browser
refreshes and records interrupted console operations. Notifications link to
the specific operation. The application URL appears with current readiness
in Applications and Diagnostics. Check the relevant status before repeating an
interrupted publication or activation. CLI operations can also change the
workspace. Reopen the application's saved contract if the Console reports a
fingerprint conflict.

### Remove a local application

Open **Local → Applications**, select a version 1 contract, and choose
**Remove application**. Type the application ID to confirm. PHM requires a
stopped local runtime, a readable production catalog and lease, and no
published release or active production lease for that ID. Unpublish through
**AWS → Applications** and wait for any session to finish before retrying.

Removal deletes the registration, its approval, and the saved Console
contract history and associated approvals. It retains source, images,
archives, local settings, logs, secrets, persistent data, and AWS resources.
You can register the same ID again. The new registration needs fresh approval.
Archive a same-ID local compatibility manifest before removing its version 1
contract. The compatibility registry itself and custom Docker drivers whose
workloads PHM cannot verify are outside this workflow.

## Connect to an installed AWS stack

Use the authorized AWS CLI profile for the deployed account. **AWS → Settings**
stores non-secret installation values under `state/console/` in the ignored
workspace. Settings take effect after a restart. Launch environment values
take precedence over saved settings.

| Setting | Environment override | Example |
| --- | --- | --- |
| AWS CLI profile | `AWS_PROFILE` | `phm-operator` |
| Region | `AWS_REGION` | `us-east-1` |
| Artifact bucket | `PHM_ARTIFACT_BUCKET` | `example-phm-artifacts` |
| Lease and catalog table | `PHM_LEASE_TABLE` | `phm-prototype-lease` |
| EC2 instance | `PHM_INSTANCE_ID` | Instance ID from the deployed stack |
| Launcher URL | `PHM_LAUNCHER_URL` | `https://demo.example.com` |
| Activation token file | `PHM_ACTIVATION_TOKEN_FILE` | Absolute path to the existing owner-only token file |
| Project domain | `PHM_PROJECT_DOMAIN` | `projects.example.com` |

The Console uses the project domain and the preferred labels from
`public-projects.tfvars.json` in its local workspace to display visitor
links. Use the same file for deployment. Each project keeps its registered
ID for status and operations. [Hostname configuration](../infra/README.md#keep-existing-visitor-urls)

Choose **Check production** to verify identity, the managed catalog, and the
host and lease state. Authentication, catalog reads, lease reads, and launcher
access are reported separately. Publish requires catalog read access and a
configured artifact bucket. AWS still checks write permissions on the
actual operation. For an expired IAM Identity Center session, run
`aws sso login --profile phm-operator` and check again. Catalog and lease status
require `dynamodb:GetItem` scoped to the corresponding rows. Host state requires
`ec2:DescribeInstances`. Publication requires separate, scoped writes.
[Deployment policies](../infra/iam/README.md)

For administrative controls, save the launcher URL and activation token
file together in **AWS → Settings**, then restart the Console. Keep the
existing 64-character lowercase hex token in an owner-only regular file
with mode `0600`. Enter its path in Settings. The local Console server
reads the file and sends its contents exclusively to the configured HTTPS
launcher origin. When overriding the token path from the environment,
supply the launcher origin through the environment as well. A launcher
override for a different origin requires its own token file override.

In **AWS → Applications**, use **Pause activations** to start maintenance
and **Resume activations** to reopen access. Active sessions can still
report status and shut down. Pausing cancels queued restarts and blocks
new visitor and operator activations. For disabled production controls,
hover or focus the control to read its reason.

## Publish a release

1. In **AWS → Deployment**, select a registered Docker application. Review
   its source, Dockerfile, and image and test it locally.
2. Export the single-platform release to `workspace/artifacts/`.
   **Calculate and verify archive metadata** fills in the size, archive
   and OCI manifest digests, and image identity. If the app declares
   required production settings, fill those in the **Release contract** and
   use **Verify archive and fill metadata** there.
3. Save and approve the final contract. In **Deployment**, supply the
   workspace-relative archive path and confirm publication. Enable visitor
   access only for intentionally public releases. The operator needs to add
   or confirm the project's DNS record separately.
4. Use **AWS → Applications** to check the published fingerprint, URL,
   readiness, and session deadline. In shared mode each row has its own
   activation, shutdown, restart, and available logs. Restart selects the
   currently published release. **Overview** shows available host capacity
   and the latest EC2 CPU credit balance when the selected profile can read
   CloudWatch. Unpublication removes visitor access and future selections.
   Stop an existing session from its application row.

The [terminal walkthrough](operations.md#publish-a-managed-application)
covers the Docker export, local smoke test, and AWS sequence.

## Environment and secrets

Open **Environment** from an application's details. The Local and AWS
views show each known variable's stage, status, source, and the action needed
after a change. Build inputs come from reviewed packaging. Local runtime
values come from saved workspace settings, the Console launch environment,
or a reviewed application adapter. Mixed configuration files are represented
by their reference and status, with their contents kept private.
Production ordinary values come from the saved release contract and need
review, publication, and a new session to take effect.

The Console checks local secret file metadata and, with permission, AWS
Parameter Store metadata. A configured secret reference indicates storage
exists. Application diagnostics verify whether the runtime can use it.
Inherited values and secret references are shown without retrieving their
values. Secret writes use password fields and apply on a new run.

Use ordinary names in `environment.required`. Values entered in
**Applications** apply to the next app start from the console. Values from
the operator's environment can satisfy the same names on the command line.
Production values come from `release.production.settings` in the approved
contract. Use harmless values in both places, such as `APP_MODE=demo`.

Declare a secret reference in the editor. Enable the local file flag to set
its value under **Local → Applications**, using
`secrets/<id>/<NAME>` with mode `0600`. For AWS, use **Production secrets**
under **AWS → Deployment** and an authorized writer profile with CLI history
disabled. The
production runtime supplies references as `<NAME>_FILE` in the container.
The app should read that file. To rotate a value, select the replacement
option, confirm the write, then start a fresh session with the updated value.
Saved secret values are write-only in the console.

## Diagnose a failure

| Symptom | Check |
| --- | --- |
| App fails validation | Open the indicated field and compare its accepted values in the [contract reference](contracts.md). |
| App starts but stays unhealthy | Check the status expected by the health route, configured port, and local logs. Review the saved settings and declared secret files. |
| Docker fails to start | Check Engine 28 or later, the local socket, and whether the pinned image exists. Rebuild or load the reviewed image if required. |
| Production host is busy or start requests are throttled | Check the lease and deadline. Wait for the host to become available or for the request throttle to clear. |
| AWS identity works but a status read or write fails | Verify the intended stack and ask the operator to check the exact role action and resource. |
| A production release fails startup | Check the lease diagnostics. Ask an authorized host operator to inspect `journalctl -b -u phm-managed.service`. Production Docker logs are disabled when the contract declares secrets. |
| Runtime logs require operator access | Use the terminal on the authorized system. The console reads native logs and logs from eligible Docker sessions when the contract declares no environment settings or secret references. |

Keep the Console local. Existing production launcher and visitor routes serve
applications, while the Console's administrative API stays on loopback.
