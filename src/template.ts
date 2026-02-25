/**
 * Intent: provide shared template expansion helpers for file-scoped execution flows.
 * Purpose: builds `TemplateVars`, renders `{token}` placeholders, and derives `AI_FILE_*` process env overlays.
 * Mappings: `buildTemplateVars(filePath,cwd)` -> `TemplateVars`; `renderTemplate(template,vars)` -> string; `renderCommandTemplate(template,values)` -> shell-escaped command string; `buildProcessEnv(source,vars)` -> `ProcessEnv` with `AI_FILE_PATH/RELPATH/DIR/NAME/STEM/EXT`; dependencies: `node:path` (`parse`, `relative`) and `shellEscape`.
 * Side effects: none (pure string/object transformations only).
 */
import path from "node:path";

export interface TemplateVars {
  path: string;
  relpath: string;
  dir: string;
  name: string;
  stem: string;
  ext: string;
}

export function buildTemplateVars(filePath: string, cwd: string): TemplateVars {
  const parsed = path.parse(filePath);
  return {
    path: filePath,
    relpath: path.relative(cwd, filePath) || parsed.base,
    dir: parsed.dir,
    name: parsed.base,
    stem: parsed.name,
    ext: parsed.ext
  };
}

export function renderTemplate(template: string, vars: TemplateVars): string {
  return template.replace(/\{(\w+)\}/g, (full, token: keyof TemplateVars) => {
    return token in vars ? vars[token] : full;
  });
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export function renderCommandTemplate(
  template: string,
  values: object
): string {
  const normalizedValues = values as Record<string, unknown>;
  return template.replace(/\{([a-z0-9_]+)\}/gi, (full, rawToken: string) => {
    const token = rawToken.toLowerCase();
    const value = normalizedValues[token];
    if (typeof value !== "string") {
      return full;
    }
    return shellEscape(value);
  });
}

export function buildProcessEnv(
  source: NodeJS.ProcessEnv,
  vars: TemplateVars
): NodeJS.ProcessEnv {
  return {
    ...source,
    AI_FILE_PATH: vars.path,
    AI_FILE_RELPATH: vars.relpath,
    AI_FILE_DIR: vars.dir,
    AI_FILE_NAME: vars.name,
    AI_FILE_STEM: vars.stem,
    AI_FILE_EXT: vars.ext
  };
}
