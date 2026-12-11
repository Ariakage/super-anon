import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/main.ts";

describe("anon entry point", () => {
  test("no arguments and --help print usage and succeed", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(main([])).resolves.toBe(0);
      await expect(main(["--help"])).resolves.toBe(0);
    } finally {
      log.mockRestore();
    }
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

  test("other commands run as a client through src/cli/", async () => {
    await expect(main(["anything"])).rejects.toThrow(/unknown command "anything"/);
  });
});
