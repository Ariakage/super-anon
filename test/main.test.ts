import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/main.ts";

describe("anon entry point", () => {
  test("--help prints usage and succeeds", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(main(["--help"])).resolves.toBe(0);
    } finally {
      log.mockRestore();
    }
  });

  test("no arguments opens the TUI", async () => {
    let opened = false;
    await expect(
      main([], {
        runTui: async () => {
          opened = true;
          return 0;
        },
      }),
    ).resolves.toBe(0);
    expect(opened).toBe(true);
  });

  test("serve is handed to src/server/ (its --help shows usage there)", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(main(["serve", "--help"])).rejects.toThrow(/Usage: anon serve/);
      await expect(main(["serve", "--nope"])).rejects.toThrow(/unknown serve argument/);
    } finally {
      log.mockRestore();
    }
  });

  test("channels command runs the channel adapters", async () => {
    let ran = false;
    await expect(
      main(["channels"], {
        runChannels: async () => {
          ran = true;
          return 0;
        },
      }),
    ).resolves.toBe(0);
    expect(ran).toBe(true);
  });

  test("other commands run as a client through src/cli/", async () => {
    await expect(main(["anything"])).rejects.toThrow(/unknown command "anything"/);
  });
});
