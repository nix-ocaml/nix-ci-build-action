import * as core from "@actions/core";
import { exec, getExecOutput } from "@actions/exec";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  readdirSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { type Config, publicKey, parseJson, storePath } from "./config.ts";
import { type Closure, measure } from "./plan.ts";

export const root = join(process.env.RUNNER_TEMP || tmpdir(), "nix-ci");
export const plan = join(root, "plan"),
  tool = join(root, "tool"),
  report = join(root, "report"),
  aggregate = join(root, "aggregate"),
  outputs = join(root, "outputs");
export const url = (dir: string) => pathToFileURL(dir).href;
export const reads = (sources: string[]) =>
  sources.flatMap((s) => ["--copy-from", s]);
export const text = (path: string) => readFileSync(path, "utf8").trim();

export function write(dir: string, name: string, value: unknown) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n");
}

// A child may emit a matrix before the workflow has validated its bounds.
// Only this action can send job outputs. Keep the signing key out of env.
function childEnv() {
  const env = { ...process.env };
  for (const key of [
    "GITHUB_OUTPUT",
    "GITHUB_ENV",
    "GITHUB_PATH",
    "NIX_CACHE_SIGNING_KEY",
    "INPUT_SETS",
    "NIX_CI_CACHE",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "NIX_CI_LIVE_ENDPOINT",
    "NIX_CI_LIVE_URL",
    "NIX_CI_LIVE_LOGS",
  ])
    delete env[key];
  return env as Record<string, string>;
}
export async function run(
  command: string,
  args: string[],
  verificationKey?: string,
  live?: {
    name: string;
    system: string;
    matrix: Record<string, unknown>;
    invocationId: string;
  },
) {
  const env = childEnv();
  // The producer verifies its own file cache before publishing it. Its
  // public key was generated after the runner installed Nix.
  if (verificationKey)
    env.NIX_CONFIG =
      (env.NIX_CONFIG ?? "") +
      "\nextra-trusted-public-keys = " +
      publicKey.parse(verificationKey) +
      "\n";
  if (
    live &&
    process.env.NIX_CI_LIVE_ENDPOINT &&
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  ) {
    const { runWrapped } = await import("@nix-ocaml/nix-ci-reporter");
    const result = await runWrapped({
      ...live,
      command,
      args,
      commandEnv: env,
      finalFlushMs: 20_000,
      endpoint: process.env.NIX_CI_LIVE_ENDPOINT,
      reportUrl: process.env.NIX_CI_LIVE_URL,
      warning: core.warning,
    });
    if (result.exitCode)
      throw new Error("nix-ci-build exited with " + result.exitCode);
    return;
  }
  if (live && process.env.NIX_CI_LIVE_ENDPOINT)
    core.warning(
      "Live reporting needs id-token: write. Continuing with artifacts.",
    );
  await exec(command, args, {
    env,
    silent: true,
    listeners: {
      stdout: (b) => process.stdout.write(b),
      stderr: (b) => process.stderr.write(b),
    },
  });
}

async function capture(args: string[], input?: Buffer, optional = false) {
  const result = await getExecOutput("nix", args, {
    silent: true,
    env: childEnv(),
    input,
    ignoreReturnCode: true,
    listeners:
      args[0] === "build"
        ? { stderr: (b) => process.stderr.write(b) }
        : undefined,
  });
  if (result.exitCode && !optional)
    throw new Error(
      "nix " + args[0] + " failed: " + result.stderr.slice(-2000),
    );
  return result.exitCode ? "" : result.stdout.trim();
}
export async function nix(...args: string[]) {
  return capture(args);
}

export function artifactCaches(dir = join(root, "prerequisites")) {
  if (!existsSync(dir)) return [];
  // download-artifact extracts a single match directly into the target.
  // Multiple matches each have an artifact-named subdirectory.
  if (existsSync(join(dir, "public-key"))) return [dir];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(dir, d.name));
}
export function artifactKey(dir: string) {
  return publicKey.parse(text(join(dir, "public-key")));
}

// Each artifact producer creates a fresh Nix key. Only the public half
// travels with the signed file cache. Durable keys are supplied separately.
export async function withKey<T>(
  secret: string | undefined,
  expected: string[] | undefined,
  use: (path: string, key: string) => Promise<T>,
) {
  if (expected && !secret)
    throw new Error("NIX_CACHE_SIGNING_KEY is required for cache.write");
  const material =
    secret?.trim() ||
    (await nix(
      "key",
      "generate-secret",
      "--key-name",
      "nix-ci-" + randomUUID(),
    ));
  if (!/^[\w.-]+:[a-zA-Z0-9+/]{86}==$/.test(material))
    throw new Error("Invalid Nix signing key");
  if (process.env.GITHUB_ACTIONS === "true") core.setSecret(material);
  const key = publicKey.parse(
    await capture(
      ["key", "convert-secret-to-public"],
      Buffer.from(material + "\n"),
    ),
  );
  if (expected && !expected.includes(key))
    throw new Error("Signing key does not match cache.publicKeys");
  const privateDir = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "nix-ci-sign-"),
  );
  try {
    const path = join(privateDir, "key");
    writeFileSync(path, material + "\n", { mode: 0o600, flag: "wx" });
    return await use(path, key);
  } finally {
    rmSync(privateDir, { recursive: true, force: true });
  }
}

export function signed(uri: string, path: string) {
  return (
    uri +
    (uri.includes("?") ? "&" : "?") +
    "secret-key=" +
    encodeURIComponent(path).replaceAll("%2F", "/")
  );
}

export async function withArtifact(
  dir: string,
  fn: (dest: string, read: string, publicKey: string) => Promise<void>,
) {
  const store = join(dir, "store");
  mkdirSync(store, { recursive: true });
  writeFileSync(
    join(store, "nix-cache-info"),
    "StoreDir: /nix/store\nWantMassQuery: 1\n",
  );
  await withKey(undefined, undefined, async (path, key) => {
    writeFileSync(join(dir, "public-key"), key + "\n");
    await fn(signed(url(store) + "?compression=zstd", path), url(store), key);
  });
}

export async function resolveAllowed(config: Config) {
  if (!config.limits.allowedDerivations) return null;
  const paths = new Set<string>();
  for (const ref of config.limits.allowedDerivations) {
    const path = ref.startsWith("/nix/store/")
      ? ref
      : await nix("eval", "--raw", "--apply", "value: value.drvPath", ref);
    if (!storePath.test(path) || !path.endsWith(".drv"))
      throw new Error("Expected an exact allowed derivation");
    paths.add(path);
  }
  return [...paths].sort();
}

export async function closure(paths: string[], caches: string[]) {
  const result: Closure = Object.create(null);
  for (const path of paths) {
    if (result[path]) continue;
    for (const cache of caches) {
      const raw = await capture(
        ["path-info", "--store", cache, "--recursive", "--json", path],
        undefined,
        true,
      );
      if (!raw) continue;
      const data = parseJson(raw, "nix path-info");
      const entries = Array.isArray(data)
        ? Object.fromEntries(data.filter(Boolean).map((d) => [d.path, d]))
        : data;
      if (!entries?.[path] || Object.values(entries).some((v) => !v)) continue;
      measure(entries, [path]);
      Object.assign(result, entries);
      break;
    }
    if (!result[path])
      throw new Error("No complete cached closure for " + path);
  }
  return result;
}
