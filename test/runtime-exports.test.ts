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
  // Tool runtime (V1-03)
  expect(typeof runtime.ToolRegistry).toBe("function");
  expect(typeof runtime.executeTool).toBe("function");
  expect(typeof runtime.McpClient).toBe("function");
  expect(typeof runtime.createStdioTransport).toBe("function");
  expect(typeof runtime.registerMcpTools).toBe("function");
  expect(typeof runtime.createLoopbackMcpTransport).toBe("function");
});
