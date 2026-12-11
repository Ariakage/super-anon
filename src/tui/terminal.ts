import type { TuiApp, TuiKey } from "./app.ts";

/**
 * Parse one chunk of terminal input bytes into keys. Escape sequences
 * (arrows and friends) become a single `{ type: "other" }` key. Decoding is
 * per chunk (non-streaming), so a multibyte character split across chunks
 * becomes replacement characters — an accepted basic-TUI limitation.
 */
export function parseKeyChunk(bytes: Uint8Array): TuiKey[] {
  const keys: TuiKey[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let i = 0;
  while (i < bytes.length) {
    const byte: number | undefined = bytes[i];
    if (byte === undefined) {
      break;
    }
    if (byte === 3) {
      keys.push({ type: "ctrl-c" });
      i += 1;
      continue;
    }
    if (byte === 13) {
      keys.push({ type: "enter" });
      i += 1;
      if (bytes[i] === 10) {
        i += 1;
      }
      continue;
    }
    if (byte === 10) {
      keys.push({ type: "enter" });
      i += 1;
      continue;
    }
    if (byte === 127 || byte === 8) {
      keys.push({ type: "backspace" });
      i += 1;
      continue;
    }
    if (byte === 12) {
      keys.push({ type: "ctrl-l" });
      i += 1;
      continue;
    }
    if (byte === 27) {
      keys.push({ type: "other" });
      i += 1;
      if (i >= bytes.length) {
        break;
      }
      const next: number | undefined = bytes[i];
      if (next === 0x5b) {
        // CSI: '[' then parameter/intermediate bytes up to a final byte
        // in 0x40-0x7e. A sequence truncated at the chunk end is dropped.
        i += 1;
        while (i < bytes.length) {
          const current: number | undefined = bytes[i];
          i += 1;
          if (current !== undefined && current >= 0x40 && current <= 0x7e) {
            break;
          }
        }
      } else if (next === 0x4f) {
        // SS3: 'O' plus one final byte.
        i += 1;
        if (i < bytes.length) {
          i += 1;
        }
      } else {
        // Alt-style sequence: consume the following byte.
        i += 1;
      }
      continue;
    }
    if (byte < 0x20) {
      keys.push({ type: "other" });
      i += 1;
      continue;
    }
    const start = i;
    while (i < bytes.length) {
      const current: number | undefined = bytes[i];
      if (current === undefined || current < 0x20 || current === 0x7f || current === 0x1b) {
        break;
      }
      i += 1;
    }
    const text = decoder.decode(bytes.subarray(start, i));
    for (const codePoint of text) {
      keys.push({ type: "char", text: codePoint });
    }
  }
  return keys;
}

export interface TerminalDeps {
  app: TuiApp;
  stdin: AsyncIterable<Uint8Array>;
  write: (text: string) => void;
  width?: number;
  height?: number;
  setRawMode?: (raw: boolean) => void;
  /** Re-render when the app changes (default true). */
  renderOnChange?: boolean;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

/**
 * Drive a {@link TuiApp} on a real (or fake) terminal: clear the screen,
 * hide the cursor, enter raw mode, then re-render on stdin input and on app
 * changes until the app quits (ctrl-c) or stdin ends. Restores the terminal
 * and resolves with exit code 0.
 */
export async function runTerminal(deps: TerminalDeps): Promise<number> {
  const app = deps.app;
  const write = deps.write;
  const stdoutColumns: number | undefined =
    typeof process !== "undefined" ? process.stdout?.columns : undefined;
  const stdoutRows: number | undefined =
    typeof process !== "undefined" ? process.stdout?.rows : undefined;
  const width = positiveInt(deps.width, positiveInt(stdoutColumns, 80));
  const height = positiveInt(deps.height, positiveInt(stdoutRows, 24));
  const wakeOnChange = deps.renderOnChange ?? true;

  const iterator = deps.stdin[Symbol.asyncIterator]();
  let stdinNext: Promise<IteratorResult<Uint8Array>> | undefined = undefined;
  let stdinRace:
    | Promise<{ source: "stdin"; result: IteratorResult<Uint8Array> }>
    | undefined = undefined;
  let wakeResolve: (() => void) | undefined = undefined;

  const armWake = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wakeResolve = resolve;
    });

  const removeChangeListener = app.addChangeListener(() => {
    wakeResolve?.();
  });

  const ensureStdin = (): Promise<{
    source: "stdin";
    result: IteratorResult<Uint8Array>;
  }> => {
    const existing = stdinRace;
    if (existing !== undefined) {
      return existing;
    }
    const pending = iterator.next();
    stdinNext = pending;
    const created = pending.then((result) => ({
      source: "stdin" as const,
      result,
    }));
    stdinRace = created;
    return created;
  };

  const renderFrame = (): void => {
    const lines = app.render(width, height);
    write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}`);
  };

  try {
    write("\x1b[2J\x1b[H");
    write("\x1b[?25l");
    deps.setRawMode?.(true);
    renderFrame();
    while (!app.quit) {
      const wake = armWake();
      const raced = wakeOnChange
        ? await Promise.race([
            ensureStdin(),
            wake.then(() => ({ source: "change" as const })),
          ])
        : await ensureStdin();
      if (raced.source === "stdin") {
        stdinNext = undefined;
        stdinRace = undefined;
        if (raced.result.done) {
          break;
        }
        for (const key of parseKeyChunk(raced.result.value)) {
          app.handleKey(key);
          if (app.quit) {
            break;
          }
        }
      }
      renderFrame();
    }
  } finally {
    removeChangeListener();
    if (stdinNext === undefined) {
      try {
        const returned = iterator.return?.();
        if (returned !== undefined) {
          void returned.catch(() => undefined);
        }
      } catch {
        // Best-effort stdin cleanup; the terminal restore below is what matters.
      }
    }
    write("\x1b[?25h");
    try {
      deps.setRawMode?.(false);
    } finally {
      write("\r\n");
    }
  }
  return 0;
}
