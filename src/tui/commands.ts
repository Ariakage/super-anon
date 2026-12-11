/**
 * Slash/command-palette registry for the TUI (pure logic): command
 * metadata, filtering, and input parsing. Execution lives in
 * `state.ts` (`TuiApp.executeCommand`); rendering lives in `App.tsx`.
 */
export interface TuiCommandMeta {
  /** Command name with leading slash, e.g. `/help`. */
  name: string;
  description: string;
}

export const TUI_COMMANDS: readonly TuiCommandMeta[] = [
  { name: "/help", description: "Show available commands" },
  { name: "/new", description: "Start a new session" },
  { name: "/sessions", description: "List sessions" },
  { name: "/status", description: "Show session and worker status" },
  { name: "/cancel", description: "Cancel the active run" },
  { name: "/clear", description: "Clear the transcript view" },
  { name: "/expand", description: "Toggle folded event details" },
  { name: "/model", description: "Choose the Router model (popup)" },
  { name: "/effort", description: "Set default or per-model reasoning effort" },
  { name: "/models", description: "Edit model tags, scores, effort (popup)" },
  { name: "/tag", description: "Add a tag to a model: /tag <modelId> <tag>" },
  { name: "/score", description: "Set a benchmark score: /score <modelId> <benchmark> <value>" },
  { name: "/settings", description: "Open model settings (popup)" },
  { name: "/memory", description: "List long-term memories" },
  { name: "/harness", description: "List configured ACP harnesses" },
  { name: "/quit", description: "Quit the TUI" },
];

/** Filter commands by a query (with or without the leading slash). */
export function filterCommands(query: string): TuiCommandMeta[] {
  const needle = query.trim().toLowerCase().replace(/^\//, "");
  if (needle === "") {
    return [...TUI_COMMANDS];
  }
  return TUI_COMMANDS.filter(
    (command) =>
      command.name.slice(1).includes(needle) ||
      command.description.toLowerCase().includes(needle),
  );
}

export interface ParsedSlashInput {
  /** Command name without the leading slash, lowercased. */
  name: string;
  /** Everything after the command token, trimmed. */
  args: string;
}

/** Parse a `/command args` draft, or return undefined if it is not one. */
export function parseSlashInput(draft: string): ParsedSlashInput | undefined {
  const trimmed = draft.trim();
  if (!trimmed.startsWith("/")) {
    return undefined;
  }
  const rest = trimmed.slice(1);
  const spaceIndex = rest.search(/\s/);
  if (spaceIndex === -1) {
    return { name: rest.toLowerCase(), args: "" };
  }
  return {
    name: rest.slice(0, spaceIndex).toLowerCase(),
    args: rest.slice(spaceIndex).trim(),
  };
}
