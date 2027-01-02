# Distributed Nix builds on GitHub Actions

Give [nix-ci-build](https://github.com/nix-ocaml/nix-ci-build) the package sets
you want to build. The planner evaluates them together, assigns each missing
derivation to one runner, and publishes the shared prerequisites. Independent
packages can start while those prerequisites build.

```yaml
name: Packages
on: [push, pull_request]
permissions:
  contents: read

jobs:
  packages:
    uses: nix-ocaml/nix-ci-build-action/.github/workflows/build.yml@v1
    with:
      sets: |
        .#packages.x86_64-linux
        .#checks.x86_64-linux
```

Call the workflow once at job level. The only input is `sets`. Use one flake
reference per line, relative to your repository. Each can select a package
set or an individual derivation. GitHub provides the runners. You can pin the
workflow to a commit for reproducible builds.

By default the workflow reads cache.nixos.org and transfers signed file
caches through artifacts in the workflow run. No credentials are required.
The final job links a combined HTML report and exposes `report-url`.

## What runs

The [workflow](.github/workflows/build.yml) bootstraps the pinned OCaml
builder on x86_64 Linux. The planner saves the derivation graph once. It
emits matrices for the additional build systems, shared dependencies,
independent packages and packages that consume shared outputs. Runners
import their builder and the saved plan from the same run.

Runner selection follows the machine that builds a derivation. A cross
compiler targeting ARM can still run on x86_64 Linux. Defaults are
`ubuntu-latest` for x86_64 Linux, `ubuntu-24.04-arm` for aarch64 Linux and
`macos-latest` for aarch64 Darwin. A warm plan skips all worker jobs.

Each build system runs its own builder and worker matrices. The planner's
system already has its builder, so its shared and independent jobs can
start while other systems prepare theirs. Packages with local dependencies
wait for their system's prerequisites. Only packages that need outputs from
another system wait for the first round of system workflows to finish.
Consumers download the signed caches of their own producers.
If a prerequisite fails, unrelated work can still finish. The report job
combines every available worker attempt. A failed stage or missing worker
evidence fails the run, even when the HTML renders successfully.

Download the report artifact and open `aggregate/index.html`. It contains
worker timings, cache activity and logs. Use
`${{ needs.packages.outputs.report-url }}` to link the report from a later
job. Artifacts are retained for 14 days, subject to repository policy.

## Connected dashboard

The [dashboard](https://github.com/nix-ocaml/nix-ci-build/blob/master/docs/live-reporting.md)
can follow GitHub jobs and import the combined report through a connected
GitHub App. This needs no change to the calling workflow.

For live package progress, set the repository variable `NIX_CI_LIVE_ENDPOINT`
to your trusted collector's HTTPS gRPC origin. The collector returns the
browser link. Give the calling job the following permissions.

```yaml
    permissions:
      contents: read
      id-token: write
```

The planner and workers inherit the caller's permissions. GitHub OIDC
authenticates each invocation. The action streams structured data, keeps
unacknowledged events in the job's artifact and preserves the builder's
exit status if the collector is down. Without the endpoint or token
permission, runs use artifacts only. Use `contents: read` for those jobs.

**Live reporting includes unredacted derivation logs.** On pushes, scheduled
runs, manual runs and same-repository pull requests, the reporter streams
the original build output to compatible collectors. Anyone with dashboard
access to the repository can read and download it. Keep secrets out of build
output. Fork pull requests skip live reporting.

The connected GitHub App publishes a package impact check automatically on
eligible pull requests when its installation has Checks read and write access.

## Cache choices

The default is useful for trying the workflow or running PRs without
secrets. Builder and output artifacts are Nix file caches. Each producer
generates a temporary signing key, verifies its published paths and bundles
the public key with the cache. Consumers trust these keys for the current
job. These artifacts can be large and have the same trust boundary as the
workflow run. The output caches are scoped to a run. A persistent cache
allows subsequent runs to skip published work.

To reuse your own cache, set a repository variable named `NIX_CI_CACHE` to a
JSON object. The read URLs and public keys are public configuration. Include
every package cache you want the planner to consult.

```json
{
  "read": ["https://cache.example.org", "https://cache.nixos.org"],
  "publicKeys": ["cache.example.org-1:REPLACE_WITH_BASE64_PUBLIC_KEY"],
  "write": "s3://example-cache?region=us-east-1&compression=zstd"
}
```

Omit `write` to use your caches as read sources while exchanging new outputs
through artifacts. With `write`, the workflow publishes signed outputs to
that destination and verifies them through the read URLs. The hostname
doesn't have to match, but the same paths must be visible. The builder
itself is transferred through artifacts in either mode. Its pinned build
also uses the signed OCaml and upstream nix-eval-jobs caches.

If a worker is cancelled, it has up to three minutes to retry queued
uploads to the persistent cache. Recovery is best effort and leaves the
job cancelled. Fork pull requests keep the read caches and use signed
artifacts for their outputs. They skip live streaming.

For publishing, add this secret mapping to the calling job alongside
`uses` and `with`. Only give credentials to trusted runs. The private
signing key must match one of the public keys in the configuration.

```yaml
    secrets:
      NIX_CACHE_SIGNING_KEY: ${{ secrets.NIX_CACHE_SIGNING_KEY }}
      AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
      AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
```

Use the names of your own secrets on the right. AWS credentials and
`AWS_SESSION_TOKEN` are optional. Keep tokens and private keys out of
the checked-in configuration, cache URLs and repository variables.

## Advanced configuration

For explicit IDs, runner labels or build limits, give `sets` the path to a
JSON file in the caller checkout. The file's `cache` object takes precedence
over the repository variable.

```yaml
    with:
      sets: ci/build.json
```

```json
{
  "sets": [
    { "id": "native", "flake": ".#hydraJobs.x86_64-linux.build_5_6" },
    { "id": "cross", "flake": ".#hydraJobs.x86_64-linux.arm64_5_6" }
  ],
  "runners": { "x86_64-linux": "ubuntu-latest" },
  "timeoutMinutes": 120,
  "limits": { "maxBuilds": 500 }
}
```

All fields except `sets` are optional. The default worker timeout is
360 minutes. `nixConfig` accepts public Nix settings such as `system-features`.
The adapter keeps signature verification enabled. The planner can enforce
a maximum number of distinct missing derivations (`maxBuilds`), an exact
derivation allowlist (`allowedDerivations`) and a cap on the uncompressed
size of the union of cached prerequisite closures (`maxBoundaryNarBytes`).
It resolves flake references in the allowlist during planning. Workers
check the saved bounds before starting their assigned work.

## Development

```sh
nix develop
npm ci --ignore-scripts
npm run check
npm run build
npm test
```

The TypeScript [adapter](src/main.ts) uses GitHub's Actions Toolkit.
Commit the generated bundle in `internal/dist` with source changes.
GitHub resolves `$/internal` at the reusable workflow's own revision.
The only public entry point is the distributed workflow on GitHub.com.

The [smoke test](.github/workflows/smoke.yml) uses the real builder and
checks that two consumers import distinct outputs from one shared producer.
Run it manually to move the independent job to ARM64 Linux.
