import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { normalize, nixSettings, parseSets } from "../src/config.ts";
import { bounds, manifest, matrices, measure, verify } from "../src/plan.ts";
import {
  artifactKey,
  artifactCaches,
  signed,
  withKey,
  withArtifact,
  text,
} from "../src/nix.ts";

const host = "x86_64-linux";
const config = parseSets(".#native\n.#cross\n.#extra");
const path = (id: string) => "/nix/store/" + id.repeat(32) + "-fixture";
const drv = (id: string) => path(id) + ".drv";
const ids = ["native", "cross", "extra"];
function graph() {
  const group = (
    id: string,
    member: string,
    needs: string[] = [],
    requiredPaths: string[] = [],
  ) => ({
    id,
    system: host,
    kind: id === "shared" ? "shared" : "package",
    members: [drv(member)],
    consumers: id === "shared" ? ids.slice(0, 2) : [id],
    needs,
    requiredPaths,
  });
  return manifest({
    version: 1,
    cachedPaths: [],
    graph: Object.fromEntries(
      ["a", "b", "c", "d"].map((id) => [
        drv(id),
        { outputs: { out: path(id), dev: path(id) + "-dev" } },
      ]),
    ),
    plan: {
      requests: ids.map((id) => ({ id })),
      groups: [
        group("shared", "a"),
        group("native", "b", ["shared"], [path("a")]),
        group("cross", "c", ["shared"], [path("a") + "-dev"]),
        group("extra", "d"),
      ],
    },
  });
}

test("multiline selections have readable IDs and need no credentials", () => {
  const got = parseSets(
    "  .#packages.x86_64-linux\r\n\n.#checks.aarch64-linux\n",
  );
  assert.deepEqual(
    got.sets.map((s) => s.id),
    ["packages.x86_64-linux", "checks.aarch64-linux"],
  );
  assert.deepEqual(got.cache.read, ["https://cache.nixos.org"]);
  assert.equal(got.cache.write, undefined);
  assert.deepEqual(normalize(JSON.parse(JSON.stringify(got))), got);
  assert.throws(() => parseSets(" \n"));
  assert.throws(() => parseSets(".#same\n.#same"));
  assert.throws(() => parseSets("--impure"));
});

test("identical attribute names in different flakes have order-independent IDs", () => {
  const first = parseSets("./a#pkg\n./b#pkg").sets;
  assert.notEqual(first[0].id, first[1].id);
  assert.deepEqual(first, parseSets("./b#pkg\n./a#pkg").sets.reverse());
});

test("repository cache defaults and advanced caller configuration", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "action-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cache = {
    read: ["https://read.example"],
    write: "s3://write?region=auto",
    publicKeys: ["demo:" + Buffer.alloc(32).toString("base64")],
  };
  assert.deepEqual(parseSets(".#a", JSON.stringify(cache)).cache, cache);
  const json = {
    sets: config.sets,
    cache,
    timeoutMinutes: 20,
    runners: { "aarch64-linux": ["self-hosted", "ARM64"] },
    limits: { maxBuilds: 6 },
  };
  writeFileSync(join(dir, "pilot.json"), JSON.stringify(json));
  const advanced = parseSets("pilot.json", "{}", dir);
  assert.deepEqual(advanced.cache, cache);
  assert.equal(advanced.limits.maxBuilds, 6);
  assert.deepEqual(advanced.runners["aarch64-linux"], ["self-hosted", "ARM64"]);
  symlinkSync(join(process.cwd(), "package.json"), join(dir, "escape.json"));
  assert.throws(
    () => parseSets("escape.json", undefined, dir),
    /inside the caller/,
  );
});

test("reject private cache URIs and unsafe settings before saving the plan", () => {
  for (const value of [
    "https://user:private@cache.example",
    "s3://dest?secret-key=private",
    "https://cache.example?token=private",
    "https://cache.example\nx=y",
  ]) {
    assert.throws(
      () => normalize({ ...config, cache: { read: [value] } }),
      (e) => !String(e).includes("private"),
    );
  }
  for (const value of [
    "require-sigs = false",
    "include /path",
    "access-tokens = github.com=private",
    "extra-secret-key-files = /path",
    "extra-substituters = https://private@cache.example",
  ]) {
    assert.throws(() => normalize({ ...config, nixConfig: value }));
  }
  for (const override of [
    { timeoutMinutes: 0 },
    { timeoutMinutes: 361 },
    { timeoutMinutes: true },
    { limits: { maxBuilds: true } },
    { limits: { maxBoundaryNarBytes: -1 } },
    { unknown: 1 },
    { runners: { [host]: [] } },
  ]) {
    assert.throws(() => normalize({ ...config, ...override }));
  }
  const settings = nixSettings(config, []);
  assert.match(settings, /always-allow-substitutes = false/);
  assert.match(settings, /require-sigs = true/);
  assert.throws(() => nixSettings(config, ["public\nrequire-sigs = false"]));
});

