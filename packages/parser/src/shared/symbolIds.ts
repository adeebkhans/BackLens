import { classId, functionId, methodId } from "@backlens/ir";

/** Hands out the IDs of one file's symbols, adding `#2`, `#3`, ... when a name repeats. */
export class SymbolIds {
  private readonly used = new Set<string>();

  constructor(private readonly file: string) {}

  /** `scope` is the qualified name of the enclosing symbol, "" at the top level. */
  function(scope: string, name: string): { id: string; qualifiedName: string } {
    return this.qualified(functionId, scope, name);
  }

  class(scope: string, name: string): { id: string; qualifiedName: string } {
    return this.qualified(classId, scope, name);
  }

  method(ownerId: string, name: string): string {
    return this.unique(methodId(ownerId, name));
  }

  private qualified(build: (file: string, qualifiedName: string) => string, scope: string, name: string) {
    const id = this.unique(build(this.file, scope ? `${scope}.${name}` : name));
    return { id, qualifiedName: id.slice(build(this.file, "").length) };
  }

  private unique(base: string): string {
    let id = base;
    for (let n = 2; this.used.has(id); n++) id = `${base}#${n}`;
    this.used.add(id);
    return id;
  }
}
