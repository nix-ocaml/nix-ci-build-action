import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";

export const line = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const system = z.string().regex(/^[a-zA-Z0-9_]+-[a-zA-Z0-9_]+$/);
export const storePath = /^\/nix\/store\/[a-z0-9]{32}-[^/\s]+$/;
export const publicKey = z.string().regex(/^[\w.-]+:[a-zA-Z0-9+/]{43}=$/);
const secret =
  /^(secret-key(-file)?|token|access_token|password|access-key|secret-access-key|awsaccesskeyid|signature|x-amz-.+)$/i;

function safeUri(value: string) {
  try {
    const u = new URL(value);
    return (
      ["https:", "http:", "s3:", "file:"].includes(u.protocol) &&
      !/\s/.test(value) &&
      !u.username &&
      !u.password &&
      !u.hash &&
      (u.protocol === "file:"
        ? value.startsWith("file:///")
        : Boolean(u.host)) &&
      ![...u.searchParams.keys()].some((k) => secret.test(k))
    );
  } catch {
    return false;
  }
}
const uri = line.refine(safeUri);
const cache = z
  .strictObject({
    read: z.array(uri).min(1),
    publicKeys: z.array(publicKey).default([]),
    write: uri.optional(),
  })
  .refine((c) => !c.write || c.publicKeys.length > 0);

const runners: Record<string, string | string[]> = {
  "x86_64-linux": "ubuntu-latest",
  "aarch64-linux": "ubuntu-24.04-arm",
  "aarch64-darwin": "macos-latest",
};

// Public configuration is persisted with the plan and applied on every runner.
function publicSettings(text: string) {
  return (
    !text.includes("\0") &&
    text.split("\n").every((raw) => {
      const setting = raw.split("#")[0].trim();
      if (!setting) return true;
      const parts = /^(?:extra-)?([\w-]+)\s*=\s*(.*)$/.exec(setting);
      if (!parts) return false;
      const [, key, value] = parts;
      if (["substituters", "trusted-substituters"].includes(key))
        return value.split(/\s+/).filter(Boolean).every(safeUri);
      if (key === "require-sigs") return value === "true";
      return [
        "system-features",
        "sandbox",
        "cores",
        "max-jobs",
        "experimental-features",
        "connect-timeout",
        "download-attempts",
        "accept-flake-config",
        "keep-going",
      ].includes(key);
    })
  );
}
const flake = line.refine((s) => !s.startsWith("-") && !/\s/.test(s));
const schema = z.strictObject({
  sets: z.array(z.strictObject({ id: line, flake })).min(1),
  runners: z.record(system, z.union([line, z.array(line).min(1)])).default({}),
  cache: cache.default({ read: ["https://cache.nixos.org"], publicKeys: [] }),
  timeoutMinutes: z.int().min(1).max(360).default(360),
  nixConfig: z.string().refine(publicSettings).default(""),
  limits: z
    .strictObject({
      maxBuilds: z.int().nonnegative().optional(),
      maxBoundaryNarBytes: z.int().nonnegative().optional(),
      allowedDerivations: z
        .array(
          flake.refine(
            (ref) =>
              !ref.startsWith("/nix/store/") ||
              (storePath.test(ref) && ref.endsWith(".drv")),
          ),
        )
        .optional(),
    })
    .default({}),
});
export type Config = z.output<typeof schema>;
export function normalize(raw: unknown): Config {
  const parsed = schema.safeParse(raw);
  // Don't echo potentially sensitive invalid input.
  if (!parsed.success)
    throw new Error(
      "Invalid workflow configuration at " +
        parsed.error.issues.map((i) => i.path.join(".") || "root").join(", "),
    );
  const config = parsed.data;
  for (const key of ["id", "flake"] as const) {
    if (new Set(config.sets.map((s) => s[key])).size !== config.sets.length)
      throw new Error("Duplicate package set " + key);
  }
  config.runners = { ...runners, ...config.runners };
  return config;
}
export function parseJson(text: string, label: string) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON in " + label);
  }
}
export const readJson = (path: string) =>
  parseJson(readFileSync(path, "utf8"), path);

export function parseSets(
  input: string,
  cacheVariable?: string,
  cwd = process.cwd(),
) {
  const lines = input
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  let raw: Record<string, unknown>;
  if (
    lines.length === 1 &&
    lines[0].endsWith(".json") &&
    !lines[0].includes("#")
  ) {
    const file = realpathSync(resolve(cwd, lines[0]));
    const path = relative(realpathSync(cwd), file);
    if (path.startsWith("..") || isAbsolute(path))
      throw new Error("Configuration must be inside the caller checkout");
    raw = readJson(file);
  } else {
    const labels = lines.map((s) =>
      (s.split("#").at(-1) || "default").replace(/[^\w.+-]/g, "-").slice(0, 90),
    );
    const sets = lines.map((flake, i) => {
      const suffix =
        labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i])
          ? "-" + createHash("sha256").update(flake).digest("hex").slice(0, 10)
          : "";
      return { id: labels[i] + suffix, flake };
    });
    raw = { sets };
  }
  if (cacheVariable && raw.cache === undefined)
    raw.cache = parseJson(cacheVariable, "NIX_CI_CACHE");
  return normalize(raw);
}

export const builderCaches = [
  "https://anmonteiro.nix-cache.workers.dev",
  "https://cache.thalheim.io",
];
const builderKeys = [
  "ocaml.nix-cache.com-1:/xI2h2+56rwFfKyyFVbkJSeGqSIYMC/Je+7XXqGKDIY=",
  "cache.thalheim.io-1:R7msbosLEZKrxk/lKxf9BTjOOH7Ax3H0Qj0/6wiHOgc=",
];
export function nixSettings(config: Config, artifactKeys: string[]) {
  const keys = new Set([
    ...builderKeys,
    ...config.cache.publicKeys,
    ...artifactKeys.map((key) => publicKey.parse(key)),
  ]);
  return [
    config.nixConfig.trim(),
    "extra-experimental-features = nix-command flakes",
    "extra-substituters = " + config.cache.read.join(" "),
    "extra-trusted-substituters = " + builderCaches.join(" "),
    "extra-trusted-public-keys = " + [...keys].join(" "),
    "always-allow-substitutes = false",
    "require-sigs = true",
    "",
  ].join("\n");
}
