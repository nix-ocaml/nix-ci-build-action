import * as core from "@actions/core";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Config,
  builderCaches,
  nixSettings,
  normalize,
  parseSets,
  readJson,
  storePath,
  system,
  parseJson,
} from "./config.ts";
import { bounds, manifest, matrices, measure, verify } from "./plan.ts";
import {
  plan,
  tool,
  report,
  aggregate,
  root,
  outputs,
  run,
  nix,
  reads,
  write,
  url,
  text,
  withArtifact,
  withKey,
  signed,
  artifactCaches,
  artifactKey,
  resolveAllowed,
  closure,
} from "./nix.ts";

// The public workflow pin selects both this adapter and the exact builder.
const revision = "72b86f854414249a2c81bab50cadfc452fee305b";
const group = process.env.GROUP_ID;
const stamp = () => Date.now() / 1000;
const identity = () => ({
  groupId: group,
  runId: process.env.NIX_CI_BUILD_RUN_ID,
  attemptId: process.env.NIX_CI_BUILD_ATTEMPT_ID,
});
const configFile = join(plan, "workflow-config.json");
const getConfig = () => normalize(readJson(configFile));
const getManifest = () => manifest(readJson(join(plan, "execution-plan.json")));
const builder = () => join(text(join(tool, "path")), "bin", "nix-ci-build");
const reason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function invocation(
  dir: string,
  name: string,
  system: string,
  matrix: Record<string, unknown> = {},
) {
  const invocationId = randomUUID();
  const metadata = { invocationId, name, system, matrix };
  write(dir, "workflow-job.json", {
    ...identity(),
    ...metadata,
    checkRunId: process.env.NIX_CI_CHECK_RUN_ID,
    repositoryId: process.env.GITHUB_REPOSITORY_ID,
    job: process.env.GITHUB_JOB,
  });
  return metadata;
}

function configure() {
  const input = process.env.PACKAGE_SETS;
  let config: Config;
  if (input !== undefined) {
    config = parseSets(input, process.env.NIX_CI_CACHE);
    // Fork pull requests can read public caches but cannot publish to them.
    if (process.env.FORK_PULL_REQUEST === "true") delete config.cache.write;
    write(plan, "workflow-config.json", config);
    core.setOutput("prefix", "nix-ci-" + randomUUID());
    core.setOutput("timeout", config.timeoutMinutes);
    core.setOutput("artifacts", !config.cache.write);
    core.info(
      "Selected package sets: " + config.sets.map((s) => s.id).join(", "),
    );
  } else config = getConfig();
  const keys = artifactCaches().map(artifactKey);
  if (existsSync(join(tool, "public-key"))) keys.push(artifactKey(tool));
  const settings = nixSettings(config, keys);
  core.exportVariable("NIX_CONFIG", settings);
  core.setOutput("nix-config", settings);
}

async function bootstrap(mode: "import" | "export") {
  const start = stamp();
  const dir =
    mode === "export"
      ? process.env.BUILDER_SYSTEM
        ? tool
        : plan
      : group
        ? report
        : aggregate;
  const data: Record<string, unknown> = {
    ...identity(),
    startedAt: start,
    status: "failed",
    operation: mode,
    revision,
  };
  try {
    const host = system.parse(
      await nix(
        "eval",
        "--impure",
        "--raw",
        "--expr",
        "builtins.currentSystem",
      ),
    );
    data.system = host;
    if (mode === "export") {
      if (host !== (process.env.BUILDER_SYSTEM || "x86_64-linux"))
        throw new Error("Unexpected builder host " + host);
      mkdirSync(tool, { recursive: true });
      const ref =
        "github:nix-ocaml/nix-ci-build/" +
        revision +
        "#packages." +
        host +
        ".default^out";
      const path = await nix(
        "build",
        "--extra-substituters",
        builderCaches.join(" "),
        "--no-link",
        "--print-out-paths",
        ref,
      );
      if (!storePath.test(path))
        throw new Error("Expected a single builder path");
      data.toolPath = path;
      data.buildSeconds = stamp() - start;
      const exporting = stamp();
      writeFileSync(join(tool, "path"), path + "\n");
      writeFileSync(join(tool, "system"), host + "\n");
      await withArtifact(tool, async (dest) =>
        run("nix", ["copy", "--to", dest, path]),
      );
      data.exportSeconds = stamp() - exporting;
    } else {
      const path = text(join(tool, "path"));
      if (!storePath.test(path) || text(join(tool, "system")) !== host)
        throw new Error("Builder artifact does not match this host");
      data.toolPath = path;
      await run("nix", ["copy", "--from", url(join(tool, "store")), path]);
    }
    data.status = "success";
  } catch (e) {
    data.error = reason(e);
    throw e;
  } finally {
    write(dir, "bootstrap.json", {
      ...data,
      finishedAt: stamp(),
      durationSeconds: stamp() - start,
    });
  }
}

