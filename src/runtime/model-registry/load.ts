import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelRegistry } from "./types.ts";
import { ModelRegistryError, parseModelRegistry } from "./validate.ts";

export interface LoadModelRegistryOptions {
  /** Explicit registry path; overrides the XDG/home default. */
  path?: string;
  /** Environment used for the default path; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory for the default path; defaults to `os.homedir()`. */
  home?: string;
}

/**
 * The default registry path: `$XDG_CONFIG_HOME/anon/models.json` when
 * `XDG_CONFIG_HOME` is non-empty, otherwise `~/.config/anon/models.json`.
 */
export function modelRegistryPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const configHome =
    xdg !== undefined && xdg.trim().length > 0
      ? xdg
      : join(home, ".config");
  return join(configHome, "anon", "models.json");
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = error.code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load and validate the model registry. A missing file yields an empty
 * registry (anon ships no scores, 0004); an unreadable file or invalid
 * JSON throws a {@link ModelRegistryError} naming the path, and
 * schema-invalid content propagates the parse issues.
 */
export async function loadModelRegistry(
  options: LoadModelRegistryOptions = {},
): Promise<ModelRegistry> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const path = options.path ?? modelRegistryPath(env, home);

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { models: [] };
    }
    throw new ModelRegistryError([
      `could not read model registry at ${path}: ${errorDetail(error)}`,
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ModelRegistryError([
      `invalid JSON in model registry at ${path}: ${errorDetail(error)}`,
    ]);
  }

  return parseModelRegistry(parsed);
}

/**
 * Validate then atomically write the registry (tmp file + rename in the
 * same directory). The registry holds no secrets; mode 0644 is forced
 * for consistency with other anon config writes.
 */
export async function saveModelRegistry(
  path: string,
  registry: ModelRegistry,
): Promise<ModelRegistry> {
  const validated = parseModelRegistry(registry);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o644,
  });
  await rename(temporary, path);
  await chmod(path, 0o644);
  return validated;
}
