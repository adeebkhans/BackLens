/**
 * Worker Script- It runs in a separate Node.js process,
 *  detached from the main VS Code window.
 */

// Purpose: In a single-threaded environment like JavaScript (Node.js),
// heavy computations block the "Event Loop." If we ran this code in the main extension
// process, VS Code would completely freeze until analysis is done

import { analyzeProject } from '@backlens/parser';
import { buildGraph } from '@backlens/graph-store/dist/core-ir-processor/buildGraph';
import { saveGraphWasm } from '@backlens/graph-store/dist/persistence/saveToDB';

/**
 * Sends the final message, then closes the channel so the process ends on its own.
 * Calling process.exit() here crashes now and then on Windows, where WASM threads are still
 * running, and could cut off the message.
 */
function finish(message: object) {
  process.send?.(message, () => process.disconnect());
}

process.on('message', async (msg: any) => {
  if (msg.type !== 'start') { return; }

  const { rootPath, dbPath } = msg;

  try {
    // Send a message(s) BACK to the main process so it can update the UI progress bar.
    process.send?.({ type: 'progress', message: 'Parsing source files...', increment: 10 });
    // Runs every language adapter that supports the project's files (honoring .gitignore).
    // Throws a descriptive error when none does, which is reported to the user below.
    const ir = await analyzeProject(rootPath);

    process.send?.({ type: 'progress', message: `Found ${ir.files.length} files...`, increment: 20 });

    process.send?.({ type: 'progress', message: 'Building call graph...', increment: 20 });
    const graph = buildGraph(ir);

    process.send?.({ type: 'progress', message: 'Saving to database...', increment: 20 });

    // Use WASM-based SQLite
    await saveGraphWasm(graph, dbPath);

    finish({
      type: 'complete',
      warnings: ir.warnings,
      stats: {
        files: ir.files.length,
        functions: ir.functions.length,
        classes: ir.classes?.length || 0,
        methods: ir.methods?.length || 0,
        edges: ir.calls.length
      }
    });
  } catch (err: any) {
    console.error('Worker error:', err);
    finish({ type: 'error', error: err.message || String(err) });
  }
});

// Handle uncaught errors
process.on('uncaughtException', (err: any) => {
  console.error('Uncaught exception in worker:', err);
  process.send?.({ type: 'error', error: err.message || String(err) });
  process.exit(1);
});

process.on('unhandledRejection', (reason: any) => {
  console.error('Unhandled rejection in worker:', reason);
  process.send?.({ type: 'error', error: reason.message || String(reason) });
  process.exit(1);
});