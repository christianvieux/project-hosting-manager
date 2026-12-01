# Working on PHM

Start with the [README](README.md). Use the [architecture guide](guides/architecture.md)
for component boundaries, the [development guide](guides/development.md) for
local checks, and the [operations guide](guides/operations.md) for deployment
and recovery. Consult the optional private notes in `workspace/docs/` when
available. A fresh checkout and its public guides must work on their own.

- Use Node.js 24, strict TypeScript, and native APIs where practical. Separate
  validation, execution, and infrastructure. Use argument arrays with shell
  execution disabled. Pin upstream inputs and preserve their history.
- Keep application files, runtime state, and credentials out of Git. Only
  `workspace/README.md` and `workspace/.gitignore` belong in Git under
  `workspace/`. Review applications before running them and honor release blocks.
- Add focused native Node tests for configuration behavior changes. Review
  registry validation, type checking, tests, formatting, and whitespace,
  including new files. Complete the [final documentation review](guides/development.md#final-documentation-review)
  before publishing changes.
- Obtain explicit authorization before staging, committing, pushing, creating
  a remote, deploying, provisioning paid or cloud resources, or changing DNS.
