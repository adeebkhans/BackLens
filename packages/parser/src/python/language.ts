import path from "path";
import type { LanguageInfo } from "@backlens/ir";

export const pythonLanguage = {
  id: "python",
  displayName: "Python",
  projectMarkers: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"],
  handles(file) {
    const ext = path.extname(file).toLowerCase();
    return ext === ".py" || ext === ".pyw"; // `.pyi` stubs have no bodies
  },
} as const satisfies LanguageInfo;
