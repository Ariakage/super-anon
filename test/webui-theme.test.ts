import { describe, expect, test } from "bun:test";
import {
  THEME_OPTIONS,
  THEME_STORAGE_KEY,
  applyThemePreference,
  readThemePreference,
  storeThemePreference,
  type ThemeRoot,
  type ThemeStorage,
} from "../src/web/theme.ts";

function makeStorage(initial?: Record<string, string>): {
  data: Map<string, string>;
  storage: ThemeStorage;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const storage: ThemeStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
  return { data, storage };
}

function makeRoot(): { attributes: Map<string, string>; root: ThemeRoot } {
  const attributes = new Map<string, string>();
  const root: ThemeRoot = {
    setAttribute: (name, value) => {
      attributes.set(name, value);
    },
    removeAttribute: (name) => {
      attributes.delete(name);
    },
  };
  return { attributes, root };
}

const throwingStorage: ThemeStorage = {
  getItem: () => {
    throw new Error("storage denied");
  },
  setItem: () => {
    throw new Error("storage denied");
  },
  removeItem: () => {
    throw new Error("storage denied");
  },
};

describe("theme options", () => {
  test("offers Auto, Light, Dark in that order", () => {
    expect(THEME_OPTIONS).toEqual([
      { value: "system", label: "Auto" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ]);
  });
});

describe("readThemePreference", () => {
  test("returns system when the key is missing", () => {
    const { storage } = makeStorage();
    expect(readThemePreference(storage)).toBe("system");
  });

  test("returns system for an invalid stored value", () => {
    const { storage } = makeStorage({ [THEME_STORAGE_KEY]: "sepia" });
    expect(readThemePreference(storage)).toBe("system");
  });

  test("returns system when storage throws", () => {
    expect(readThemePreference(throwingStorage)).toBe("system");
  });

  test("returns the stored light preference", () => {
    const { storage } = makeStorage({ [THEME_STORAGE_KEY]: "light" });
    expect(readThemePreference(storage)).toBe("light");
  });

  test("returns the stored dark preference", () => {
    const { storage } = makeStorage({ [THEME_STORAGE_KEY]: "dark" });
    expect(readThemePreference(storage)).toBe("dark");
  });
});

describe("storeThemePreference", () => {
  test("writes the preference to storage", () => {
    const { data, storage } = makeStorage();
    storeThemePreference("dark", storage);
    expect(data.get(THEME_STORAGE_KEY)).toBe("dark");
    storeThemePreference("light", storage);
    expect(data.get(THEME_STORAGE_KEY)).toBe("light");
  });

  test("removes the key for system", () => {
    const { data, storage } = makeStorage({ [THEME_STORAGE_KEY]: "dark" });
    storeThemePreference("system", storage);
    expect(data.has(THEME_STORAGE_KEY)).toBe(false);
  });

  test("does not throw when storage throws", () => {
    expect(() => storeThemePreference("dark", throwingStorage)).not.toThrow();
    expect(() => storeThemePreference("system", throwingStorage)).not.toThrow();
  });
});

describe("applyThemePreference", () => {
  test("sets data-theme to light", () => {
    const { attributes, root } = makeRoot();
    applyThemePreference("light", root);
    expect(attributes.get("data-theme")).toBe("light");
  });

  test("sets data-theme to dark", () => {
    const { attributes, root } = makeRoot();
    applyThemePreference("dark", root);
    expect(attributes.get("data-theme")).toBe("dark");
  });

  test("removes data-theme for system", () => {
    const { attributes, root } = makeRoot();
    attributes.set("data-theme", "dark");
    applyThemePreference("system", root);
    expect(attributes.has("data-theme")).toBe(false);
  });

  test("does nothing when no root is available", () => {
    // No DOM document exists under bun:test, so the default root is absent.
    expect(() => applyThemePreference("dark", undefined)).not.toThrow();
    expect(() => applyThemePreference("system", undefined)).not.toThrow();
  });
});
