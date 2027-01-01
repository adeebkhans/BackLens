import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { IR_VERSION } from "@backlens/ir";
import { parseProject } from "../src/index";
import { parseJsonc } from "../src/javascript/moduleResolver";

const fixture = (name: string) => path.resolve(__dirname, "..", "fixtures", name);

const tempDirs: string[] = [];
function tempProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "backlens-parser-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("IR document", () => {
  it("declares its version and language", async () => {
    const ir = await parseProject(fixture("simple-functions"));
    expect(ir.version).toBe(IR_VERSION);
    expect(ir.language).toBe("javascript");
  });

  it("records call sites with receiver text, line and framework", async () => {
    const ir = await parseProject(fixture("constructor-injection"));
    const findById = ir.calls.find((c) => c.method === "findById")!;
    expect(findById).toMatchObject({ receiver: "this.repo", line: 14, resolved: true, type: "method_call" });

    const express = await parseProject(fixture("express-framework"));
    const json = express.calls.find((c) => c.method === "json")!;
    expect(json).toMatchObject({ receiver: "res.status()", external: true, moduleName: "express", framework: "express" });
  });

  it("types call results by declared or new-inferred return types", async () => {
    const ir = await parseProject(fixture("return-types"));
    const finds = ir.calls.filter((c) => c.method === "find");
    // Seven find() calls through returned values, all collapsed into one resolved edge
    expect(finds.map((c) => c.to)).toEqual(["class:repo.ts:UserRepo.find"]);
    expect(ir.calls.find((c) => c.method === "then")).toMatchObject({ external: true, moduleName: "builtin" });
    // Awaited package results are data, not package objects
    expect(ir.calls.find((c) => c.method === "map")).toMatchObject({ resolved: false, external: false });
  });

  it("links classes to their superclass", async () => {
    const ir = await parseProject(fixture("inheritance"));
    const userRepo = ir.classes!.find((c) => c.name === "UserRepo")!;
    expect(userRepo.extends).toBe("class:base.ts:BaseRepo");
  });
});

describe("stable IDs", () => {
  it("names functions by their path in the file, not by position", async () => {
    const ir = await parseProject(fixture("stable-ids"));
    expect(ir.functions.map((f) => f.id)).toEqual([
      "fn:module.ts:outer",
      "fn:module.ts:outer.helper",
      "fn:module.ts:outer.<callback:map>",
      "fn:module.ts:outer.named",
      "fn:module.ts:api.fetch",
      "fn:module.ts:default",
    ]);
    expect(ir.functions.find((f) => f.id === "fn:module.ts:outer.<callback:map>")).toMatchObject({
      name: null,
      qualifiedName: "outer.<callback:map>",
    });
  });

  it("keeps IDs when code above a function changes", async () => {
    const source = fs.readFileSync(path.join(fixture("stable-ids"), "module.ts"), "utf8");
    const before = await parseProject(tempProject({ "module.ts": source }));
    const after = await parseProject(
      tempProject({ "module.ts": `// a new header comment\n\nexport function added() {\n  return 1;\n}\n\n${source}` })
    );
    const afterIds = new Set(after.functions.map((f) => f.id));
    for (const fn of before.functions) expect(afterIds).toContain(fn.id);
  });

  it("disambiguates duplicate names with a #n suffix", async () => {
    const root = tempProject({
      "dup.ts": "export function run() { [1].map(() => go()); [2].map(() => go()); }\nfunction go() {}\n",
    });
    const ids = (await parseProject(root)).functions.map((f) => f.id);
    expect(ids).toContain("fn:dup.ts:run.<callback:map>");
    expect(ids).toContain("fn:dup.ts:run.<callback:map>#2");
  });
});

