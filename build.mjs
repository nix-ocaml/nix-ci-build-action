import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";

// Both the wire schema and its reporter come from one immutable source.
const require = createRequire(import.meta.url);
const proto = "internal/proto/nix_ci_build/v1";
await mkdir(proto, { recursive: true });
await copyFile(require.resolve("@nix-ocaml/nix-ci-reporter/reporting.proto"), proto + "/reporting.proto");
await build({
  entryPoints: ["src/main.ts"],
  outfile: "internal/dist/index.cjs",
  bundle: true, platform: "node", target: "node24", format: "cjs",
  minify: true, legalComments: "linked",
  // The reporter is a library here, even when the action is the entry point.
  define: { "import.meta.url": "actionUrl", "import.meta.main": "false" },
  banner: { js: 'const actionUrl = require("node:url").pathToFileURL(__filename).href;' },
});
