import { describe, expect, it } from "vitest";
import { functionId, parsePlaceholderId, parseTopLevelId, placeholderId, topLevelId, validateIR, type IR } from "../src/index";

const at = { start: { line: 1, column: 0 }, end: { line: 2, column: 1 } };
const fn = (name: string) => ({ id: functionId("a.go", name), name, file: "a.go", ...at });

const valid: IR = {
  version: 2,
  language: "go",
  files: ["a.go"],
  functions: [fn("main"), fn("run")],
  classes: [{ id: "class:a.go:Server", name: "Server", file: "a.go", ...at }],
  methods: [{ id: "class:a.go:Server.Start", name: "Start", className: "Server", classId: "class:a.go:Server", file: "a.go", ...at }],
  calls: [
    { from: topLevelId("a.go"), to: "fn:a.go:run", resolved: true, line: 1 },
    { from: "fn:a.go:main", to: placeholderId("a.go", "Println", 3), external: true, moduleName: "fmt", line: 3 },
    { from: "fn:a.go:main", to: placeholderId("a.go", null, 4), line: 4 },
  ],
};

describe("IDs", () => {
  it("reads back what it builds", () => {
    expect(parseTopLevelId(topLevelId("src/a.ts"))).toBe("src/a.ts");
    expect(parseTopLevelId("fn:src/a.ts:main")).toBeNull();
    expect(parsePlaceholderId(placeholderId("src/a.ts", "save", 12))).toEqual({ file: "src/a.ts", calleeName: "save", line: 12 });
    expect(parsePlaceholderId(placeholderId("src/a.rs", "Vec::new", 3))).toEqual({ file: "src/a.rs", calleeName: "Vec::new", line: 3 });
    expect(parsePlaceholderId("fn:src/a.ts:main")).toBeNull();
  });
});

describe("validateIR", () => {
  const problemsWith = (change: Partial<IR>) => validateIR({ ...valid, ...change });

  it("accepts a document that follows the contract", () => {
    expect(validateIR(valid)).toEqual([]);
  });

  it("reports broken references", () => {
    expect(problemsWith({ calls: [{ from: "fn:a.go:main", to: "fn:a.go:gone", resolved: true }] })).toEqual([
      "call fn:a.go:main -> fn:a.go:gone: resolved to an unknown symbol",
    ]);
    expect(problemsWith({ calls: [{ from: "fn:a.go:gone", to: "fn:a.go:run", resolved: true }] })[0]).toMatch(/unknown caller/);
    expect(problemsWith({ calls: [{ from: "fn:a.go:main", to: "fn:a.go:run" }] })[0]).toMatch(/need a placeholder/);
    expect(problemsWith({ classes: [] })).toEqual(["class:a.go:Server.Start: belongs to unknown class class:a.go:Server"]);
  });

  it("reports malformed symbols and files", () => {
    expect(problemsWith({ functions: [fn("main"), fn("main"), fn("run")] })).toEqual(["fn:a.go:main: duplicate ID"]);
    expect(problemsWith({ functions: [fn("main"), { ...fn("run"), start: { line: 0, column: 0 } }] })[0]).toMatch(/1-based/);
    expect(problemsWith({ files: ["a.go", "src\\b.go"] })[0]).toMatch(/forward slashes/);
    expect(problemsWith({ calls: [{ ...valid.calls[1], moduleName: null }] })[0]).toMatch(/without moduleName/);
  });
});
