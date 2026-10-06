import type { IDatabase, IStatement, IRunResult } from "./IDatabase";

// sql.js types (dynamic import)
type SqlJsDatabase = any;
type SqlJsStatement = any;

/**
 * Node's require, hidden from webpack (it must load files copied next to the bundle at runtime).
 * Falls back to createRequire where `require` isn't in scope (ESM loaders such as test runners).
 */
async function runtimeRequire(): Promise<NodeJS.Require> {
    try {
        return eval('require');
    } catch {
        const { createRequire } = await import('module');
        return createRequire(__filename);
    }
}

/** Path of a file from the installed sql.js package, or null when it isn't installed (e.g. in the VSIX). */
function installedSqlJsFile(nodeRequire: NodeJS.Require, file: string): string | null {
    try {
        return nodeRequire.resolve(`sql.js/dist/${file}`);
    } catch {
        return null;
    }
}

/**
 * Wrapper around sql.js Statement to match IStatement interface.
 * sql.js uses a different API than better-sqlite3, so we adapt it here.
 * sql.js requires manual  memory management (freeing statements), which we handle in this wrapper.
 * We also normalize parameter binding to support both positional and named parameters.
 */
class WasmStatement implements IStatement {
    private db: SqlJsDatabase;
    private sql: string;

    constructor(db: SqlJsDatabase, sql: string) {
        this.db = db;
        this.sql = sql;
    }

    run(...params: any[]): IRunResult {
        // Handle named parameters (objects) vs positional parameters
        const bindParams = this.normalizeParams(params);

        const stmt = this.db.prepare(this.sql);
        stmt.bind(bindParams);
        stmt.step(); // Execute the query
        stmt.free(); // CRITICAL: Free WASM memory immediately

        // sql.js doesn't return changes/lastInsertRowid directly from run
        // We need to query for it
        const changesResult = this.db.exec("SELECT changes() as changes, last_insert_rowid() as lastId");
        const changes = changesResult.length > 0 ? changesResult[0].values[0][0] : 0;
        const lastId = changesResult.length > 0 ? changesResult[0].values[0][1] : 0;

        return {
            changes: changes as number,
            lastInsertRowid: lastId as number
        };
    }

    get(...params: any[]): any {
        const bindParams = this.normalizeParams(params);
        const stmt = this.db.prepare(this.sql);
        stmt.bind(bindParams);

        // Execute and get first row
        if (stmt.step()) {
            const row = stmt.getAsObject(); // Convert internal C-struct to JS Object
            stmt.free();
            return row;
        }
        stmt.free();
        return undefined;
    }

    all(...params: any[]): any[] {
        const bindParams = this.normalizeParams(params);
        const results: any[] = [];
        const stmt = this.db.prepare(this.sql);
        stmt.bind(bindParams);
        // Execute and get all rows
        while (stmt.step()) {
            results.push(stmt.getAsObject());
        }
        stmt.free();
        return results;
    }

    /**
     * Normalize parameters to sql.js format.
     * Handles both positional (array) and named (object) parameters.
     * sql.js bind() expects named params with : prefix (e.g., {":id": value})
     */
    private normalizeParams(params: any[]): any {
        if (params.length === 0) return [];

        // If first param is an object with keys (named params), convert to sql.js format
        if (params.length === 1 && typeof params[0] === 'object' && params[0] !== null && !Array.isArray(params[0])) {
            const obj = params[0];
            const sqlJsParams: Record<string, any> = {};

            // sql.js bind() expects parameter names with : prefix
            for (const [key, value] of Object.entries(obj)) {
                sqlJsParams[`:${key}`] = value;
            }
            return sqlJsParams;
        }

        // Positional parameters - return as array
        return params;
    }
}

// Interface for options when creating WasmSqliteAdapter
export interface WasmSqliteOptions {
    wasmBinary?: ArrayBuffer;
    wasmPath?: string;
}

/**
 * WASM-based SQLite adapter using sql.js.
 * This adapter is portable and doesn't require native compilation,
 * making it ideal for cross-platform VS Code extensions.
 */
export class WasmSqliteAdapter implements IDatabase {
    private db: SqlJsDatabase;
    private filePath: string;
    private fs: typeof import('fs') | null = null;
    private dirty: boolean = false;

    private constructor(db: SqlJsDatabase, filePath: string, fs: typeof import('fs') | null) {
        this.db = db;
        this.filePath = filePath;
        this.fs = fs;
    }

