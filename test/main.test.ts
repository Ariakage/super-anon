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

  test("serve is handed to src/server/ (not implemented until V1-15)", async () => {
    await expect(main(["serve"])).rejects.toThrow(/V1-15/);
  });

  test("other commands run as a client through src/cli/ (until V1-05)", async () => {
    await expect(main(["anything"])).rejects.toThrow(/V1-05/);
  });
});
