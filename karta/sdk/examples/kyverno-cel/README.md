<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Check PyTorchJob worker images with Kyverno

The [policy](policy.yaml) checks the [incoming PyTorchJob](testdata/job.json)
on create and update. Kyverno passes the whole job as `object`.
`karta.podTemplate(object, 'worker', '')` returns the single worker Pod
template. Its image is `ghcr.io/example/worker:v1`, so the check passes.
The master can use `other.example/master:v1`. A missing worker template
causes a CEL error and the policy denies the request.

![The Karta image supplies a library at startup. Kyverno checks the worker template and denies an image from a different registry.](../../../../docs/assets/kyverno-cel.png)

## Build the provider image

Use Docker Buildx and a Kyverno checkout with the experimental CEL loader
and `examples/cel-plugins/build/build.sh`. Run from the Workload Map root.

```sh
make kyverno-cel-image
```

The target builds [the provider](main.go) with Kyverno's Go toolchain,
flags and shared module versions. It loads `cel-karta:local` into Docker
without pushing it. The defaults are `KYVERNO_DIR=../kyverno`,
`KYVERNO_CEL_PLATFORM=linux/$(go env GOARCH)` and
`KYVERNO_CEL_IMAGE=cel-karta:local`. Rebuild the provider when the host
build changes.

## Check the image locally

Build Kyverno's small CEL test host from the same checkout.

```sh
../kyverno/examples/cel-plugins/build/build.sh \
  --platform "linux/$(go env GOARCH)" --load smoke cel-smoke:local
```

With both images local, run as a non-root user. The provider copies its
library to a temporary directory. The host mounts it read-only, verifies
the checksum and evaluates the expression offline.

```sh
(
  set -eu
  out=$(mktemp -d)
  trap 'rm -f "$out/library.so" "$out/job.json" && rmdir "$out"' EXIT
  chmod 755 "$out"
  docker run --rm --network none --read-only --user "$(id -u):$(id -g)" \
    -v "$out:/out" cel-karta:local
  sha=$(docker run --rm --network none --entrypoint cat cel-karta:local /plugin/library.sha256 | cut -d' ' -f1)
  cp karta/sdk/examples/kyverno-cel/testdata/job.json "$out/job.json"
  docker run --rm --network none --read-only -v "$out:/kyverno-libs/karta:ro" \
    -e KYVERNO_CEL_LIBRARIES="[{\"name\":\"karta\",\"path\":\"/kyverno-libs/karta/library.so\",\"sha256\":\"$sha\"}]" \
    cel-smoke:local /kyverno-libs/karta/job.json \
    "karta.podTemplate(object, 'worker', '').spec.containers.all(c, c.image.startsWith('ghcr.io/example/'))"
)
```

Expect `true`. Change `'worker'` to `'master'` to get `false`.
This checks the loader and CEL expression. It does not run admission.

## Configure Kyverno

[values.yaml](values.yaml) uses placeholder images and digests. Preview
the chart before installing anything.

```sh
example=karta/sdk/examples/kyverno-cel
helm dependency build ../kyverno/charts/kyverno
helm template kyverno ../kyverno/charts/kyverno -n kyverno -f "$example/values.yaml"
```

In both the admission and reports Deployments, the `cel-lib-karta` init
container copies `/plugin/library.so` to `/out/library.so` in an `emptyDir`.
The controller reads `KYVERNO_CEL_LIBRARIES` at startup and checks the
architecture's digest before loading `/kyverno-libs/karta/library.so`.
A failed copy or incompatible library blocks startup.

Only install trusted code. The library runs with the controller's privileges.
Prepare a copy of the values as `karta-values.yaml` for a test cluster.

1. Pin the admission and reports images built with `CGO_ENABLED=1` and
   `-tags celplugins` from the same Kyverno revision. The default build
   rejects native libraries.
2. Set `celLibraries[0].image` to the published provider's registry
   reference pinned by its OCI index digest. Read the top-level `Digest`
   with `docker buildx imagetools inspect REGISTRY/cel-karta:TAG`.
3. For each controller architecture, read the library checksum from the
   pinned image. For example, run `docker run --rm --platform linux/amd64 --entrypoint cat "$image" /plugin/library.sha256`
   with `image` set to that reference. Put the first field in
   `sha256ByArch.amd64`. Verify the file and test each build with its host.

Use a test cluster with the `kubeflow.org/v1` PyTorchJob CRD. The example
policy applies cluster-wide. After both rollouts, check that the admission
webhook accepts the policy. If the service still refuses connections,
wait for the webhook endpoint and repeat the dry run before proceeding.

```sh
helm upgrade --install kyverno ../kyverno/charts/kyverno -n kyverno \
  --create-namespace -f karta-values.yaml --wait
kubectl -n kyverno rollout status deployment/kyverno-admission-controller
kubectl -n kyverno rollout status deployment/kyverno-reports-controller
kubectl apply --dry-run=server -f "$example/policy.yaml"
```

Once the dry run succeeds, install the policy and test both job images.

```sh
kubectl apply -f "$example/policy.yaml"
kubectl wait --for=jsonpath='{.status.conditionStatus.ready}'=true --timeout=90s \
  validatingpolicies.policies.kyverno.io/karta-pytorch-worker-images
kubectl create --dry-run=server -f "$example/testdata/job.json"
sed 's|ghcr.io/example/worker|other.example/worker|' "$example/testdata/job.json" |
  kubectl create --dry-run=server -f -
```

The first dry run should pass. The second should fail with
`Worker images must come from ghcr.io/example/.` Neither creates a job.
Delete the policy with `kubectl delete -f "$example/policy.yaml"` before
removing the library and rolling out the controllers again.

## Check existing jobs

The sample policy checks admission only. For a background audit, the
reports controller also needs permission to read the workload type.
If it lacks that access, add the following to your Kyverno values.

```yaml
reportsController:
  rbac:
    clusterRole:
      extraResources:
        - apiGroups: [kubeflow.org]
          resources: [pytorchjobs]
```

After the rollout, use a separate copy of the policy with a different
name. Set `spec.evaluation.admission.enabled` to `false`,
`spec.evaluation.background.enabled` to `true` and
`spec.validationActions` to `[Audit]`. The reports controller evaluates
existing jobs. Inspect `kubectl get policyreports.wgpolicyk8s.io -n NAMESPACE`
for the results.