async function planSets(c: Config) {
  const start = stamp();
  const evidence: Record<string, unknown> = { status: "failed" };
  write(plan, "sets.json", { sets: c.sets, runners: c.runners });
  try {
    await run(
      builder(),
      [
        "--plan-sets",
        join(plan, "sets.json"),
        "--report-dir",
        plan,
        ...reads(c.cache.read),
      ],
      undefined,
      invocation(plan, "Plan package sets", "x86_64-linux"),
    );
    const m = getManifest();
    const checked = bounds(m, c, await resolveAllowed(c));
    Object.assign(evidence, checked);
    if (c.limits.maxBoundaryNarBytes !== undefined) {
      const entries = await closure(checked.cachedBoundaryPaths, c.cache.read);
      write(plan, "boundary-closure.json", entries);
      const stats = measure(entries, checked.cachedBoundaryPaths);
      Object.assign(evidence, stats);
      if (stats.boundaryNarBytes > c.limits.maxBoundaryNarBytes)
        throw new Error("Cached boundary exceeds limits.maxBoundaryNarBytes");
    }
    const jobs = matrices(m, c, "x86_64-linux");
    write(plan, "workflow-matrices.json", jobs);
    for (const [key, value] of Object.entries(jobs)) core.setOutput(key, value);
    evidence.status = "success";
  } catch (e) {
    evidence.error = reason(e);
    throw e;
  } finally {
    write(plan, "workflow-bounds.json", evidence);
    write(plan, "planning.json", {
      startedAt: start,
      finishedAt: stamp(),
      durationSeconds: stamp() - start,
      status: evidence.status,
      error: evidence.error,
    });
  }
}

function reviewed(c: Config) {
  const m = getManifest();
  const recorded = readJson(join(plan, "workflow-bounds.json"));
  verify(
    m,
    c,
    recorded,
    c.limits.maxBoundaryNarBytes === undefined
      ? undefined
      : readJson(join(plan, "boundary-closure.json")),
  );
  return m;
}

async function execute(c: Config) {
  const entry = reviewed(c).plan.groups.find((g) => g.id === group);
  if (!entry) throw new Error("Worker group is absent from the plan");
  if (entry.system !== text(join(tool, "system")))
    throw new Error("Group assigned to wrong host");
  const imports = artifactCaches().map((dir) => url(join(dir, "store")));
  const work = async (
    dest: string,
    local?: string,
    verificationKey?: string,
  ) => {
    const sources = [...imports, ...(local ? [local] : []), ...c.cache.read];
    await run(
      builder(),
      [
        "--execute-plan",
        plan,
        "--group",
        entry.id,
        "--copy-to",
        dest,
        "--report-dir",
        report,
        ...reads(sources),
      ],
      verificationKey,
      invocation(
        report,
        (entry.kind === "shared" ? "Prerequisites" : "Packages") +
          " / " +
          entry.consumers.join(", "),
        entry.system,
        {
          group: entry.id,
          system: entry.system,
          runner: c.runners[entry.system],
        },
      ),
    );
  };
  if (c.cache.write) await publish(c, work);
  else await withArtifact(outputs, work);
}

async function publish(
  c: Config,
  work: (destination: string) => Promise<void>,
) {
  const destination = c.cache.write;
  if (!destination) throw new Error("Missing persistent cache destination");
  await withKey(process.env.NIX_CACHE_SIGNING_KEY, c.cache.publicKeys, (key) =>
    work(signed(destination, key)),
  );
}

async function finishUploads() {
  // A cancelled worker may not have started its build yet.
  if (!existsSync(join(report, "events.jsonl"))) return;
  await publish(getConfig(), (dest) =>
    run(builder(), [
      "finish-uploads",
      "--report-dir",
      report,
      "--copy-to",
      dest,
    ]),
  );
}

async function combine(c: Config) {
  const stages = parseJson(
    process.env.STAGE_RESULTS || "{}",
    "workflow stages",
  );
  const failed = Object.entries(stages)
    .filter(([, s]) => s !== "success" && s !== "skipped")
    .map(([name, status]) => name + " (" + status + ")");
  const save = (status: string, observedReportStatus?: string) =>
    write(aggregate, "workflow-status.json", {
      status,
      stages,
      observedReportStatus,
    });
  save("failed");
  reviewed(c);
  const reports = join(root, "reports");
  mkdirSync(reports, { recursive: true });
  await run(builder(), [
    "--aggregate-plan",
    plan,
    "--reports",
    reports,
    "--report-dir",
    aggregate,
  ]);
  const observed = readJson(join(aggregate, "aggregate.json")).status;
  const success = !failed.length && observed === "success";
  save(success ? "success" : "failed", observed);
  const summary = join(aggregate, "summary.md");
  if (failed.length) {
    if (existsSync(summary))
      renameSync(summary, join(aggregate, "observed-summary.md"));
    writeFileSync(summary, "## Workflow failed\n\n" + failed.join(", ") + "\n");
  }
  if (existsSync(summary))
    await core.summary.addRaw(readFileSync(summary, "utf8")).write();
  if (!success)
    throw new Error(
      failed.length
        ? "Workflow stages failed or were cancelled"
        : "Incomplete or failed worker reports",
    );
}

async function main() {
  switch (core.getInput("phase", { required: true })) {
    case "configure":
      return configure();
    case "export":
      return bootstrap("export");
    case "import":
      return bootstrap("import");
    case "plan":
      return planSets(getConfig());
    case "execute":
      return execute(getConfig());
    case "finish-uploads":
      return finishUploads();
    case "report":
      return combine(getConfig());
    default:
      throw new Error("Unknown internal workflow phase");
  }
}
main().catch((e) => core.setFailed(reason(e)));
