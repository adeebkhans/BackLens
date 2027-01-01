import * as fs from 'fs';
import * as path from 'path';
// Only the language list (not '@backlens/parser', which would bundle every analyzer into the extension host)
import { languages } from '@backlens/parser/dist/languages';

/**
 * Defines the structure of a detected project root
 */
export interface DetectedRoot {
  path: string;
  name: string;
  type: string; // display name of the language the marker belongs to
  marker: string;
}

/** Marker file name -> language display name, for every language BackLens can analyze */
const MARKERS = new Map<string, string>(
  languages.flatMap((language) => language.projectMarkers.map((marker) => [marker, language.displayName] as const))
);

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'target'
]);

/**
 * Scans workspace folders to detect project roots.
 */
export class ProjectDetector {
  /**
   * Find all project roots within a directory (non-recursive for top-level,
   * then one level deep for monorepo detection).
   */
  static detectRoots(workspacePath: string, maxDepth = 2): DetectedRoot[] {
    const roots: DetectedRoot[] = [];
    // Start the recursive scan. Results are pushed into the 'roots' array
    this.scanDir(workspacePath, roots, 0, maxDepth);
    return roots;
  }

  private static scanDir(dir: string, results: DetectedRoot[], depth: number, maxDepth: number): void {
    if (depth > maxDepth) {
      return;
    }

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      // Check for marker files at this level
      for (const entry of entries) {
        const type = entry.isFile() ? MARKERS.get(entry.name) : undefined;
        if (type) {
          results.push({
            path: dir,
            name: path.basename(dir),
            type,
            marker: entry.name
          });
          return;
        }
      }

      // Recurse into subdirectories
      for (const entry of entries) {
        if (entry.isDirectory() && !IGNORE_DIRS.has(entry.name)) {
          this.scanDir(path.join(dir, entry.name), results, depth + 1, maxDepth);
        }
      }
    } catch {
      // Ignore permission errors
    }
  }

  /**
   * Walk up from a path to find the nearest project root.
   * 
   * Logic: If user clicked 'src/components', we want the parent 'my-app' (where package.json is)
   * If we analyze just 'components', imports like "src/utils" will break
   *
   * The search ends at the repository root, so a marker above the repository
   * (e.g. a package.json in the home folder) is never picked up.
   */
  static findNearestRoot(startPath: string): DetectedRoot | null {
    let current = path.normalize(startPath);
    const root = path.parse(current).root; // Get the hard drive root

    // Keep going up until we hit the top of the drive
    while (current !== root) {
      for (const [marker, type] of MARKERS) {
        if (fs.existsSync(path.join(current, marker))) {
          return {
            path: current,
            name: path.basename(current),
            type,
            marker
          };
        }
      }
      if (fs.existsSync(path.join(current, '.git'))) {
        return null;
      }
      current = path.dirname(current);
    }
    return null;
  }
}