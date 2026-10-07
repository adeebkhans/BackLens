# Parser Design

How `packages/parser` turns a JavaScript/TypeScript project into BackLens IR, and what it can and can't resolve.

## Where the parser sits

```
source files ──► packages/parser ──► IR (packages/ir) ──► packages/graph-store ──► SQLite ──► UI
```

The parser is the JavaScript/TypeScript analyzer. Its only output is an IR document, defined in `packages/ir/src/index.ts`. The graph store turns IR into nodes and edges and has no knowledge of the source language. Language and framework rules (for example, which calls belong to Express) live in the analyzer.

## Layout

| File | Responsibility |
|---|---|
| `src/index.ts` | Public API: `parseProject(rootPath)` |
| `src/cli.ts` | CLI: writes `ir.json` for a folder |
| `src/javascript/parseProject.ts` | Orchestrates the two passes |
| `src/javascript/files.ts` | File discovery |
| `src/javascript/extract.ts` | Pass 1: per-file extraction |
| `src/javascript/resolve.ts` | Pass 2: cross-file linking, IR output |
| `src/javascript/moduleResolver.ts` | Import specifier → project file |
| `src/javascript/knowledge.ts` | Runtime globals and framework packages |
| `src/javascript/facts.ts` | Types passed from pass 1 to pass 2 |

## File discovery

`collectSourceFiles` walks the root in sorted order, so output is identical on every OS.

- Extensions: `.ts .tsx .mts .cts .js .jsx .mjs .cjs`
- Skipped folders: `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.cache`, `.vscode-test`, `.svelte-kit`
- Skipped files: declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and `.min.js`

## AST parsing

Babel parses each file with plugins chosen by extension. JSX is off for `.ts`/`.mts`/`.cts`, because `<T>value` is a type assertion there. Parsing uses `errorRecovery` and `sourceType: "unambiguous"`, so ES modules and CommonJS scripts both work. A file that still fails to parse is logged and skipped.

## Pass 1: extraction (`extract.ts`)

One Babel traversal per file records:

- **Classes** (declarations and `const X = class {}`), their `extends` and `implements` names, and **field types**. Field types come from:
  - annotations: `private repo: Repo`
  - initializers: `mailer = new Mailer()`
  - constructor parameter properties: `constructor(private repo: Repo)`
  - constructor assignments: `this.x = new X()` and `this.x = typedParam`
- **Methods**: class methods, private methods, and class-field functions (`handle = async () => {}`).
- **Functions**: every other function. Named functions always become nodes. Anonymous functions become nodes only when they make a call (or are a default export), which keeps trivial callbacks out of the graph.
- **Calls** (including `a?.b()`), each with its caller, line, receiver text (`this.repo`, `res.status()`), and a structured **target**:
  - `foo()`: Babel scope analysis decides whether `foo` is a local function, an import, or a global.
  - `recv.a.b.method()`: the receiver is split into a **base** and a **property path**. The base is `this`, `super`, a typed variable or parameter, a class (static call), an import, or a global. A chain through a call result or computed property is marked **opaque**, because its type can't be known statically.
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
- **external**: the call goes into a package (`moduleName` is the package name, such as `lodash` for `lodash/debounce`), or into the JS runtime (`moduleName: "builtin"` for `console`, `JSON`, `Map`, `String`, …). Values created by a package call (`express()`, `axios.create()`) count as that package. Awaited results don't count.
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

When parser behaviour changes, run `pnpm test`, review the snapshot diffs, then accept them with `pnpm test:update`.

## Known gaps

- No type inference. Return types of calls are unknown, so `getRepo().find()` and `const api = getApi(); api.x()` stay unresolved. Using declared return types (`getApi(): Api`) is the natural next step.
- Interfaces with several implementations stay unresolved.
- Dynamic dispatch, computed property calls and runtime-generated APIs.
- Generated or minified files that aren't in an ignored folder are still parsed. `.gitignore` isn't read yet.
