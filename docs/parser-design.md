# Parser Design

How `packages/parser` turns a project into BackLens IR, how language adapters plug in, and what the JavaScript/TypeScript adapter can and can't resolve.

## Where the parser sits

```
source files ──► packages/parser ──► IR (packages/ir) ──► packages/graph-store ──► SQLite ──► UI
```

The parser package hosts the language adapters. Its only output is an IR document, defined in `packages/ir/src/index.ts`. The graph store turns IR into nodes and edges and has no knowledge of the source language. Language and framework rules (for example, which calls belong to Express) live in each adapter.

## Language adapters

`analyzeProject(root)` (`src/analyzeProject.ts`) is the entry point used by the VS Code extension and the CLI:

1. List the project's files once (see [File discovery](#file-discovery)).
2. Give each file to the **first** adapter in `builtInAdapters` whose `handles(file)` returns true.
3. Run each adapter that received files (`analyze(root, files)`) and merge the IR documents (`mergeIR`). IDs contain file paths, so documents never collide.
4. If no adapter handles any file, throw `NoSupportedFilesError` ("BackLens currently analyzes: …").

An adapter implements `LanguageAdapter` from `@backlens/ir`:

```ts
interface LanguageAdapter {
  id: string;                 // also the IR `language`, e.g. "javascript"
  displayName: string;        // used in messages, e.g. "JavaScript/TypeScript"
  handles(filePath: string): boolean;
  analyze(root: string, files: string[]): Promise<IR>;
}
```

To add a language: create `src/<language>/` with an adapter that produces IR following the conventions in [packages/ir](../packages/ir/README.md), append it to `builtInAdapters`, and add fixtures and snapshots under `packages/parser/fixtures/`. The adapter owns both extraction and resolution for its language; the rest of BackLens needs no changes.

The rest of this document describes the JavaScript/TypeScript adapter (`javascriptAdapter`).

## Layout

| File | Responsibility |
|---|---|
| `src/index.ts` | Public API: `analyzeProject`, `parseProject` (JS/TS only), adapters |
| `src/analyzeProject.ts` | Adapter registry, file routing, IR merging |
| `src/cli.ts` | CLI: writes `ir.json` for a folder |
| `src/shared/projectFiles.ts` | File discovery for all adapters |
| `src/shared/gitignore.ts` | `.gitignore` matching |
| `src/javascript/parseProject.ts` | The JS/TS adapter: orchestrates the two passes |
| `src/javascript/files.ts` | Which files the JS/TS adapter handles |
| `src/javascript/extract.ts` | Pass 1: per-file extraction |
| `src/javascript/resolve.ts` | Pass 2: cross-file linking, IR output |
| `src/javascript/moduleResolver.ts` | Import specifier → project file |
| `src/javascript/knowledge.ts` | Runtime globals and framework packages |
| `src/javascript/facts.ts` | Types passed from pass 1 to pass 2 |

## File discovery

`listProjectFiles` (shared by all adapters) walks the root in sorted order, so output is identical on every OS.

- `.gitignore` files are honored: those inside the project, and those above it up to the repository root when the project is a folder of a git repository. Supported syntax: comments, `!` negation, trailing `/` (directories only), leading or inner `/` (anchored), `*`, `?`, `[...]` and `**`.
- Always skipped folders: `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.cache`, `.vscode-test`, `.svelte-kit`, `__pycache__`, `.venv`, `venv`

The JS/TS adapter then takes `.ts .tsx .mts .cts .js .jsx .mjs .cjs` files, except declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and `.min.js`.

## AST parsing

Babel parses each file with plugins chosen by extension. JSX is off for `.ts`/`.mts`/`.cts`, because `<T>value` is a type assertion there. Parsing uses `errorRecovery` and `sourceType: "unambiguous"`, so ES modules and CommonJS scripts both work. A file that still fails to parse is logged and skipped.

## Pass 1: extraction (`extract.ts`)

One Babel traversal per file records:

- **Classes** (declarations and `const X = class {}`), their `extends` and `implements` names, and **field types**. Field types come from:
  - annotations: `private repo: Repo`
  - initializers: `mailer = new Mailer()`
  - constructor parameter properties: `constructor(private repo: Repo)`
  - constructor assignments: `this.x = new X()` and `this.x = typedParam`
  - getters: `get repo(): Repo`
