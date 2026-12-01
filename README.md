# Project Hosting Manager

PHM runs reviewed applications on demand. Use it to test a pinned release
locally or put a small HTTP demo online for a short session, then stop the
compute when the session ends. A version 1 contract describes the runtime,
ports, health check, configuration, and limits.

Use **PHM Console** for the guided browser workflow or **`phm`** for the same
registry and runtime from a terminal. Both use the ignored local workspace.
The Console listens on loopback and needs no cloud resources of its own.

## Quick start

Use Node.js 24 on Linux or WSL and a browser on the same computer. From a
fresh checkout, run these commands:

```sh
npm ci
node examples/hello/prepare.mjs
npm run console -- init
npm run console
```

Set a password of at least 14 characters when prompted. Open
[PHM Console](http://127.0.0.1:4427/) and sign in. In **Local → Contract editor**,
import `workspace/packaging/hello/contract.native.json`, validate it, and
choose **Register application**. In **Applications**, review the contract and
the example source, approve it, and choose **Start locally**.

When the app is ready, open [the hello app](http://127.0.0.1:4329/).
Expect `Hello from PHM.`
Use the app’s **Diagnostics** to see the health check and available logs.
Stop the app from **Applications** when you finish. The example runs with
Node.js alone. See the [example source](examples/hello/) or follow the
[terminal quick start](guides/operations.md#run-from-the-local-workspace).

## Where PHM runs

| Workflow | Requirements |
| --- | --- |
| Local native | Node.js 24 and reviewed JavaScript. Runs as the current user. |
| Local Docker | Docker Engine 28 or later on a local socket, with the reviewed image already built or loaded. |
| AWS production | AWS CLI v2, a deployed PHM stack, an authorized profile, and a reviewed Linux x86-64 Docker image for each app. |
| Anonymous visitor launch | The managed catalog, an HTTPS project domain mapping, and an explicitly public release. |

Managed production supports independent reviewed HTTP applications on one
EC2 host when shared mode is enabled and capacity is available. Project
hostnames use the existing private origin and bounded HTTP forwarding
through `/app`. The proxy supports buffered HTTP bodies up to 1 MiB.
Streaming and WebSockets are outside the supported profile. See the
[architecture guide](guides/architecture.md) for routing and isolation.

## Connect to AWS

If your organization uses IAM Identity Center, create a dedicated profile
for the approved account and role. Verify the identity before publishing or
controlling the host.

```sh
aws configure sso --profile phm-operator
aws sso login --profile phm-operator
aws sts get-caller-identity --profile phm-operator --region us-east-1
```

In **AWS → Settings**, enter the profile, region, artifact bucket, lease table,
instance ID, and deployed launcher URL. Save and restart the console, then
choose **Check production**. Role permissions determine which reads and
mutations succeed. To use production controls, save the private activation
file path alongside the launcher origin in AWS Settings. [Console setup](guides/console.md#connect-to-an-installed-aws-stack) · [AWS CLI SSO](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html)

## Release and operate apps

1. Pin and review the source and runtime. Prepare a reviewed Dockerfile if
   the target is AWS.
2. Create or import the contract, validate it, and approve the saved
   fingerprint. Editing the saved contract changes what PHM will approve.
3. Start locally and check the real URL, health response, and diagnostics.
4. For AWS, export the reviewed image, verify its archive metadata, and
   approve the final contract. Publish it from **AWS → Deployment**.
5. Confirm activation or configure the optional visitor URL. Check readiness
   and stop the session from **Applications** when finished.

The [manual deployment guide](guides/operations.md) covers the terminal path,
including `register`, `validate`, `approve`, `start`, `publish`, `activate`,
`production-status`, `production-stop`, and `unpublish`. Use the
[contract reference](guides/contracts.md) when adapting an app and the
[AWS runbook](infra/README.md) when installing or updating the infrastructure.

Ordinary settings and secret references have separate fields. Local settings
come from the launch environment or the Console's private workspace settings.
Production ordinary settings go in the release contract. Actual secrets live
in owner-only local files or AWS Parameter Store SecureStrings.
[Configuration and troubleshooting](guides/console.md#environment-and-secrets)

## How PHM limits cost

PHM throttles start requests and bounds each application's idle and total
runtime. The shared host stops after the last application has ended and
cleaned up. The sweep and independent guest watchdog reconcile unplanned
shutdowns. Frequency of use, traffic,
regional prices, and retained storage determine the bill. [Cost model](infra/README.md#cost-estimate)

For startup problems, begin with the Console's **Diagnostics** view or
`npm run phm -- doctor <id>`. Check the contract's port, health path, and
expected status. For cloud sessions, see
[production diagnostics](guides/operations.md#diagnose-and-recover-a-production-session).
For development and verification commands, see [Development](guides/development.md).
