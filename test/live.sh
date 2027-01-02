#!/usr/bin/env bash
set -euo pipefail

# Drive the actual planner action using the same transport fixture as the
# collector. The full Nix build has separate smoke coverage.
root="$RUNNER_TEMP/nix-ci"
mkdir -p "$root/tool" "$root/fixture/bin"
printf '%s\n' "$root/fixture" > "$root/tool/path"
cat > "$root/fixture/bin/nix-ci-build" <<'BUILDER'
#!/usr/bin/env bash
set -eu
test -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN-}${ACTIONS_ID_TOKEN_REQUEST_URL-}${NIX_CACHE_SIGNING_KEY-}${NIX_CI_LIVE_ENDPOINT-}"
node node_modules/@nix-ocaml/nix-ci-reporter/live/gha-smoke.mjs build "$@"
cat > "$RUNNER_TEMP/nix-ci/plan/execution-plan.json" <<'PLAN'
{"version":1,"cachedPaths":[],"graph":{},"plan":{"requests":[{"id":"fixture","roots":[]}],"groups":[]}}
PLAN
BUILDER
chmod +x "$root/fixture/bin/nix-ci-build"
PACKAGE_SETS='.#fixture' INPUT_PHASE=configure node internal/dist/index.cjs
INPUT_PHASE=plan node internal/dist/index.cjs
test -s "$root/plan/workflow-job.json"
test -s "$root/plan/workflow-matrices.json"
# The collector supplies the browser link at registration.
[[ "$(<"$GITHUB_STEP_SUMMARY")" == *"/${GITHUB_REPOSITORY,,}/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT)"* ]]
