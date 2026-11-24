# Working on PHM

PHM is an independent, reusable manager for on-demand application runtimes. See
[README.md](README.md) for the current scope, architecture, and local commands.

- Use Node.js 24, strict TypeScript, and native Node APIs. Add a dependency only
  when it meets a demonstrated need.
- Keep contract validation, execution, and infrastructure separate. Pin
  upstream sources and preserve their history. Keep app-specific contracts,
  overlays, and delivery scripts under the ignored `workspace/`.
- Add native Node unit tests for configuration behavior changes. Before review,
  run the type check, unit tests, registry validation, and formatting and Git
  whitespace checks. Include untracked files in whitespace review.
- Keep secrets and credentials out of project JSON and Git. Review application
  sources and configuration before execution. Use argument arrays with shell
  execution disabled when implementing startup. Honor public deployment blocks.
- Only `workspace/README.md` and `workspace/.gitignore` belong in Git. Keep
  local runtime state and temporary build contexts in the workspace. Document
  implementation, verification, and production readiness in the relevant guide
  and use the backlog and handoff for current status.
- Local verification is permitted. Obtain explicit approval before staging,
  committing, pushing, creating a remote, deploying, provisioning cloud or paid
  resources, or changing DNS.
