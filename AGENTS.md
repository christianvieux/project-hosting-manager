# Working on PHM

Start with the [README](README.md) for setup, component boundaries, local
checks, and operational workflows.

- Use Node.js 24, strict TypeScript, and native APIs where practical. Separate
  validation, execution, and infrastructure. Use argument arrays with shell
  execution disabled. Pin upstream inputs and preserve their history.
- Keep application files, runtime state, and credentials out of Git. Only
  `workspace/README.md` and `workspace/.gitignore` belong in Git under
  `workspace/`. Review applications before running them and honor release blocks.
- Add focused native Node tests for configuration behavior changes. Review
  registry validation, type checking, tests, formatting, and whitespace,
  including new files. Before publishing, review commands, links, claims,
  and attribution in the full diff against the checks actually run.
- Obtain explicit authorization before staging, committing, pushing, creating
  a remote, deploying, provisioning paid or cloud resources, or changing DNS.
