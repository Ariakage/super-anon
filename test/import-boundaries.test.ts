import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * Enforces the import boundaries of 0013: reads every source file under
 * src/ (and integrations/magpie/) and fails when an import crosses a line.
 *
 * Zones are the top-level directories of src/. Files directly under src/
 * form the "entry" zone: the `anon` entry point may hand `serve` to
 * src/server/ and other commands to src/cli/, through the client. A new
 * directory under src/ is its own zone by default (self-only); add it to
 * ALLOWED when it appears, following 0013.
 */
const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");
const MAGPIE = join(ROOT, "integrations", "magpie");

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  protocol: ["protocol"],
  prompts: ["protocol", "prompts"],
  runtime: ["protocol", "prompts", "runtime"],
  server: ["protocol", "runtime", "server"],
  client: ["protocol", "client"],
  cli: ["client", "protocol", "cli"],
  tui: ["client", "protocol", "tui"],
  web: ["client", "protocol", "web"],
  channels: ["client", "protocol", "channels"],
  entry: ["entry", "server", "cli", "tui", "channels", "client", "protocol"],
  magpie: [],
};

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cts"];

function zoneOf(absolutePath: string): string {
  const magpieRel = relative(MAGPIE, absolutePath);
  if (!magpieRel.startsWith("..") && !magpieRel.startsWith(sep)) {
    return "magpie";
  }
  const rel = relative(SRC, absolutePath);
  if (rel.startsWith("..") || rel.startsWith(sep)) {
    return "outside";
  }
  const first = rel.split(sep)[0];
  // A file directly under src/ (e.g. main.ts) has no separator.
  return first !== undefined && first.includes(".") && !rel.includes(sep)
    ? "entry"
    : (first ?? "entry");
}

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

// Type-only imports/exports are erased at runtime and create no runtime
// coupling, so they are exempt from the boundary rules (0018) — this is
// what lets the client/WebUI use Eden Treaty's end-to-end typing against
// the server's Elysia app type without importing server code.
const TYPE_ONLY_STATEMENT =
  /\b(?:import|export)\s+type\b[\s\S]*?\bfrom\s*["'][^"']+["'];?/g;

function specifiersOf(content: string): string[] {
  const runtimeContent = content.replace(TYPE_ONLY_STATEMENT, "");
  return [...runtimeContent.matchAll(SPECIFIER)].map((match) => match[1] ?? "");
}

interface SourceFile {
  path: string;
  content: string;
}

function collectViolations(files: readonly SourceFile[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const fromZone = zoneOf(file.path);
    const allowed = ALLOWED[fromZone] ?? [fromZone];
    for (const specifier of specifiersOf(file.content)) {
      if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
        continue; // Bare specifier: an external package, not a src/ import.
      }
      const target = resolve(dirname(file.path), specifier);
      const toZone = zoneOf(target);
      if (toZone === "outside") {
        continue;
      }
      if (fromZone === "magpie") {
        if (toZone !== "magpie") {
          violations.push(
            `${relative(ROOT, file.path)}: magpie must not import from src/ ("${specifier}")`,
          );
        }
      } else if (!allowed.includes(toZone)) {
        violations.push(
          `${relative(ROOT, file.path)}: ${fromZone} may not import ${toZone} ("${specifier}")`,
        );
      }
    }
  }
  return violations;
}

function readTree(dir: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      files.push(...readTree(path));
    } else if (SOURCE_EXTENSIONS.some((ext) => entry.endsWith(ext))) {
      files.push({ path, content: readFileSync(path, "utf8") });
    }
  }
  return files;
}

const inSrc = (...parts: string[]): string => join(SRC, ...parts);

describe("import boundaries (0013)", () => {
  test("the real source tree stays within the boundaries", () => {
    const violations = collectViolations([...readTree(SRC), ...readTree(MAGPIE)]);
    expect(violations).toEqual([]);
  });

  test("runtime may not import a frontend, the client, or the server", () => {
    const violations = collectViolations([
      { path: inSrc("runtime", "x.ts"), content: `import { x } from "../cli/index.ts";` },
      { path: inSrc("runtime", "x.ts"), content: `import { x } from "../server/index.ts";` },
      { path: inSrc("runtime", "x.ts"), content: `import { x } from "../client/index.ts";` },
    ]);
    expect(violations).toHaveLength(3);
  });

  test("protocol may not import anything else in src/", () => {
    const violations = collectViolations([
      { path: inSrc("protocol", "x.ts"), content: `import { x } from "../runtime/index.ts";` },
    ]);
    expect(violations).toHaveLength(1);
  });

  test("a frontend reaches the runtime only through the client", () => {
    expect(
      collectViolations([
        { path: inSrc("cli", "x.ts"), content: `import { x } from "../client/index.ts";` },
        { path: inSrc("tui", "x.ts"), content: `import { x } from "../protocol/index.ts";` },
      ]),
    ).toEqual([]);
    expect(
      collectViolations([
        { path: inSrc("web", "x.ts"), content: `import { x } from "../runtime/index.ts";` },
      ]),
    ).toHaveLength(1);
  });

  test("server may not import prompts directly", () => {
    expect(
      collectViolations([
        { path: inSrc("server", "x.ts"), content: `import { x } from "../prompts/index.ts";` },
      ]),
    ).toHaveLength(1);
  });

  test("runtime may import protocol and prompts; bare specifiers are external", () => {
    expect(
      collectViolations([
        {
          path: inSrc("runtime", "x.ts"),
          content: [
            `import { x } from "../protocol/index.ts";`,
            `import { y } from "../prompts/index.ts";`,
            `import { z } from "some-package";`,
          ].join("\n"),
        },
      ]),
    ).toEqual([]);
  });

  test("the entry point may dispatch to server and cli, not to runtime", () => {
    expect(
      collectViolations([
        { path: inSrc("main.ts"), content: `import { x } from "./server/index.ts";` },
      ]),
    ).toEqual([]);
    expect(
      collectViolations([
        { path: inSrc("main.ts"), content: `import { x } from "./runtime/index.ts";` },
      ]),
    ).toHaveLength(1);
  });

  test("the magpie plugin may not import from src/", () => {
    expect(
      collectViolations([
        {
          path: join(MAGPIE, "x.ts"),
          content: `import { x } from "../../src/runtime/index.ts";`,
        },
      ]),
    ).toHaveLength(1);
    expect(
      collectViolations([
        { path: join(MAGPIE, "x.ts"), content: `import { x } from "./helper.ts";` },
      ]),
    ).toEqual([]);
  });
});
