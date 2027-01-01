import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { type Config, line, storePath, system } from "./config.ts";

const drv = z.string().regex(storePath).endsWith(".drv");
const path = z.string().regex(storePath);
const manifestSchema = z.object({
  version: z.literal(1),
  cachedPaths: z.array(path),
  graph: z.record(
    z.string(),
    z.object({ outputs: z.record(z.string(), path.nullable()) }),
  ),
  plan: z.object({
    requests: z.array(z.object({ id: line })),
    groups: z.array(
      z.object({
        id: z.string().regex(/^[A-Za-z0-9_-]+$/),
        kind: z.enum(["shared", "package"]),
        system,
        consumers: z.array(line),
        members: z.array(drv),
        needs: z.array(line),
        requiredPaths: z.array(path),
      }),
    ),
  }),
});
export type Manifest = z.output<typeof manifestSchema>;

export function manifest(raw: unknown): Manifest {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      "Invalid execution plan at " + parsed.error.issues[0].path.join("."),
    );
  return parsed.data;
}

export function bounds(m: Manifest, c: Config, allowed: string[] | null) {
  const { groups, requests } = m.plan;
  if (
    !isDeepStrictEqual(
      requests.map((s) => s.id).sort(),
      c.sets.map((s) => s.id).sort(),
    )
  )
    throw new Error("Plan request IDs differ from package sets");
  if (new Set(groups.map((g) => g.id)).size !== groups.length)
    throw new Error("Duplicate group IDs");
  const members = groups.flatMap((g) => g.members).sort();
  if (new Set(members).size !== members.length)
    throw new Error("Multiple owners for a derivation");
  if ((allowed === null) !== (c.limits.allowedDerivations === undefined))
    throw new Error("Missing or unexpected allowedDerivations");
  if (allowed !== null) {
    const allow = new Set(allowed);
    const unexpected = members.find((d) => !allow.has(d));
    if (unexpected)
      throw new Error("Outside allowedDerivations: " + unexpected);
  }
  if (members.length > (c.limits.maxBuilds ?? Infinity))
    throw new Error("Plan exceeds limits.maxBuilds");
  const owners = new Map<string, string>();
  for (const g of groups) {
    if (!c.runners[g.system])
      throw new Error("Configure a runner for " + g.system);
    for (const member of g.members) {
      if (!m.graph[member]) throw new Error("Missing derivation " + member);
      for (const path of Object.values(m.graph[member].outputs))
        if (path) owners.set(path, g.id);
    }
  }
  const cached = new Set(m.cachedPaths);
  const boundary = new Set<string>();
  for (const g of groups) {
    for (const required of g.requiredPaths) {
      // A cached out still counts even when a sibling dev has an owner.
      if (cached.has(required)) boundary.add(required);
      else if (!g.needs.includes(owners.get(required) ?? ""))
        throw new Error("Missing prerequisite owner for " + required);
    }
  }
  const sharedGroups = groups.filter((g) => g.kind === "shared").length;
  return {
    ownedDerivations: members,
    cachedBoundaryPaths: [...boundary].sort(),
    sharedGroups,
    packageGroups: groups.length - sharedGroups,
    warm: groups.length === 0,
    allowedDerivations: allowed,
  };
}

type Worker = { group: string; consumers: string[]; cache?: string };
function systemJobs(system: string, c: Config, bootstrap: boolean) {
  return {
    system,
    runner: c.runners[system],
    bootstrap,
    shared: { include: [] as Worker[] },
    independent: { include: [] as Worker[] },
    packages: { include: [] as Worker[] },
  };
}

export function matrices(m: Manifest, c: Config, planner: string) {
  const { groups } = m.plan;
  const owners = new Map(groups.map((g) => [g.id, g]));
  const systems = [...new Set(groups.map((g) => g.system))].sort();
  if (systems.length > 256)
    throw new Error("Too many systems for a GitHub matrix");
  const ready = new Map(
    systems.map((s) => [s, systemJobs(s, c, s !== planner)]),
  );
  const dependent = new Map<string, ReturnType<typeof systemJobs>>();
  for (const g of groups) {
    if (g.kind === "shared" && g.needs.length)
      throw new Error("A prerequisite requires another stage");
    let jobs = ready.get(g.system)!;
    const parents = g.needs.map((id) => {
      const parent = owners.get(id);
      if (parent?.kind !== "shared")
        throw new Error("Invalid prerequisite group " + id);
      return parent;
    });
    // A reusable workflow has its own needs graph. Only consumers spanning
    // systems must join the producers outside those workflows.
    if (parents.some((p) => p.system !== g.system)) {
      if (!dependent.has(g.system))
        dependent.set(g.system, systemJobs(g.system, c, false));
      jobs = dependent.get(g.system)!;
    }
    const stage =
      g.kind === "shared"
        ? "shared"
        : parents.length
          ? "packages"
          : "independent";
    const row: Worker = { group: g.id, consumers: g.consumers };
    if (parents.length)
      row.cache =
        parents.length === 1 ? g.needs[0] : "{" + g.needs.join(",") + "}";
    if (jobs[stage].include.push(row) > 256)
      throw new Error("Too many jobs for GitHub matrix " + stage);
  }
  const result = {
    systems: { include: [...ready.values()] },
    "has-systems": ready.size > 0,
    dependent: { include: [...dependent.values()] },
    "has-dependent": dependent.size > 0,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf16le") > 950000)
    throw new Error("Matrices exceed GitHub output budget");
  return result;
}

export type Closure = Record<string, { narSize: number }>;
export function measure(closure: Closure, paths: string[]) {
  if (paths.some((p) => !closure[p]))
    throw new Error("Cached boundary closure is incomplete");
  let total = 0;
  for (const info of Object.values(closure)) {
    if (!Number.isSafeInteger(info?.narSize) || info.narSize < 0)
      throw new Error("Invalid cached NAR size");
    total += info.narSize;
  }
  return {
    boundaryNarBytes: total,
    boundaryPaths: Object.keys(closure).length,
  };
}

export function verify(
  m: Manifest,
  c: Config,
  saved: Record<string, unknown>,
  closure?: Closure,
) {
  if (saved.status !== "success")
    throw new Error("Planning bounds did not pass");
  const allowed = z.array(drv).nullable().parse(saved.allowedDerivations);
  const checked = bounds(m, c, allowed);
  const max = c.limits.maxBoundaryNarBytes;
  if (max !== undefined) {
    if (!closure) throw new Error("Missing boundary measurement");
    const size = measure(closure, checked.cachedBoundaryPaths);
    if (size.boundaryNarBytes > max)
      throw new Error("Cached boundary exceeds limits.maxBoundaryNarBytes");
    Object.assign(checked, size);
  }
  for (const [key, value] of Object.entries(checked)) {
    if (!isDeepStrictEqual(saved[key], value))
      throw new Error("Plan differs from saved bounds at " + key);
  }
}