test("matrix follows actual systems and only consumers wait on prerequisites", () => {
  const m = graph();
  m.plan.groups[3].system = "aarch64-linux";
  const result = matrices(m, config, host);
  const arm = result.systems.include.find((s) => s.system === "aarch64-linux")!;
  const native = result.systems.include.find((s) => s.system === host)!;
  assert.equal(arm.runner, "ubuntu-24.04-arm");
  assert.equal(arm.bootstrap, true);
  assert.deepEqual(
    arm.independent.include.map((r) => r.group),
    ["extra"],
  );
  assert.equal(native.bootstrap, false);
  assert.deepEqual(
    native.shared.include.map((r) => r.group),
    ["shared"],
  );
  assert.deepEqual(
    native.packages.include.map((r) => [r.group, r.cache]),
    [
      ["native", "shared"],
      ["cross", "shared"],
    ],
  );
  assert.equal(result["has-dependent"], false);
  m.plan.groups[0].system = "unknown-linux";
  assert.throws(() => bounds(m, config, null), /runner/);
  m.plan.groups = [];
  assert.equal(bounds(m, config, null).warm, true);
  assert.equal(
    Object.values(matrices(m, config, host)).filter((x) => x === true).length,
    0,
  );
});

test("a third system can build independently while a cross-system consumer waits for its inputs", () => {
  const m = graph();
  m.plan.groups[2].system = "aarch64-linux";
  m.plan.groups[3].system = "aarch64-darwin";
  const result = matrices(m, config, host);
  assert.equal(result.systems.include.filter((s) => s.bootstrap).length, 2);
  const groups = (system: (typeof result.systems.include)[number]) =>
    [system.shared, system.independent, system.packages].flatMap((stage) =>
      stage.include.map((r) => r.group),
    );
  assert.deepEqual(result.systems.include.flatMap(groups).sort(), [
    "extra",
    "native",
    "shared",
  ]);
  assert.equal(result["has-dependent"], true);
  assert.equal(result.dependent.include.length, 1);
  const [after] = result.dependent.include;
  assert.equal(after.system, "aarch64-linux");
  assert.equal(after.bootstrap, false);
  assert.deepEqual(groups(after), ["cross"]);
  assert.equal(after.packages.include[0].cache, "shared");
  m.plan.groups[1].needs.push("unknown");
  assert.throws(() => matrices(m, config, host), /Invalid prerequisite/);
});

test("a system builds its tool once and downloads only the named caches", () => {
  const m = graph();
  for (const g of m.plan.groups) g.system = "aarch64-linux";
  m.plan.groups[3].kind = "shared";
  m.plan.groups[1].needs.push("extra");
  const result = matrices(m, config, host);
  assert.equal(result.systems.include.length, 1);
  const [s] = result.systems.include;
  assert.ok(s.bootstrap);
  assert.deepEqual(
    s.packages.include.map((g) => g.cache),
    ["{shared,extra}", "shared"],
  );
  assert.equal(s.shared.include.length, 2);
  assert.equal(result.dependent.include.length, 0);
});

test("ownership, cached sibling outputs and limits are checked before dispatch", () => {
  const m = graph();
  const check = bounds(m, config, null);
  assert.deepEqual(check.ownedDerivations, ["a", "b", "c", "d"].map(drv));
  assert.throws(
    () => bounds(m, { ...config, limits: { maxBuilds: 3 } }, null),
    /maxBuilds/,
  );
  assert.throws(
    () =>
      bounds(m, { ...config, limits: { allowedDerivations: [drv("a")] } }, [
        drv("a"),
      ]),
    /allowedDerivations/,
  );
  m.plan.groups[2].members.push(drv("a"));
  assert.throws(() => bounds(m, config, null), /Multiple owners/);
  m.plan.groups.shift();
  m.plan.groups[0].needs = [];
  m.plan.groups[1].needs = [];
  m.plan.groups[1].requiredPaths = [];
  assert.throws(() => bounds(m, config, null), /Missing prerequisite/);
  m.cachedPaths.push(path("a"));
  assert.deepEqual(bounds(m, config, null).cachedBoundaryPaths, [path("a")]);
});

