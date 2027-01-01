import * as path from 'path';
import * as vscode from 'vscode';
import { ProjectRegistry } from '../core/ProjectRegistry';
import { ProjectDetector } from '../core/ProjectDetector';
import { AnalysisWorker } from '../core/AnalysisWorker';
import { GraphService } from '../services/GraphService';

/**
 * Analyzes a selected folder: detects if it's a project, runs analysis, registers it.
 */
export async function analyzeFolder(
  uri: vscode.Uri | undefined, // The folder user right-clicked (can be undefined if run via Command Palette)
  registry: ProjectRegistry,  // Dependency Injection: The storage service
  graphService: GraphService  // Dependency Injection: The database service
): Promise<void> {
  let folderPath = uri?.fsPath;
  let stage = 'initializing';

  // If triggered from our Sidebar TreeView (Available Workspaces list) instead of the File Explorer, 
  // 'uri' is actually a TreeItem object. We scavenge it for the underlying folder path.
  if (!folderPath && uri && typeof uri === 'object') {
    const item = uri as { data?: { path?: string; rootPath?: string }; path?: string; rootPath?: string; fsPath?: string };
    folderPath = item.fsPath || item.data?.path || item.data?.rootPath || item.path || item.rootPath;
  }

  // If User ran command via Ctrl+Shift+P (Command Palette) instead of right-click.
  // In this case, 'uri' is undefined, so we must guess the folder.
  if (!folderPath) {
    // Get all folders currently open in the VS Code workspace.
    const folders = vscode.workspace.workspaceFolders;

    // Safety Check: If no folder is open, we can't analyze anything.
    if (!folders || folders.length === 0) {
      vscode.window.showErrorMessage('No workspace folder selected');
      return;
    }
    // Default to the first open folder.
    folderPath = folders[0].uri.fsPath;
  }

  try {
    let projectName = '';
    let projectRoot = '';
    let result: any = null;

    // UI FEEDBACK (Show progress while analyzing)
    // 'withProgress' creates a notification in the bottom-right corner.
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Analyzing project...'
      },
      async (progress) => {
        stage = 'detecting project root';
        progress.report({ increment: 0, message: 'Detecting project root...' });

        // Find project root
        let detectedRoot = ProjectDetector.findNearestRoot(folderPath!);
        if (!detectedRoot) {
          const detectedRoots = ProjectDetector.detectRoots(folderPath!);
          if (detectedRoots.length === 1) {
            detectedRoot = detectedRoots[0];
          } else if (detectedRoots.length > 1) {
            const picked = await vscode.window.showQuickPick(
              detectedRoots.map((root) => ({
                label: root.name,
                description: root.path,
                detail: `Type: ${root.type} - Marker: ${root.marker}`,
                root
              })),
              { placeHolder: 'Select a project to analyze' }
            );
            if (!picked) {
              return;
            }
            detectedRoot = picked.root;
          } else {
            // No project file (e.g. a folder of scripts): analyze the folder itself.
            // The analysis reports an error if it has no supported source files.
            detectedRoot = { path: folderPath!, name: path.basename(folderPath!), type: '', marker: '' };
          }
        }

        projectRoot = detectedRoot.path; // e.g., "c:\projects\my-app"
        projectName = detectedRoot.name; // e.g., "my-app"

        stage = 'running worker analysis';
        progress.report({ increment: 20, message: 'Running analysis...' });

        // Generate database path in VS Code's global storage area
        const dbPath = registry.generateDbPath(projectRoot);

        // Run analysis in worker
        const worker = new AnalysisWorker();
        // We pass 'progress' down so the worker can update the bar (e.g. "Parsed 50/100 files").
        result = await worker.analyze(projectRoot, dbPath, progress);

        if (!result.success) {
          vscode.window.showErrorMessage(`Analysis failed: ${result.error}`);
          return;
        }
        for (const warning of result.warnings ?? []) {
          vscode.window.showWarningMessage(`BackLens: ${warning}`);
        }

        stage = 'registering project';
        progress.report({ increment: 70, message: 'Registering project...' });

        // Register in registry (Save metadata to 'projectRegistry')
        // Next time user opens VS Code, we'll remember this project exists.
        registry.registerProject({
          name: projectName,
          rootPath: projectRoot,
          dbPath: result.dbPath!,
          lastAnalyzed: Date.now()
        });

        stage = 'loading graph service';
        progress.report({ increment: 10, message: 'Loading into graph service...' });

        // Load into GraphService
        await graphService.loadProject({
          name: projectName,
          rootPath: projectRoot,
          dbPath: result.dbPath!,
          lastAnalyzed: Date.now(),
          lastUsed: Date.now()
        });

        progress.report({ increment: 100 });
      }
    );

    // Show message AFTER progress completes and Wait for user to click "View Graph"
    if (result && result.success) {
      const selection = await vscode.window.showInformationMessage(
        `✓ Project "${projectName}" analyzed successfully`,
        'View Graph'
      );

      // If they clicked the button, run the command
      if (selection === 'View Graph') {
        vscode.commands.executeCommand('backlens.showGraph');
      }
    }
  } catch (error: any) {
    const rawMessage = error?.message ?? String(error);
    const stackTop = typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 4).join(' | ') : undefined;
    const details = stackTop ? ` [${stage}] ${stackTop}` : ` [${stage}]`;
    vscode.window.showErrorMessage(`Error analyzing folder: ${rawMessage}${details}`);
  }
}