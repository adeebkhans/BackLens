import type { IR, IRCall } from "@backlens/ir";
import { Graph, GraphNode, GraphEdge, FunctionNode, FileNode, ExternalNode, PlaceholderNode, ClassNode, MethodNode } from "./types";

// -- IR types (input) --
// The IR is defined in @backlens/ir, shared with the analyzers that produce it.
export type { IR, IRCall, IRClass, IRFunction, IRMethod } from "@backlens/ir";

// --- Build a graph from IR ---

/**
 * Build a Graph from the given IR.
 * Language and framework knowledge stays in the analyzers: this function only
 * maps IR facts (including each call's `framework` tag) onto nodes and edges.
 */
export function buildGraph(ir: IR): Graph {
    const nodes: Map<string, GraphNode> = new Map(); // id -> node
    const edges: Map<string, GraphEdge> = new Map(); // "from::to::type" -> edge

    // --- helpers ---
    const addNode = (n: GraphNode) => {
        if (!nodes.has(n.id)) nodes.set(n.id, n);
        return nodes.get(n.id)!;
    };

    const addEdge = (e: GraphEdge) => {
        const key = `${e.from}::${e.to}::${e.type}`;
        if (!edges.has(key)) edges.set(key, e);
    };

    // Ensures a file node exists and returns its id
    const ensureFile = (file: string) => {
        const id = `file:${file}`;
        addNode({ id, type: "file", label: file, meta: { path: file } } as FileNode);
        return id;
    };

    // 1) Create File Nodes
    for (const file of ir.files) ensureFile(file);

    // 2) Create Class Nodes, contained in their file
    for (const cls of ir.classes ?? []) {
        const node: ClassNode = {
            id: cls.id,
            type: "class",
            label: cls.name,
            meta: {
                file: cls.file,
                name: cls.name,
                start: cls.start,
                end: cls.end,
                ...(cls.extends ? { extends: cls.extends } : {})
            }
        };
        addNode(node);
        addEdge({ from: ensureFile(cls.file), to: cls.id, type: "contains" });
    }

    // 3) Create Method Nodes, contained in their class
    for (const method of ir.methods ?? []) {
        const node: MethodNode = {
            id: method.id,
            type: "method",
            label: `${method.className}.${method.name}`,
            meta: {
                file: method.file,
                className: method.className,
                methodName: method.name,
                start: method.start,
                end: method.end
            }
        };
        addNode(node);
        if (nodes.has(method.classId)) {
            addEdge({ from: method.classId, to: method.id, type: "contains" });
        }
    }

    // 4) Create Function nodes and containment edges
    for (const fn of ir.functions) {
        const node: FunctionNode = {
            id: fn.id, // Use the stable ID from the parser
            type: "function",
            // Anonymous functions are labelled by their qualified name, e.g. "<callback:router.get>"
            label: fn.name ?? fn.qualifiedName ?? fn.id,
            meta: {
                file: fn.file, // path to file
                name: fn.name,
                start: fn.start,
                end: fn.end
            }
        };
        addNode(node);
        addEdge({ from: ensureFile(fn.file), to: node.id, type: "contains" });
    }

    // 5) Process all IR call edges and create final edges + external / placeholder nodes
    for (const call of ir.calls) {
        // --- Determine Caller ('from') Node ---
        // call.from may be file:TOPLEVEL or a function/method/class id
        let fromNodeId = call.from;
        if (call.from.endsWith(":TOPLEVEL")) {
            // Code outside any function: the caller is the File Node itself
            fromNodeId = ensureFile(call.from.replace(/:TOPLEVEL$/, ""));
        } else if (!nodes.has(fromNodeId)) {
            // Fallback: If the IR is corrupt and a function is missing, create a placeholder node
            addNode({
                id: fromNodeId,
                type: "placeholder",
                label: fromNodeId,
                meta: { placeholderId: fromNodeId, calleeName: null, file: "unknown" }
            } as PlaceholderNode);
        }

        const callType: "call" | "method_call" = call.type === "method_call" ? "method_call" : "call";
        const isFrameworkCall = !!call.framework;
        const edgeMeta = callEdgeMeta(call);

        if (call.resolved && !call.external) {
            // Case A: Call is resolved to an internal function/method
            const to = call.to;
            // fallback: ensure destination exists; if not, create placeholder function
            if (!nodes.has(to)) {
                addNode({
                    id: to,
                    type: "placeholder",
                    label: to,
                    meta: { placeholderId: to, calleeName: null, file: "unknown" }
                } as PlaceholderNode);
            }
            addEdge({ from: fromNodeId, to, type: callType, meta: { ...edgeMeta, resolved: true } });
        } else if (call.external && call.moduleName) {
            // Case B: Call targets an external module (e.g., jwt.verify(), bcrypt.hash())
            // A placeholder node keeps method-level granularity while tagging module info
            const placeholderId = call.to;
            if (!nodes.has(placeholderId)) {
                const meta: Record<string, any> = placeholderMeta(call);
                meta.external = true;
                meta.moduleName = call.moduleName;
                meta.isFramework = isFrameworkCall;
                addNode({
                    id: placeholderId,
                    type: "placeholder",
                    label: callLabel(call),
                    meta
                } as PlaceholderNode);
            }
            addEdge({ from: fromNodeId, to: placeholderId, type: callType, meta: { ...edgeMeta, external: true, moduleName: call.moduleName } });

            // Also ensure the external module node exists (for module-level queries)
            const extId = `external:${call.moduleName}`;
            if (!nodes.has(extId)) {
                const extNode: ExternalNode = {
                    id: extId,
                    type: "external",
                    label: call.moduleName,
                    meta: { moduleName: call.moduleName, isFramework: isFrameworkCall }
                };
                addNode(extNode);
            }
        } else {
            // Case C: Unresolved internal placeholder (Function -> Placeholder Node)
            const placeholderId = call.to;
            if (!nodes.has(placeholderId)) {
                const meta: Record<string, any> = placeholderMeta(call);
                if (isFrameworkCall) meta.isFramework = true;
                addNode({
                    id: placeholderId,
                    type: "placeholder",
                    label: callLabel(call),
                    meta
                } as PlaceholderNode);
            }
            addEdge({ from: fromNodeId, to: placeholderId, type: callType, meta: { ...edgeMeta, resolved: false } });
        }
    }

    // --- Final Output ---

    // convert maps to arrays and preserve sourceRoot for path rehydration
    const graph: Graph = {
        nodes: Array.from(nodes.values()),
        edges: Array.from(edges.values()),
        sourceRoot: ir.sourceRoot
    };

    return graph;
}

