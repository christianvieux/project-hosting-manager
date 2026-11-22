# Working on PRM

PRM is an independent, reusable manager for on-demand application runtimes. See
[README.md](README.md) for the current scope, architecture, and local commands.

- Use Node.js 24, strict TypeScript, and native Node APIs. Add a dependency only
  when it meets a demonstrated need.
- Keep registry validation, runtime management, deployment packaging, and
  infrastructure separate. Reference original repositories at pinned commits
  and preserve their source and history.
- Add native Node unit tests for configuration behavior changes. Before review,
  run the type check, unit tests, registry validation, and formatting and Git
  whitespace checks. Include untracked files in whitespace review.
- Keep secrets and credentials out of project JSON and Git. Review application
  sources and configuration before execution. Use argument arrays with shell
  execution disabled when implementing startup. Honor public deployment blocks.
- Keep Dockerfiles and reviewed file allowlists under `packaging/<project-id>/`.
  Export upstream source only into ignored, temporary build workspaces.
- Local verification is permitted. Obtain explicit approval before staging,
  committing, pushing, creating a remote, deploying, provisioning cloud or paid
  resources, or changing DNS.
