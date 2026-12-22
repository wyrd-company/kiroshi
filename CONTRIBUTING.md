# Contributing to Kiroshi

## Reporting an issue

Use [GitHub Issues](https://github.com/wyrd-company/kiroshi/issues) to report a bug or propose a change. Include the Kiroshi version, the T3 Code Desktop version when relevant, what you expected, what happened, and the commands or inputs needed to reproduce it.

## Setting up

Install [Task](https://taskfile.dev/) 3.55.0, [uv](https://docs.astral.sh/uv/) (which runs the pinned `rumdl` and `ryl` linters), [Intentional CLI](https://github.com/wyrd-company/intentional-cli) 0.6.4 (recorded in `.github/actions/intentional/action.yml`), [Lefthook](https://lefthook.dev/), Node.js 26.14.0 (the version pinned in the active release input), and the pnpm version pinned in `packages/frontend-extensions/package.json`. Put Node.js 26.14.0 first on `PATH`, then install the repository's git hooks:

```sh
lefthook install
```

## Making a change

Create a branch from `main` and write commit messages in [Conventional Commits](https://www.conventionalcommits.org/) format. Keep prose unwrapped across Markdown and YAML files (one paragraph, list item, or YAML string per line), and run `task format` when editing documentation or configuration. Open a pull request against `main` describing what changed, linking the issue it serves, and summarizing how it was verified. Changes to `derivation/`, `packages/frontend-extensions/`, or `release-inputs/` also require the derivation build checks described in [derivation/README.md](derivation/README.md).

## Checking a change

Run `task check` before pushing to run the same checks as pull request CI. Use `task lint` for fast local formatting and documentation checks, `task test` to run all script and package test suites, or `task audit` to check packages for known advisories. To run a single Node.js test file directly, pass it to `node --test`.

```sh
task check
```