test("workers revalidate saved ownership and the measured boundary budget", () => {
  const m = graph();
  const c = { ...config, limits: { maxBoundaryNarBytes: 100 } };
  m.cachedPaths = [path("a")];
  const checked = bounds(m, c, null);
  const closure = {
    [path("a")]: { narSize: 30 },
    [path("z")]: { narSize: 70 },
  };
  const saved = {
    ...checked,
    ...measure(closure, checked.cachedBoundaryPaths),
    status: "success",
  };
  verify(m, c, saved, closure);
  assert.throws(() => verify(m, c, { ...saved, status: "failed" }, closure));
  assert.throws(() =>
    verify(m, c, { ...saved, ownedDerivations: [] }, closure),
  );
  assert.throws(() => verify(m, c, saved, {}), /incomplete/);
  assert.throws(
    () => verify(m, c, saved, { [path("a")]: { narSize: 101 } }),
    /maxBoundaryNarBytes/,
  );
  assert.throws(
    () => verify(m, c, saved, { [path("a")]: { narSize: -1 } }),
    /Invalid/,
  );
});

test("real Nix keys stay outside artifacts and are removed on failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "signed-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let keyPath = "";
  await assert.rejects(
    withArtifact(dir, async (dest, read) => {
      assert.ok(dest.startsWith(read + "?compression=zstd&secret-key="));
      keyPath = new URL(dest).searchParams.get("secret-key")!;
      assert.equal(statSync(keyPath).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(keyPath)).mode & 0o777, 0o700);
      assert.equal(keyPath.startsWith(dir), false);
      const key = text(keyPath);
      const pub = artifactKey(dir);
      assert.ok(!dest.includes(key));
      await withKey(key, [pub], async (p) =>
        assert.ok(signed("s3://cache?region=auto", p).includes("&secret-key=")),
      );
      await assert.rejects(
        withKey(key, ["other-" + pub], async () => {}),
        /does not match/,
      );
      throw new Error("copy failed");
    }),
    /copy failed/,
  );
  assert.ok(keyPath);
  assert.equal(existsSync(dirname(keyPath)), false);
  await assert.rejects(
    withKey(undefined, [], async () => {}),
    /NIX_CACHE_SIGNING_KEY/,
  );
});

test("bundled action emits configuration with no signing key in the evidence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, "env"),
    outputs = join(dir, "outputs");
  writeFileSync(envFile, "");
  writeFileSync(outputs, "");
  const run = spawnSync(process.execPath, ["internal/dist/index.cjs"], {
    env: {
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: outputs,
      GITHUB_ENV: envFile,
      INPUT_PHASE: "configure",
      PACKAGE_SETS: ".#one\n.#two",
      NIX_CACHE_SIGNING_KEY: "never-print-this",
    },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(text(outputs), /artifacts<</);
  const saved = text(join(dir, "nix-ci/plan/workflow-config.json"));
  for (const data of [saved, text(envFile), text(outputs), run.stdout])
    assert.ok(!data.includes("never-print-this"));
  assert.deepEqual(
    JSON.parse(saved).sets.map((s: { id: string }) => s.id),
    ["one", "two"],
  );
});

test("artifact downloads handle zero, one and several shared producers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prerequisites-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(artifactCaches(dir), []);
  const key = "demo:" + Buffer.alloc(32).toString("base64");
  for (const name of ["first", "second"]) {
    const cache = join(dir, name);
    mkdirSync(join(cache, "store"), { recursive: true });
    writeFileSync(join(cache, "public-key"), key);
    assert.deepEqual(artifactCaches(cache), [cache]);
    assert.equal(artifactKey(artifactCaches(cache)[0]), key);
  }
  assert.deepEqual(artifactCaches(dir).sort(), [
    join(dir, "first"),
    join(dir, "second"),
  ]);
});
