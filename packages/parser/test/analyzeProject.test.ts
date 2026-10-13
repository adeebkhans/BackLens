import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import type { IR, LanguageAdapter } from "@backlens/ir";
import { analyzeProject, builtInAdapters, languages, listProjectFiles, mergeIR, NoSupportedFilesError, parseProject } from "../src/index";

const tempDirs: string[] = [];
function tempProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "backlens-analyze-"));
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

const relativeFiles = (root: string) => listProjectFiles(root).map((f) => path.relative(root, f).split(path.sep).join("/"));

describe("listProjectFiles", () => {
  it("honors .gitignore patterns, negation and nested .gitignore files", () => {
    const root = tempProject({
      ".gitignore": ["# generated output", "generated/", "*.gen.ts", "!keep.gen.ts", "/rootonly.ts", "**/tmp", "docs/*.md"].join("\n"),
      "src/app.ts": "",
      "src/model.gen.ts": "",
      "src/keep.gen.ts": "",
      "src/rootonly.ts": "", // `/rootonly.ts` is anchored to the root, so this one stays
      "rootonly.ts": "",
      "generated/client.ts": "",
      "src/deep/tmp/cache.ts": "",
      "docs/guide.md": "",
      "docs/api/ref.md": "", // `docs/*.md` doesn't cross directories
      "lib/.gitignore": "legacy.js\n",
      "lib/legacy.js": "",
      "lib/current.js": "",
    });
    expect(relativeFiles(root)).toEqual([
      ".gitignore",
      "docs/api/ref.md",
      "lib/.gitignore",
      "lib/current.js",
      "src/app.ts",
      "src/keep.gen.ts",
      "src/rootonly.ts",
    ]);
  });

  it("applies .gitignore files above the project up to the repository root", () => {
    const repo = tempProject({
      ".git/HEAD": "ref: refs/heads/main\n",
      ".gitignore": "packages/api/src/generated\n",
      "packages/api/src/index.ts": "",
      "packages/api/src/generated/schema.ts": "",
    });
    expect(relativeFiles(path.join(repo, "packages/api"))).toEqual(["src/index.ts"]);
  });

  it("always skips dependency and build folders", () => {
    const root = tempProject({ "src/a.ts": "", "node_modules/x/index.js": "", "dist/a.js": "", "out/a.js": "" });
    expect(relativeFiles(root)).toEqual(["src/a.ts"]);
  });
});

describe("analyzeProject", () => {
  it("runs the JavaScript adapter for JS/TS projects", async () => {
    const root = tempProject({ "src/a.ts": "export function a() { b(); }\nfunction b() {}\n" });
    expect(await analyzeProject(root)).toEqual(await parseProject(root));
  });

  it("explains when no adapter supports the project", async () => {
    const root = tempProject({ "notes.txt": "" });
    await expect(analyzeProject(root)).rejects.toThrow(NoSupportedFilesError);
    await expect(analyzeProject(root)).rejects.toThrow(`currently analyzes: ${languages.map((l) => l.displayName).join(", ")}.`);
  });

  it("analyzes JavaScript and Python files of one project together", async () => {
    const root = tempProject({
      "web/app.ts": "export function render() { format(); }\nfunction format() {}\n",
      "api/main.py": "def handler():\n    return load()\n\n\ndef load():\n    return 1\n",
    });
    const ir = await analyzeProject(root);
    expect(ir.language).toBe("javascript+python");
    expect(ir.files).toEqual(["web/app.ts", "api/main.py"]);
    expect(ir.calls.map((c) => c.to).sort()).toEqual(["fn:api/main.py:load", "fn:web/app.ts:format"]);
  });

  it("keeps the other languages when one adapter fails, and warns about it", async () => {
    const root = tempProject({ "a.ts": "export function a() {}\n", "b.toy": "", "vendor/c.toy": "" });
    const broken: LanguageAdapter = {
      id: "toy",
      displayName: "Toy",
      projectMarkers: [],
      handles: (file) => file.endsWith(".toy") && !file.startsWith("vendor/"), // paths are project-relative
      analyze: async () => {
        throw new Error("grammar missing");
      },
    };
    const ir = await analyzeProject(root, [broken, ...builtInAdapters]);
    expect(ir.functions.map((f) => f.id)).toEqual(["fn:a.ts:a"]);
    expect(ir.warnings).toEqual(["Toy analysis failed, 1 file(s) skipped: grammar missing"]);
    await expect(analyzeProject(root, [broken])).rejects.toThrow("Toy analysis failed, 1 file(s) skipped: grammar missing");
  });

  it("gives each file to the first adapter that handles it and merges the results", async () => {
    const root = tempProject({ "a.ts": "export function a() {}\n", "b.py": "def b(): pass\n", "c.txt": "" });
    const seen: Record<string, string[]> = {};
    const fakeAdapter = (id: string, ext: string): LanguageAdapter => ({
      id,
      displayName: id,
      projectMarkers: [],
      handles: (file) => file.endsWith(ext) || (id === "greedy" && file.endsWith(".py")),
      analyze: async (_root, files) => {
        seen[id] = files.map((f) => path.basename(f));
        const doc: IR = { version: 2, language: id, files: seen[id], functions: [], calls: [] };
        return doc;
      },
    });

    const ir = await analyzeProject(root, [fakeAdapter("python", ".py"), fakeAdapter("greedy", ".ts")]);
    expect(seen).toEqual({ python: ["b.py"], greedy: ["a.ts"] });
    expect(ir).toMatchObject({ language: "python+greedy", files: ["b.py", "a.ts"] });
  });

  it("merges documents without touching their IDs", () => {
    const at = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
    const a: IR = { language: "javascript", files: ["a.ts"], functions: [{ id: "fn:a.ts:a", name: "a", file: "a.ts", ...at }], calls: [] };
    const b: IR = { language: "python", files: ["b.py"], functions: [{ id: "fn:b.py:b", name: "b", file: "b.py", ...at }], calls: [] };
    const merged = mergeIR([a, b], "/project");
    expect(merged.functions.map((f) => f.id)).toEqual(["fn:a.ts:a", "fn:b.py:b"]);
    expect(merged).toMatchObject({ language: "javascript+python", files: ["a.ts", "b.py"], sourceRoot: "/project" });
  });
});
