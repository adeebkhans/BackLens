# @backlens/ir

The intermediate representation (IR) shared by BackLens analyzers and the graph store.

An analyzer (today `@backlens/parser` for JavaScript/TypeScript) reads a project and emits one IR document. `@backlens/graph-store` turns it into graph nodes and edges without knowing the source language. A new language adapter only has to produce this document.

## Shape

```ts
type IR = {
  version?: number;      // IR_VERSION of the producer (2); absent in older documents
  language?: string;     // "javascript" covers TypeScript too
  files: string[];       // project-relative, forward slashes
  functions: IRFunction[];
  classes?: IRClass[];   // `extends` holds the resolved superclass ID
  methods?: IRMethod[];
  calls: IRCall[];
  sourceRoot?: string;   // absolute project root
};
```

Field-level documentation is in [`src/index.ts`](src/index.ts).

## Conventions

- **IDs are stable**: they contain no line numbers.
  - `fn:<file>:<qualifiedName>`
  - `class:<file>:<Name>`
  - `class:<file>:<Name>.<method>`
- A call outside any function has `from: "<file>:TOPLEVEL"`.
- Unresolved and external calls point at `placeholder::<file>::<callee>::<line>`.
  - External calls set `external: true` and `moduleName`. JS runtime globals use `moduleName: "builtin"`.
- The analyzer decides framework membership and sets `framework` on calls (e.g. `"express"`). The graph store doesn't guess.

Bump `IR_VERSION` whenever the shape or meaning of a field changes.

## Language adapters

`LanguageAdapter` (also in [`src/index.ts`](src/index.ts)) is the plug-in contract for analyzers:

```ts
interface LanguageAdapter {
  id: string;                          // also the IR `language`
  displayName: string;
  handles(filePath: string): boolean;  // which files it analyzes
  analyze(root: string, files: string[]): Promise<IR>;
}
```

`@backlens/parser`'s `analyzeProject` lists the project's files once (honoring `.gitignore`), gives each file to the first adapter that handles it, and merges the documents. Merged documents join their languages with `+` (e.g. `javascript+python`). See [docs/parser-design.md](../../docs/parser-design.md#language-adapters).
