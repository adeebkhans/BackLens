# @backlens/ir

The intermediate representation (IR) shared by BackLens analyzers and the graph store.

An analyzer (today the JavaScript/TypeScript and Python adapters in `@backlens/parser`) reads a project and emits one IR document. `@backlens/graph-store` turns it into graph nodes and edges without knowing the source language. A new language adapter only has to produce this document.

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
  warnings?: string[];   // problems to show the user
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
  - External calls set `external: true` and `moduleName`. Calls into the language runtime (`console`, `print`) use `BUILTIN_MODULE` (`"builtin"`).
- The analyzer decides framework membership and sets `framework` on calls (e.g. `"express"`). The graph store doesn't guess.

[`src/ids.ts`](src/ids.ts) builds and parses these IDs; don't assemble them by hand. `validateIR(ir)` ([`src/validate.ts`](src/validate.ts)) returns every violation of the contract; analyzer tests should expect an empty list.

Bump `IR_VERSION` whenever the shape or meaning of a field changes.

## Language adapters

`LanguageAdapter` (also in [`src/index.ts`](src/index.ts)) is the plug-in contract for analyzers:

```ts
interface LanguageInfo {
  id: string;                          // also the IR `language`
  displayName: string;
  projectMarkers: readonly string[];   // files that mark a project root
  handles(file: string): boolean;      // which files it analyzes (project-relative paths)
}

interface LanguageAdapter extends LanguageInfo {
  analyze(root: string, files: string[]): Promise<IR>;
}
```

`@backlens/parser`'s `analyzeProject` lists the project's files once (honoring `.gitignore`), gives each file to the first adapter that handles it, and merges the documents. Merged documents join their languages with `+` (e.g. `javascript+python`). To add a language, follow [Adding a language](../../docs/parser-design.md#adding-a-language).