- **Methods**: class methods, private methods, and class-field functions (`handle = async () => {}`).
- **Functions**: every other function. Named functions always become nodes. Anonymous functions become nodes only when they make a call (or are a default export), which keeps trivial callbacks out of the graph.
- **Return types** of functions and methods: the declared type (`getRepo(): Repo`, with `Promise<T>` unwrapped for `await`), or `X` when every `return` is `new X(...)`.
- **Calls** (including `a?.b()`), each with its caller, line, receiver text (`this.repo`, `res.status()`), and a structured **target**:
  - `foo()`: Babel scope analysis decides whether `foo` is a local function, an import, or a global.
  - `recv.a.b.method()`: the receiver is split into a **base** and a **property path**. The base is `this`, `super`, a typed variable or parameter, a class (static call), an import, a global, or **another call's result** (`getRepo().find()`, `const repo = await loadRepo()`), which is analyzed the same way, recursively. A chain through a computed property is marked **opaque**.
  - `super(...)` calls.
- **Module symbols and exports**: ESM imports and exports, re-exports (`export { a } from`, `export * from`, `export * as ns from`), default exports, `export =`, and CommonJS (`require`, `module.exports = …`, `exports.x = …`).
- **Framework tags**: a receiver or callee that is imported from a framework package, typed with one of its types (`req: Request`), or created by it (`const app = express()`) is tagged with that framework. Untyped `req`/`res`/`next`/`app`/`router` receivers fall back to `express`.

## Pass 2: resolution (`resolve.ts`)

`ProjectLinker` resolves each pending call:

| Call | Resolution |
|---|---|
| Local function | Already linked in pass 1 |
| Imported function | Follows the import through re-exports and barrels to the declaring file |
| `this.method()` | Enclosing class, then its superclasses |
| `this.field.method()` | Field type → class → method, field by field along the path |
| `typedVar.method()` / `new X().m()` / `(v as X).m()` | Annotated or constructed type → class → method |
| `getRepo().find()` / `const repo = getRepo(); repo.find()` | The callee's return type → class → method (`await` unwraps `Promise<T>`) |
| `Class.staticMethod()` | The class itself |
| `ns.fn()` (`import * as ns`, `require`, default-exported objects) | The module's named export |
| `api.load()` / `api.users.list()` on a module-level object literal (local or imported) | The member function |
| `this.other()` inside an object literal's method | The sibling member |
| `helper()` destructured from a call (`const { helper } = makeHelpers()`) | A function with that unique name |
| `super.method()` / `super()` | Superclass method / constructor |
| Interface- or type-alias-typed receiver | Resolves to the implementation **when exactly one class implements it** |

Type names are resolved as written in their own file: through that file's imports, then local declarations, then a project-wide class with that unique name.

Outcomes:

- **resolved**: `to` is a function or method ID.
- **external**: the call goes into a package (`moduleName` is the package name, such as `lodash` for `lodash/debounce`), or into the JS runtime (`moduleName: "builtin"` for `console`, `JSON`, `Map`, `String`, …). Values returned by a package call (`express()`, `res.status()`) count as that package; awaited results (`await db.query()`) are data and don't.
- **unresolved**: everything else. `to` is a placeholder.

A last-resort fallback links an unresolved plain call to a function whose name is unique across the project.

## Module resolution (`moduleResolver.ts`)

- Relative specifiers, extensionless imports, `index` files.
- `.js` specifiers that point at `.ts` sources (NodeNext style).
- `paths` and `baseUrl` from the **nearest** `tsconfig.json`/`jsconfig.json` (JSON with comments). Relative `extends` is followed.
- Monorepo workspace packages: a bare import whose `node_modules` entry links back inside the project resolves to that package's source. `dist/`, `build/` and `out/` entry points in `package.json` map to `src/`.
- Anything else is an external package.

## Stable IDs

IDs don't contain line numbers, so editing code above a symbol doesn't change its ID:

| Symbol | ID |
|---|---|
| Function | `fn:<file>:<qualifiedName>`, e.g. `fn:src/app.ts:createApp` |
| Nested / object / callback | `fn:src/a.ts:outer.helper`, `fn:src/a.ts:api.fetch`, `fn:src/routes.ts:<callback:router.get>` |
| Class | `class:<file>:<Name>` |
| Method | `class:<file>:<Name>.<method>` |

Duplicates within a file get a `#2`, `#3`, … suffix. Unresolved and external targets keep the placeholder format `placeholder::<file>::<callee>::<line>`.

## Testing

- `packages/parser/fixtures/<name>/`: one small project per behaviour.
- `packages/parser/test/__snapshots__/<name>.txt`: readable snapshot of each fixture's resolved calls (also covers `examples/`).
- `packages/parser/test/parser.test.ts`: targeted assertions (IDs, syntax coverage, module resolution).
- `packages/parser/test/analyzeProject.test.ts`: file discovery (`.gitignore`) and the adapter registry.

When parser behaviour changes, run `pnpm test`, review the snapshot diffs, then accept them with `pnpm test:update`.

## Known gaps

- Only declared return types (or `return new X()`) are used: an unannotated function returning another call's result or an object literal leaves its callers' receivers unresolved.
- Interfaces with several implementations stay unresolved.
- Dynamic dispatch, computed property calls and runtime-generated APIs.
