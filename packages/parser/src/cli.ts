import fs from "fs";
import path from "path";
import { analyzeProject } from "./index";

/* ------------------ CLI Entrypoint ------------------ */

// Wrapper function to handle main script execution and error handling
async function main() {
  console.log("Parser started!");
  const targetArg = process.argv[2];
  // default sample (repo-root examples folder)
  const defaultSample = path.resolve(__dirname, "..", "..", "..", "examples", "express-backend-demo");
  const target = targetArg ?? defaultSample;

  // Check if the target path exists (prevents ENOENT errors)
  if (!fs.existsSync(target)) {
    console.error("Target path does not exist:", target);
    console.error("Pass a path: pnpm --filter parser dev \"<path-to-repo>\"");
    process.exitCode = 1;
    return;
  }

  console.log("Parsing:", target);
  const res = await analyzeProject(target);
  const outPath = path.join(process.cwd(), "ir.json");
  fs.writeFileSync(outPath, JSON.stringify(res, null, 2));
  console.log("Wrote IR to", outPath, "functions:", res.functions.length, "calls:", res.calls.length);
}

main().catch((e) => {
  console.error("Fatal:", e && (e as Error).message);
  process.exit(1);
});

// run
// pnpm --filter parser dev
// or with path
// pnpm --filter parser dev "path/to/project"