describe("syntax coverage", () => {
  it("parses .ts files with angle-bracket assertions and generic arrows", async () => {
    const root = tempProject({
      "cast.ts": "export function load(raw: unknown) {\n  const value = <string>raw;\n  const id = <T,>(x: T) => x;\n  return helper(id(value));\n}\nfunction helper(s: string) { return s; }\n",
    });
    const ir = await parseProject(root);
    expect(ir.files).toEqual(["cast.ts"]);
    expect(ir.calls.find((c) => c.calleeName === "helper")).toMatchObject({ resolved: true, to: "fn:cast.ts:helper" });
  });

  it("records optional calls", async () => {
    const root = tempProject({
      "opt.ts": "class Box { open() { return 1; } }\nexport function maybe(box?: Box) {\n  return box?.open();\n}\n",
    });
    const ir = await parseProject(root);
    expect(ir.calls.find((c) => c.method === "open")).toMatchObject({ resolved: true, to: "class:opt.ts:Box.open" });
  });

  it("skips declaration files and ignored folders", async () => {
    const root = tempProject({
      "src/index.ts": "export function main() {}\n",
      "src/types.d.ts": "declare function ghost(): void;\n",
      "out/index.js": "function compiled() {}\n",
    });
    expect((await parseProject(root)).files).toEqual(["src/index.ts"]);
  });
});

describe("module resolution", () => {
  it("uses the nearest tsconfig, following relative extends", async () => {
    const root = tempProject({
      "tsconfig.base.json": '{ "compilerOptions": { "paths": { "~lib/*": ["./packages/api/src/lib/*"] } } }',
      "packages/api/tsconfig.json": '{ "extends": "../../tsconfig.base.json" }',
      "packages/api/src/lib/math.ts": "export function add(a: number, b: number) { return a + b; }\n",
      "packages/api/src/main.ts": 'import { add } from "~lib/math";\nexport function run() { return add(1, 2); }\n',
      "packages/web/src/math.ts": "export function add(a: number) { return a; }\n",
    });
    const ir = await parseProject(root);
    expect(ir.calls.find((c) => c.calleeName === "add")).toMatchObject({
      resolved: true,
      to: "fn:packages/api/src/lib/math.ts:add",
    });
  });

  it("resolves monorepo workspace packages to their source", async () => {
    const root = tempProject({
      "packages/shared/package.json": '{ "name": "@acme/shared", "main": "dist/index.js", "types": "dist/index.d.ts" }',
      "packages/shared/src/index.ts": 'export { greet } from "./greet";\n',
      "packages/shared/src/greet.ts": "export function greet() {\n  return 'hi';\n}\n",
      "packages/app/src/main.ts": [
        'import { greet } from "@acme/shared";',
        'import { greet as deepGreet } from "@acme/shared/dist/greet";',
        'import express from "express";',
        "export function run() {",
        "  greet();",
        "  deepGreet();",
        "  express();",
        "}",
      ].join("\n"),
    });
    // How pnpm/yarn/npm workspaces link a sibling package
    fs.mkdirSync(path.join(root, "packages/app/node_modules/@acme"), { recursive: true });
    fs.symlinkSync(path.join(root, "packages/shared"), path.join(root, "packages/app/node_modules/@acme/shared"), "junction");

    const calls = (await parseProject(root)).calls;
    expect(calls.filter((c) => c.calleeName === "greet" || c.calleeName === "deepGreet").map((c) => c.to)).toEqual([
      "fn:packages/shared/src/greet.ts:greet",
      "fn:packages/shared/src/greet.ts:greet",
    ]);
    expect(calls.find((c) => c.calleeName === "express")).toMatchObject({ external: true, moduleName: "express" });
  });

  it("reports package imports by package name", async () => {
    const root = tempProject({
      "a.ts": 'import debounce from "lodash/debounce";\nimport { z } from "@scope/pkg/sub";\nexport function f() { debounce(); z(); }\n',
    });
    const modules = (await parseProject(root)).calls.map((c) => c.moduleName).sort();
    expect(modules).toEqual(["@scope/pkg", "lodash"]);
  });

  it("parses tsconfig-style JSON with comments and trailing commas", () => {
    const text = '﻿{\n  // comment\n  "a": "http://x", /* block */\n  "b": [1, 2,],\n}';
    expect(parseJsonc(text)).toEqual({ a: "http://x", b: [1, 2] });
  });
});
