<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# AGENTS.md - Guide for AI Coding Agents

You are contributing to Karta, an Apache 2.0 open-source Kubernetes project. Stack: Go 1.27, controller-runtime, Helm. Goal: a CRD that lets controllers and platforms inspect, modify, and manage workloads of any type without per-CRD adapters.

If you are an AI coding agent (Cursor, Codex, Claude Code, Aider, Continue, Copilot, etc.) opening this repo for the first time, read this file end to end before making changes. For Claude Code, the sibling `CLAUDE.md` imports this file via `@AGENTS.md`.

## Boundaries

Always do:
- Run `make check` before pushing.
- Sign off commits with `-s` (DCO).
- Cryptographically sign commits with `-S` using a configured GPG or SSH key.
- Add SPDX + copyright header to new source and Markdown files.
- Use Conventional Commits: `feat(scope):`, `fix(scope):`, `refactor(scope):`. Match an existing scope from `git log` when possible.
- Reference an open GitHub issue of this repository in the PR description with a closing keyword, for example `Fixes #123`. The issue must be assigned to the PR author before the PR opens. If it is not, the PR issue gate workflow closes the PR. Ask a maintainer for the assignment first.
- Regenerate manifests after changing API types: `make lib-generate && make lib-manifests`.
- Ship a recorded e2e flow with every new catalog definition (see Catalog Definitions in `CONTRIBUTING.md`): the recording is how the mapped states are proven, and the replay suite keeps proving them.
- Add an executable `check-updates.sh` and offline Go tests for every new external workload or infrastructure operator; follow [Adding an operator](hack/e2e/README.md#adding-an-operator) and run `make test-e2e-updates`.
- Use `git mv` when moving files so history is preserved.

Discuss in the PR description:
- Adding a new third-party Go module (license, alternatives considered).
- Breaking changes to public CRD fields or Helm values.
- Renaming or moving Go packages.
- Changes to `.github/workflows/`.

Never do:
- Hand-edit `charts/karta/crds/`. These are generated. Edit `karta/sdk/pkg/api/runai/v1alpha1/` and run `make lib-manifests` instead.
- Add a `replace` or `exclude` directive to `karta/sdk/go.mod`. It is the published module; `make modules-check-lib` fails on either.
- Disable a `golangci-lint` rule to silence a warning. Fix the underlying issue.
- Include URLs to private or login-gated resources (e.g., company Confluence, Jira, or wikis) in commits, code, or docs.
- Reference unannounced or non-public product features.
- Reference customer or partner names without their explicit permission.
- Push speculative commits to debug CI.

## Security and Secrets

Boundaries for anything touching credentials or security-relevant configuration:

- Never commit credentials of any kind: API keys, tokens, kubeconfig files, certificates, private keys, registry passwords. This applies to test fixtures and examples too.
- Use placeholder values in examples and fixtures. Never paste command output that may embed real cluster endpoints, node names, or internal hostnames.
- Code that needs a secret reads it from an environment variable or a mounted Kubernetes Secret. Document the variable name, never a value.
- Do not add new scripts or workflow steps that download and execute unpinned remote code. Pin the exact version, and verify it against the project's published checksums where upstream provides them. The golangci-lint installer the Makefiles invoke is pinned to `GOLANGCI_LINT_VERSION` and follows upstream's recommended install path; hardening it further is welcome as a separate change.
  - Exception: `.github/workflows/request-nvskills-ci.yml` calls `NVIDIA/skills/.github/workflows/team-request.yml@main` with the `NVSKILLS_CI_DISPATCH_TOKEN` secret. NVSkills CI requires its current request workflow template, which calls the shared workflow at `main`. `NVIDIA/skills` is in `ignoreDeps` in `renovate.json` so Renovate does not pin it. Do not extend this exception to other workflows or secrets.
- Do not weaken webhook TLS or RBAC defaults in the Helm chart to simplify local development. Use the documented certificate modes instead (`docs/configuration/karta-operator/configure-webhook-certificates.md`).
- A secret committed by mistake is not fixed by a follow-up commit. History must be rewritten and the credential rotated. Report it per `SECURITY.md`.

Good and bad examples:

```text
Good example value:  image: ghcr.io/example/inference:v1.2.3
Bad example value:   image: registry.internal.corp/team/inference:latest

Good secret handling:  token := os.Getenv("GITHUB_TOKEN")
Bad secret handling:   token := "<a real token pasted here>" hardcoded in a test
```

For vulnerability handling and disclosure, `SECURITY.md` is authoritative.

## Repo Layout

- `karta/sdk/` Karta Go library module (`karta/sdk/pkg/`), its tests, and its e2e recordings (`test/e2e`)
- `cli/` `kli` CLI module
- `operator/` operator module
- `charts/` Helm chart (CRDs auto-generated)
- `docs/` Pre-built Karta definitions and guides

## Documentation

Before you edit, create, or review a page under `docs/`, read [docs/AGENTS.md](docs/AGENTS.md).

## Build, Test, Lint

One `Makefile` at the repository root is the only one in the repo; there is no per-component Makefile. Use it to build, test, lint, and generate code. `make help` lists everything.

`make check` is the full Go presubmit and CI runs it verbatim, but CI also runs `helm-lint`, `helm-validate`, `image-lock-verify`, `image-lock-test` and `lint-shell`, so a green `check` alone does not guarantee a green CI. `check` needs `helm` on the PATH for the chart admission tests. `lint` is read-only; `fmt` and the per-component `fmt-*` targets are the only ones that rewrite files. For a single test use `go test` inside the module's directory.

The library is the `karta/sdk/` module, and there is no `go.work`. `cli`, `operator`,
`karta-wasm`, `test/e2e`, and the Go tutorials under `docs/tutorials/` require it at `v0.0.0` with a
relative `replace`, so each module builds against the library in the same
checkout. Run Go commands from a module's directory. The root `go.mod` is a
deprecation stub for the library's old path: it has no packages, and nothing may
be added to it. Do not add a `go.work`: the Makefile sets `GOWORK=off` for every
recipe, so a workspace would change what you build locally but not what CI builds.

## Code Style

### Naming and Go patterns

- Files `snake_case.go`; types `PascalCase`; interfaces `-er` suffix or `Interface`; boolean predicates use `is`/`has`/`should` prefix.
- File layout: types, consts, and vars first, functions after, in rough call order. The main type leads, and a type is declared right below its first user (never after a function that uses it).
- `context.Context` first parameter; pointer receivers for state-mutating methods; constructors return interface types when an interface exists; wrap errors with `%w`; do not log and return the same error.
- Test files live next to the code (`*_test.go` in the same package).
- Prefer idiomatic go and effective go best practices (switch/case blocks, sentinel error types etc) 
- Keep code inline, only write helper functions if you test them later or they are re-used elsewhere  
- Prefer idiomatic go and effective go best practices (switch/case blocks, sentinel error types etc).
- Keep code inline, only write helper functions if you test them later or they are re-used elsewhere.

### Linter

`golangci-lint v2` (config: `.golangci.yml`). Active: `gofmt`, `goimports`, `errcheck`, `govet`, `unused`, plus standard presets. `errcheck` is relaxed for `*_test.go`; generated files (`zz_generated.*`) are skipped. Do not disable a rule to silence a warning; fix the issue.

### Comments and Markdown

- Self-documenting code; add a comment only when the *why* is non-obvious. No first-person pronouns (`I`, `we`).
- No ticket, issue, PR or CVE identifiers in code or comments; tracker references go in the PR description.
- Markdown: short sentences, no bold for emphasis, no emojis, no em-dash (U+2014), ASCII only.
  - Exception: NVSkills CI writes `BENCHMARK.md`, `skill-card.md` and `skill.oms.sig` in a skill directory when it signs the skill. Leave them as it writes them, without an SPDX header and with its formatting: any edit breaks the signature until the next NVSkills CI run.

## Commits and Pull Requests

Commit messages follow Conventional Commits v1.0.0 with a DCO sign-off (`git commit -s`, real name required). The format, allowed types, and scope conventions are documented in `CONTRIBUTING.md` under Commit Messages; that section is the single source of truth. Do not restate the format here.

Each commit also requires a cryptographic signature, which proves that the signing key signed the commit.
Use `git commit -s -S` to include both the DCO sign-off and the signature.
Follow [Commit signing](CONTRIBUTING.md#commit-signing) for key setup and GitHub verification guidance.
Only rewrite commits or force-push when the contributor explicitly requests it.

Use the PR template at `.github/PULL_REQUEST_TEMPLATE.md`. Required: link to an open issue that is assigned to the author, with a closing keyword. Run `make check`, add or update tests (or explain why none).

## SPDX Headers

Every new source/Markdown file starts with `SPDX-License-Identifier: Apache-2.0` and `Copyright (c) 2026 NVIDIA Corporation`, in the file's comment syntax (Go `//`, Markdown `<!-- -->`, YAML/shell `#`).

Exception: a Markdown file whose only content is an `@` import directive (for example, a sibling `CLAUDE.md` containing only `@AGENTS.md`) has no header.

## Third-Party Dependencies

Allowed licenses: MIT, BSD-2/3, Apache 2.0, ISC. Disallowed: GPL, LGPL, AGPL, any copyleft. After adding a Go module:

1. `make generate-licenses` to refresh `NOTICE` and `THIRD_PARTY_LICENSES`.
2. Name the dependency and version in the commit body.

`go-licenses` runs in `make validate` and CI. License drift fails the build.

`NOTICE` and `THIRD_PARTY_LICENSES` list Go modules only. For an npm dependency of `headlamp-plugin/`, check the license against the allowed list above, and name the package, its version and the change in the production bundle size in the PR description and the commit body.

## Tests

Unit tests live next to the code (`*_test.go` in the same package). Mocks are regenerated by `make lib-generate-mocks` (also run by `make test`). Integration fixtures live under `karta/sdk/test/`.

## Where to Ask

- Contributing process: `CONTRIBUTING.md` (DCO text, PR flow).
- Project owners: `OWNERS`, `MAINTAINERS.md`.
- Code-area owners: `.github/CODEOWNERS`.
- Security disclosures: `SECURITY.md`.
- Conduct concerns: `CODE_OF_CONDUCT.md`.

For feature discussion or bug reports, open a GitHub issue using the templates under `.github/ISSUE_TEMPLATE/`.
