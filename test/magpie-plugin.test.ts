import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMagpieConfig } from "../src/runtime/magpie/index.ts";

const PLUGIN_DIR = join(import.meta.dir, "..", "integrations", "magpie");

interface AgentModule {
  agent: Record<string, unknown>;
  connect: (input: {
    gateway: { url: string; v1: string; key: string };
    models: readonly { id: string; native_endpoints?: readonly string[] }[];
    agent: { id: string; config: string };
  }) => Record<string, unknown>;
}

async function loadAgentModule(): Promise<AgentModule> {
  const path = join(PLUGIN_DIR, "agent.js");
  const mod = (await import(path)) as unknown as AgentModule;
  return mod;
}

describe("Magpie agent plugin manifest", () => {
  test("package.json parses and names the agent module", async () => {
    const text = await readFile(join(PLUGIN_DIR, "package.json"), "utf8");
    const manifest = JSON.parse(text) as Record<string, unknown>;

    expect(manifest["name"]).toBe("anon-magpie-agent");
    expect(manifest["version"]).toBe("0.0.0");
    expect(manifest["private"]).toBe(true);

    const magpie = manifest["magpie"] as Record<string, unknown>;
    expect(magpie).toBeDefined();
    // Verified from https://usemagpie.ai/docs/plugins#agents : `magpie.agent`
    // in package.json names the agent module ("./agent.js"), it is not an
    // inline definition object.
    expect(magpie["agent"]).toBe("./agent.js");
  });

  test("the agent definition has no model field (connect-only)", async () => {
    const mod = await loadAgentModule();

    expect(mod.agent["id"]).toBe("anon");
    expect(mod.agent["config"]).toBe("~/.config/anon/magpie.json");
    // Connect-only per 0003: no `model` key, so Magpie shows a switch with
    // no model picker and calls connect without a model.
    expect("model" in mod.agent).toBe(false);
    expect(mod.agent["model"]).toBeUndefined();
    expect(typeof mod.connect).toBe("function");
  });

  test("connect writes the gateway address, anon's key, model ids, and derived protocols", async () => {
    const mod = await loadAgentModule();

    const written = mod.connect({
      gateway: {
        url: "http://127.0.0.1:3425",
        v1: "http://127.0.0.1:3425/v1",
        key: "magpie-anon",
      },
      models: [
        { id: "openai/gpt-example", native_endpoints: ["/v1/chat/completions"] },
        { id: "anthropic/claude-example", native_endpoints: ["/v1/messages"] },
        {
          id: "multi/example",
          native_endpoints: ["/v1/chat/completions", "/v1/messages"],
        },
        { id: "google/gemini-example" },
      ],
      agent: { id: "anon", config: "~/.config/anon/magpie.json" },
    });

    expect(written).toEqual({
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie-anon",
      models: [
        { id: "openai/gpt-example", protocol: "openai-chat" },
        { id: "anthropic/claude-example", protocol: "anthropic-messages" },
        // Both endpoints listed: Anthropic Messages wins by preference.
        { id: "multi/example", protocol: "anthropic-messages" },
        // No native_endpoints listed: DEFAULT_PROTOCOL (anthropic-messages).
        { id: "google/gemini-example", protocol: "anthropic-messages" },
      ],
    });

    // What connect writes is exactly what anon's tolerant reader accepts.
    const config = parseMagpieConfig(written);
    expect(config.baseUrl).toBe("http://127.0.0.1:3425/v1");
    expect(config.apiKey).toBe("magpie-anon");
    expect(config.models).toEqual([
      { id: "openai/gpt-example", protocol: "openai-chat" },
      { id: "anthropic/claude-example", protocol: "anthropic-messages" },
      { id: "multi/example", protocol: "anthropic-messages" },
      { id: "google/gemini-example", protocol: "anthropic-messages" },
    ]);
  });
});
