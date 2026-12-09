<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Operator update automation

`renovate-operators config` builds Renovate's configuration from the
[operator checkers](../operator-updates/README.md). CI validates it before
minting the GitHub App token. `renovate-operators run` opens or updates a
draft PR through Renovate and records the selected workloads in kind.

See [Dependency Updates](../../docs/Dependency%20Updates.md#operator-updates-and-recordings)
for repository setup, the recording and publication steps, and how to add an operator.

## Build and test

Run from the repository root using the Go version in this module's `go.mod`:

```sh
make build-renovate-operators
./bin/renovate-operators matrix --operator all
make test-renovate-operators
make check-renovate-operators
```

The module uses only the Go standard library. The offline tests need Git and Bash.
The root `make check` includes this module's formatting, vet, lint, module checks and tests.
