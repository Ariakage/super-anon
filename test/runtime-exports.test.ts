import { expect, test } from "bun:test";
import * as runtime from "../src/runtime/index.ts";

test("runtime barrel re-exports the implemented layers unambiguously", () => {
  // Model access (V1-02)
  expect(typeof runtime.createHttpModelClient).toBe("function");
  expect(typeof runtime.createFakeModelClient).toBe("function");
  expect(typeof runtime.staticModelClient).toBe("function");
  expect(typeof runtime.ModelAccessError).toBe("function");
  // Model registry (V1-07)
  expect(typeof runtime.parseModelRegistry).toBe("function");
  expect(typeof runtime.loadModelRegistry).toBe("function");
  expect(typeof runtime.ModelRegistryError).toBe("function");
  // Provider config (V1-10) and Magpie (V1-09): the conversion helpers
  // were qualified at integration time because both modules exported
  // a `toModelEndpoints` name.
  expect(typeof runtime.parseProviderConfig).toBe("function");
  expect(typeof runtime.loadProviderConfig).toBe("function");
  expect(typeof runtime.providerConfigToModelEndpoints).toBe("function");
  expect(typeof runtime.listReachableModels).toBe("function");
  expect(typeof runtime.parseMagpieConfig).toBe("function");
  expect(typeof runtime.magpieConfigPaths).toBe("function");
  expect(typeof runtime.loadMagpieConfig).toBe("function");
  expect(typeof runtime.createMagpieWatcher).toBe("function");
  expect(typeof runtime.magpieConfigToModelEndpoints).toBe("function");
  // Router loop and Session API (V1-04)
  expect(typeof runtime.RouterLoop).toBe("function");
  expect(typeof runtime.createRouterRunner).toBe("function");
  expect(typeof runtime.SessionService).toBe("function");
  expect(typeof runtime.createNoopMemoryHooks).toBe("function");
  // Tool runtime (V1-03)
  expect(typeof runtime.ToolRegistry).toBe("function");
  expect(typeof runtime.executeTool).toBe("function");
  expect(typeof runtime.McpClient).toBe("function");
  expect(typeof runtime.createStdioTransport).toBe("function");
  expect(typeof runtime.registerMcpTools).toBe("function");
  expect(typeof runtime.createLoopbackMcpTransport).toBe("function");
  // Model selector (V1-08)
  expect(typeof runtime.rankModels).toBe("function");
  expect(typeof runtime.createModelSelectorPicker).toBe("function");
  expect(typeof runtime.createModelSelectorMcpServer).toBe("function");
  // Workers (V1-11)
  expect(typeof runtime.WorkerDispatcher).toBe("function");
  expect(typeof runtime.createNativeWorkerRunner).toBe("function");
  expect(typeof runtime.createDispatchTool).toBe("function");
  // Watchdog (V2-04)
  expect(typeof runtime.SessionWatchdog).toBe("function");
  // ACP workers (V1-06)
  expect(typeof runtime.createAcpWorkerRunner).toBe("function");
  // Memory store (V2-03)
  expect(typeof runtime.openMemoryStore).toBe("function");
  expect(typeof runtime.createMemoryHooks).toBe("function");
  expect(typeof runtime.defaultMemoryDbPath).toBe("function");
});
