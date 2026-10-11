import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";
import type { IR } from "@backlens/ir";
import { buildGraph } from "../src/core-ir-processor/buildGraph";
import type { Graph } from "../src/core-ir-processor/types";
import { saveGraphWasm } from "../src/persistence/saveToDB";
import { createGraphAPI } from "../src/api/createGraphAPI";

const at = (line: number) => ({ start: { line, column: 0 }, end: { line: line + 1, column: 1 } });

const ir: IR = {
  version: 2,
  language: "javascript",
  files: ["src/app.ts", "src/user.ts"],
  functions: [
    { id: "fn:src/app.ts:main", name: "main", qualifiedName: "main", file: "src/app.ts", ...at(1) },
    { id: "fn:src/app.ts:<callback:router.get>", name: null, qualifiedName: "<callback:router.get>", file: "src/app.ts", ...at(7) },
  ],
  classes: [
    { id: "class:src/user.ts:Base", name: "Base", file: "src/user.ts", ...at(1) },
    { id: "class:src/user.ts:UserService", name: "UserService", file: "src/user.ts", extends: "class:src/user.ts:Base", ...at(5) },
  ],
  methods: [
    {
      id: "class:src/user.ts:UserService.save",
      name: "save",
      className: "UserService",
      classId: "class:src/user.ts:UserService",
      file: "src/user.ts",
      ...at(6),
    },
  ],
  calls: [
    {
      from: "fn:src/app.ts:main",
      to: "class:src/user.ts:UserService.save",
      type: "method_call",
      calleeName: "save",
      receiver: "svc",
      method: "save",
      resolved: true,
      external: false,
      framework: null,
      line: 3,
    },
    {
      from: "fn:src/app.ts:<callback:router.get>",
      to: "placeholder::src/app.ts::json::8",
      type: "method_call",
      calleeName: "json",
      receiver: "res",
      method: "json",
      resolved: false,
      external: true,
      moduleName: "express",
      framework: "express",
      line: 8,
    },
    {
      // Named like an Express receiver, but the analyzer did not tag it: the graph store must not guess.
      from: "fn:src/app.ts:main",
      to: "placeholder::src/app.ts::save::4",
      type: "method_call",
      calleeName: "save",
      receiver: "res",
      method: "save",
      resolved: false,
      external: false,
      framework: null,
      line: 4,
    },
  ],
  sourceRoot: "/project",
};

describe("buildGraph", () => {
  const graph = buildGraph(ir);
  const node = (id: string) => graph.nodes.find((n) => n.id === id)!;
  const edge = (from: string, to: string) => graph.edges.find((e) => e.from === from && e.to === to)!;

  it("labels anonymous functions by their qualified name", () => {
    expect(node("fn:src/app.ts:<callback:router.get>").label).toBe("<callback:router.get>");
    expect(node("fn:src/app.ts:main").label).toBe("main");
  });

  it("takes framework tags from the IR instead of guessing from names", () => {
    expect(node("placeholder::src/app.ts::json::8").meta).toMatchObject({ isFramework: true, framework: "express", external: true });
    expect(node("external:express").meta).toMatchObject({ isFramework: true });
    expect(node("placeholder::src/app.ts::save::4").meta?.isFramework).toBeUndefined();
    expect(edge("fn:src/app.ts:<callback:router.get>", "placeholder::src/app.ts::json::8").meta).toMatchObject({
      isFramework: true,
      framework: "express",
    });
  });

  it("keeps the call-site line on edges and the superclass on classes", () => {
    expect(edge("fn:src/app.ts:main", "class:src/user.ts:UserService.save").meta).toMatchObject({ line: 3, resolved: true });
    expect(node("class:src/user.ts:UserService").meta).toMatchObject({ extends: "class:src/user.ts:Base" });
  });

  it("reads callee names containing '::' (Rust, C++) from placeholders", () => {
    const to = "placeholder::src/app.ts::Vec::new::9";
    const call = { from: "src/app.ts:TOPLEVEL", to, calleeName: "Vec::new", resolved: false, line: 9 };
    const { nodes } = buildGraph({ ...ir, calls: [call] });
    expect(nodes.find((n) => n.id === to)).toMatchObject({ label: "Vec::new()", meta: { file: "src/app.ts", calleeName: "Vec::new", line: 9 } });
  });

  it("creates containment edges file -> class -> method and file -> function", () => {
    expect(edge("file:src/user.ts", "class:src/user.ts:UserService").type).toBe("contains");
    expect(edge("class:src/user.ts:UserService", "class:src/user.ts:UserService.save").type).toBe("contains");
    expect(edge("file:src/app.ts", "fn:src/app.ts:main").type).toBe("contains");
  });
});

describe("searchNodes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlens-graph-store-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function apiFor(graph: Graph) {
    const dbPath = path.join(dir, `graph-${Math.random().toString(36).slice(2)}.db`);
    await saveGraphWasm(graph, dbPath);
    return createGraphAPI(dbPath, true);
  }

  it("matches ids, labels, metadata names and edge receivers", async () => {
    const api = await apiFor(buildGraph(ir));
    expect(api.searchNodes("UserService").map((n) => n.id)).toContain("class:src/user.ts:UserService");
    expect(api.searchNodes("express").map((n) => n.id)).toContain("external:express");
    // "svc" only appears as the receiver of an edge pointing at UserService.save
    expect(api.searchNodes("svc").map((n) => n.id)).toContain("class:src/user.ts:UserService.save");
  });

  it("treats LIKE wildcards in the query literally", async () => {
    const api = await apiFor(buildGraph(ir));
    expect(api.searchNodes("%")).toEqual([]);
    expect(api.searchNodes("_")).toEqual([]);
  });

  it("applies filters before limiting to 20 results", async () => {
    const externals = Array.from({ length: 25 }, (_, i) => ({
      id: `placeholder::src/x.ts::zzz${i}::${i}`,
      type: "placeholder" as const,
      label: `zzz${i}()`,
      meta: { placeholderId: `placeholder::src/x.ts::zzz${i}::${i}`, calleeName: `zzz${i}`, file: "src/x.ts", external: true },
    }));
    const internal = {
      id: "fn:src/x.ts:zzzInternal",
      type: "function" as const,
      label: "zzzInternal",
      meta: { file: "src/x.ts", name: "zzzInternal", ...at(1) },
    };
    const api = await apiFor({ nodes: [...externals, internal], edges: [] });
    expect(api.searchNodes("zzz", { hideExternal: true }).map((n) => n.id)).toEqual(["fn:src/x.ts:zzzInternal"]);
  });
});
