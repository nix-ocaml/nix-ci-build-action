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
    uses: nix-ocaml/nix-ci-build-action/.github/workflows/build.yml@main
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
