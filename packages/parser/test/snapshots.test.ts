import fs from "fs";
import path from "path";
import { validateIR } from "@backlens/ir";
import { describe, expect, it } from "vitest";
import { analyzeProject } from "../src/index";
import { summarizeIR } from "./irSummary";

/**
 * Golden snapshots of parser output for every fixture and example project, which must
 * also follow the IR contract (validateIR). A new language is covered by adding fixtures.
 * Review the .txt diffs under __snapshots__ when parser behaviour changes,
 * then accept them with `pnpm test:update`.
 */

const fixturesDir = path.resolve(__dirname, "..", "fixtures");
const examplesDir = path.resolve(__dirname, "..", "..", "..", "examples");

const projects = [
  ...fs
    .readdirSync(fixturesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, root: path.join(fixturesDir, d.name) })),
  { name: "example-express-backend-demo", root: path.join(examplesDir, "express-backend-demo") },
  { name: "example-layered-ts-demo", root: path.join(examplesDir, "layered-ts-demo") },
];

describe("parser IR snapshots", () => {
  for (const project of projects) {
    it(project.name, async () => {
      const ir = await analyzeProject(project.root);
      expect(validateIR(ir)).toEqual([]);
      await expect(summarizeIR(ir)).toMatchFileSnapshot(path.join("__snapshots__", `${project.name}.txt`));
    });
  }
});