// Edge metadata shared by every call edge
function callEdgeMeta(call: IRCall): Record<string, any> {
    const meta: Record<string, any> = { calleeName: call.calleeName ?? null };
    if (call.receiver) meta.receiver = call.receiver;
    if (call.method) meta.method = call.method;
    if (call.line) meta.line = call.line;
    if (call.framework) {
        meta.isFramework = true;
        meta.framework = call.framework;
    }
    return meta;
}

// Decode the placeholder ID structure: placeholder::<file>::<callee>::<line>
function placeholderMeta(call: IRCall): Record<string, any> {
    const meta: Record<string, any> = { placeholderId: call.to };
    const parts = call.to.split("::");
    if (parts.length >= 4) {
        meta.file = parts[1];
        meta.calleeName = parts[2];
        meta.line = Number(parts[3]) || undefined;
    }
    if (call.receiver) meta.receiver = call.receiver;
    if (call.method) meta.method = call.method;
    if (call.framework) meta.framework = call.framework;
    return meta;
}

// Display label: receiver.method() for method calls, callee() otherwise
function callLabel(call: IRCall): string {
    if (call.receiver && call.method) return `${call.receiver}.${call.method}()`;
    const parts = call.to.split("::");
    return parts.length >= 4 ? `${parts[2]}()` : call.to;
}