    /**
     * Create a new WasmSqliteAdapter instance.
     * This is async because sql.js needs to be dynamically imported and initialized.
     */
    static async create(filePath: string, options: WasmSqliteOptions = {}): Promise<WasmSqliteAdapter> {
        // Try to load fs for Node.js environments first
        let fs: typeof import('fs') | null = null;
        let pathModule: typeof import('path') | null = null;
        let buffer: Uint8Array | undefined;

        try {
            fs = await import('fs');
            pathModule = await import('path');

            // Ensure directory exists
            const dir = pathModule.dirname(filePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }

            // Load existing database if it exists
            if (fs.existsSync(filePath)) {
                buffer = fs.readFileSync(filePath);
            }
        } catch { 
            fs = null;
        }

        let initSqlJs: any;

        // Load the sql.js JS loader from copied extension assets at runtime.
        // This avoids bundling sql.js into a webpack chunk that is fragile in VS Code workers.
        if (fs && pathModule) {
            const nodeRequire = await runtimeRequire();
            const possibleLoaderPaths = [
                pathModule.join(__dirname, 'sql-wasm.js'),
                pathModule.join(__dirname, '..', 'sql-wasm.js'),
                pathModule.join(__dirname, '..', '..', 'dist', 'sql-wasm.js'),
                // Outside the extension bundle (CLI, tests): the installed sql.js package
                installedSqlJsFile(nodeRequire, 'sql-wasm.js'),
            ].filter((p): p is string => !!p);

            for (const loaderPath of possibleLoaderPaths) {
                if (fs.existsSync(loaderPath)) {
                    const loaderModule = nodeRequire(loaderPath);
                    // sql-wasm.js can be exposed as either a callable CommonJS export
                    // or a default-exported factory depending on how it is packaged.
                    initSqlJs =
                        typeof loaderModule === 'function'
                            ? loaderModule
                            : loaderModule?.default;
                    break;
                }
            }
        }

        if (typeof initSqlJs !== 'function') {
            throw new Error('Could not load sql-wasm.js factory function');
        }

        // Initialize sql.js with WASM binary from copied assets or provided options
        let SQL: any;
        let wasmBinary: ArrayBuffer | undefined = options.wasmBinary;

        // First try: Use provided wasmBinary or wasmPath
        if (!wasmBinary && options.wasmPath && fs && pathModule) {
            if (fs.existsSync(options.wasmPath)) {
                const wasmBuffer = fs.readFileSync(options.wasmPath);
                wasmBinary = wasmBuffer.buffer.slice(wasmBuffer.byteOffset, wasmBuffer.byteOffset + wasmBuffer.byteLength);
            }
        }

        // Otherwise: Look for sql-wasm.wasm in node_modules or common locations 
        if (!wasmBinary && fs && pathModule) {
            try {
                const possibleWasmPaths = [
                    pathModule.join(__dirname, 'sql-wasm.wasm'),
                    pathModule.join(__dirname, '..', 'sql-wasm.wasm'),
                    pathModule.join(__dirname, '..', '..', 'dist', 'sql-wasm.wasm'),
                    installedSqlJsFile(await runtimeRequire(), 'sql-wasm.wasm'),
                ].filter((p): p is string => !!p);

                for (const wasmPath of possibleWasmPaths) {
                    if (fs.existsSync(wasmPath)) {
                        const wasmBuffer = fs.readFileSync(wasmPath);
                        wasmBinary = wasmBuffer.buffer.slice(wasmBuffer.byteOffset, wasmBuffer.byteOffset + wasmBuffer.byteLength); // Node js buffer to JS Array buffer
                        break;
                    }
                }
            } catch (err) {
                // Fallback: Check common locations
                const possiblePaths = [
                    pathModule.join(__dirname, 'sql-wasm.wasm'),
                    pathModule.join(__dirname, '..', 'sql-wasm.wasm'),
                    pathModule.join(__dirname, '..', '..', 'dist', 'sql-wasm.wasm'),
                ];

                for (const p of possiblePaths) {
                    if (fs.existsSync(p)) {
                        const wasmBuffer = fs.readFileSync(p);
                        wasmBinary = wasmBuffer.buffer.slice(wasmBuffer.byteOffset, wasmBuffer.byteOffset + wasmBuffer.byteLength);
                        break;
                    }
                }
            }
        }

        // Initialize with WASM binary
        if (wasmBinary) {
            // Boots the SQLite engine using the binary data found. This is the moment the database engine starts running in memory
            SQL = await initSqlJs({ wasmBinary });
        } else {
            throw new Error('Could not locate sql-wasm.wasm file');
        }

        const db = new SQL.Database(buffer);
        const adapter = new WasmSqliteAdapter(db, filePath, fs);
        adapter.ensureSchema();

        return adapter;
    }

    private ensureSchema(): void {
        this.db.run(`
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        label TEXT,
        meta TEXT
      );
    `);

        this.db.run(`
      CREATE TABLE IF NOT EXISTS edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        type TEXT NOT NULL,
        meta TEXT,
        UNIQUE(from_id, to_id, type)
      );
    `);

        this.db.run(`CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);`);
        this.db.run(`CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_id);`);
        this.db.run(`CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);`);

        this.save(); // CRITICAL: Save immediately after creating tables
    }

    prepare(sql: string): IStatement {
        return new WasmStatement(this.db, sql);
    }

    exec(sql: string): void {
        this.db.run(sql);
        this.dirty = true; // Mark as "needs saving"
        this.save(); // Save immediately after execution
    }

    close(): void {
        this.save();
        this.db.close();
    }

    /**
     * Save the in-memory database to disk (if fs is available).
     * sql.js operates in-memory, so we need to manually persist changes.
     */
    save(): void {
        if (this.fs && this.filePath) {
            try {
                const data = this.db.export();
                this.fs.writeFileSync(this.filePath, Buffer.from(data));
                this.dirty = false;
            } catch (err) {
                console.error('Failed to save database:', err);
            }
        }
    }

    /**
     * Destructive reset - drops and recreates tables.
     */
    resetSchema(): void {
        this.db.run(`DROP TABLE IF EXISTS edges;`);
        this.db.run(`DROP TABLE IF EXISTS nodes;`);
        this.ensureSchema();
    }

    /**
     * Get the raw database data as a Uint8Array.
     * Useful for transferring the database.
     */
    export(): Uint8Array {
        return this.db.export();
    }
}

/**
 * Factory function to create a WasmSqliteAdapter.
 * Returns a Promise because initialization is async.
 */
export async function createWasmSqliteAdapter(dbPath: string, options: WasmSqliteOptions = {}): Promise<IDatabase> {
    return WasmSqliteAdapter.create(dbPath, options);
}
