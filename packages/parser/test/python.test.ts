import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { validateIR } from "@backlens/ir";
import { analyzePython, listProjectFiles } from "../src/index";

const tempDirs: string[] = [];
async function analyze(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "backlens-python-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const ir = await analyzePython(root, listProjectFiles(root));
  expect(validateIR(ir)).toEqual([]);
  return ir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const lines = (...l: string[]) => l.join("\n") + "\n";

describe("Python IR", () => {
  it("declares its language and 1-based positions", async () => {
    const ir = await analyze({ "a.py": lines("", "def first():", "    pass") });
    expect(ir.language).toBe("python");
    expect(ir.functions[0]).toMatchObject({ id: "fn:a.py:first", start: { line: 2, column: 0 } });
  });

  it("builds stable, name-based IDs for nested definitions", async () => {
    const ir = await analyze({
      "m.py": lines(
        "def outer():",
        "    def inner():",
        "        return outer()",
        "    return [inner() for _ in range(2)]",
        "",
        "class User:",
        "    class Meta:",
        "        def label(self):",
        "            return str(self)",
        "    def save(self):",
        "        run(lambda: self.save())",
        "",
        "def run(fn):",
        "    return fn()"
      ),
    });
    expect(ir.functions.map((f) => f.id)).toEqual([
      "fn:m.py:outer",
      "fn:m.py:outer.inner",
      "fn:m.py:User.save.<lambda>",
      "fn:m.py:run",
    ]);
    expect(ir.classes!.map((c) => c.id)).toEqual(["class:m.py:User", "class:m.py:User.Meta"]);
    expect(ir.methods!.map((m) => m.id)).toEqual(["class:m.py:User.Meta.label", "class:m.py:User.save"]);
    expect(ir.calls.find((c) => c.from === "fn:m.py:User.save.<lambda>")).toMatchObject({ to: "class:m.py:User.save", resolved: true });
  });

  it("makes a node of a default-argument lambda that gets called", async () => {
    const ir = await analyze({ "a.py": lines("def apply(value, fn=lambda x: x, unused=lambda x: x):", "    return fn(value)") });
    expect(ir.functions.map((f) => f.id)).toEqual(["fn:a.py:apply", "fn:a.py:<lambda>"]);
    expect(ir.calls).toMatchObject([{ from: "fn:a.py:apply", to: "fn:a.py:<lambda>", resolved: true }]);
  });

  it("keeps a method and a nested class of the same name apart", async () => {
    const ir = await analyze({ "a.py": lines("class Form:", "    class meta:", "        pass", "    def meta(self):", "        pass") });
    expect([...ir.classes!, ...ir.methods!].map((s) => s.id)).toEqual(["class:a.py:Form", "class:a.py:Form.meta", "class:a.py:Form.meta#2"]);
  });

  it("injects FastAPI dependencies as the provider's return value", async () => {
    const ir = await analyze({
      "api.py": lines(
        "from fastapi import Depends",
        "",
        "class Service:",
        "    def list(self):",
        "        return []",
        "",
        "def get_service() -> Service:",
        "    return Service()",
        "",
        "def items(service: Service = Depends(get_service), raw=Depends(get_service)):",
        "    service.list()",
        "    return raw.list()"
      ),
    });
    const lists = ir.calls.filter((c) => c.method === "list");
    expect(lists.map((c) => c.to)).toEqual(["class:api.py:Service.list"]); // both calls, one edge
  });

  it("resolves calls through classes inherited from packages as external", async () => {
    const ir = await analyze({
      "models.py": lines(
        "from django.db import models",
        "",
        "class User(models.Model):",
        "    def label(self):",
        "        return self.name",
        "",
        "def find():",
        "    User.objects.filter(active=True)",
        "    return User().label()"
      ),
    });
    expect(ir.calls.find((c) => c.method === "filter")).toMatchObject({ external: true, moduleName: "django" });
    expect(ir.calls.find((c) => c.method === "label")).toMatchObject({ resolved: true, to: "class:models.py:User.label" });
  });

  it("keeps analyzing files with syntax errors", async () => {
    const ir = await analyze({ "broken.py": lines("def ok():", "    return helper(", "", "def helper():", "    pass") });
    expect(ir.functions.map((f) => f.name)).toContain("ok");
  });
});
