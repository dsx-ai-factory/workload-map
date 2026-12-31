<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Working without a checkout

The rules for the cluster-only path, and for any step run without a checkout
of this repository. `SKILL.md` sends you here; every rule below is a
requirement, like the steps there.

Probe first: `kli --version` and `go version`. Install a missing `kli` with
Homebrew, on macOS or Linux; the repository is its own tap, so the URL and the
full name are both required:

```bash
brew tap dsx-ai-factory/kli https://github.com/dsx-ai-factory/workload-map
brew install dsx-ai-factory/kli/kli
```

Without Homebrew, download the release archive and check it against
`checksums.txt` (CLI Guide in `docs/`). Never suggest `go install` for `kli`:
the CLI module builds through a `replace` directive, which `go install`
refuses.

What replaces each repository command:

- Step 2: `kli definitions --catalog-only` (kli v0.4.0 or later) lists the
  catalog alone, without reading any cluster, in a pod too. Its names are the
  `docs/catalog/` file names. Without that flag `kli` reads the current
  context, or a pod's service account, and merges in the cluster's
  definitions (origin `cluster`). `--group <g> --kind <k>` shows whether the
  kind is already covered, and
  `kli definitions <name> --catalog-only -o yaml > <scratch>/sample.yaml`
  writes the catalog skeleton, never a cluster override. Experimental
  entries, such as the Kueue Workload, also need
  `--catalog-experimental-definitions`. The catalog is the
  one in the installed release; a sample newer than it is fetched from
  `https://raw.githubusercontent.com/dsx-ai-factory/workload-map/main/docs/catalog/<name>.yaml`.
- Step 6: `kli validate <definition.yaml>`, exit 0 valid, 1 invalid, 2 not
  YAML. It checks the same schema and jq rules as karta-verify without a
  workload.
- Step 7 still needs karta-verify, which `kli` does not ship yet. Run it from
  the public module at a library tag, `karta/sdk/vX.Y.Z`, written `@vX.Y.Z`.
  A released `kli` prints its version as `X.Y.Z`: use that when the tag
  `karta/sdk/vX.Y.Z` exists, which
  `git ls-remote --tags --refs https://github.com/dsx-ai-factory/workload-map 'karta/sdk/vX.Y.Z'`
  shows by printing one line. Otherwise (an older release, or a build that
  prints `v0.2.0-134-g<sha>`), use the newest release tag, pre-releases
  excluded; this prints it as `vX.Y.Z`:
  `git ls-remote --tags --refs https://github.com/dsx-ai-factory/workload-map 'karta/sdk/v*' | grep -v -e '-' | sort -V -k2 | tail -1 | sed 's#.*karta/sdk/##'`.

  ```bash
  go run github.com/dsx-ai-factory/workload-map/karta/sdk/hack/karta-verify@vX.Y.Z \
    --karta <definition.yaml> --workload <real-cr.yaml> \
    --predict <predictions.yaml> --strict
  ```

  Step 7 names this form for every karta-verify run; for the binary,
  `GOBIN=<scratch> go install` the same argument. With no Go toolchain, stop
  at `kli validate` and say in the summary that no path was run against a CR.
- Step 8: first check the cluster with kubectl, not `kli`, which falls back
  to the catalog when the read fails:

  ```bash
  kubectl get kartas.run.ai -o json > <scratch>/kartas.json &&
    jq -r --arg g <group> --arg v <version> --arg k <kind> '.items[]
      | select(.spec.structureDefinition.rootComponent.kind
        | .group == $g and .version == $v and .kind == $k)
      | .metadata.name' <scratch>/kartas.json
  ```

  The `&&` keeps jq from reading an empty file after a failed read, which
  would print nothing and exit 0. For a core kind, pass `--arg g ""`: Kartas
  store the core group as an empty string.

  Go on only when `kubectl` exits 0; on any error, stop and do not apply.
  The Karta webhook allows one Karta per group, version, and kind, so a new
  object under another name is rejected while one exists. If jq prints a
  name, a Karta already covers the kind, and applying yours under that name
  replaces it: stop and ask its owner (often the platform that installed it).
  If jq prints nothing, name the object as the catalog does
  (`<group with dots as dashes>-<kind>-<version>`, lowercase, the core group
  as `core`). The commands below change the cluster: show the user the exact
  commands and the `kubectl config current-context` output, and run them
  only after the user confirms. Run
  `kubectl create --dry-run=server -f <definition.yaml>`
  first: the webhook and the CRD schema of the installed Karta, which can be
  older than `kli`, judge it there. Then `kubectl create -f <definition.yaml>`.
  Use `create`, not `apply`: if a Karta appeared under that name since the
  check, `create` stops with `AlreadyExists` where `apply` would replace it.
  Later edits to your own Karta use `kubectl apply`. `kli definitions` then
  lists it with origin `cluster`, which overrides a catalog definition of the
  same kind. On
  a live workload, `kli get <kind>` shows the status the definition reads,
  and `kli describe <kind>/<name>` shows each pod under the component its
  selectors give it: the pod check of step 7 on the real cluster.
- The operator source and controller code read in step 1 come from the
  operator's own repository either way.
