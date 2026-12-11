import {
  buildCandidates,
  createDispatchTool,
  createHttpModelClient,
  createMemoryHooks,
  createMemoryTools,
  defaultMemoryDbPath,
  createModelSelectorPicker,
  createNativeWorkerRunner,
  DEFAULT_WORKER_LIMITS,
  listReachableModels,
  loadMagpieConfig,
  loadModelRegistry,
  loadProviderConfig,
  MODEL_SELECTOR_TOOL,
  openMemoryStore,
  rankModels,
  reachableModelIdsFromSources,
  RouterLoop,
  ToolRegistry,
  WorkerDispatcher,
  type MagpieConfig,
  type MemoryHooks,
  type MemoryStore,
  type ModelClient,
  type ModelEndpoint,
  type ModelRegistry,
  type ProviderConfig,
  type RankingFilters,
  type RouterRunResult,
  type SessionRunner,
  type WorkerLimits,
  type WorkerRunner,
} from "../runtime/index.ts";
import { homedir } from "node:os";

/**
 * Composition root for the resident service (integration wiring):
 * builds a per-run Router with the model-selector ranking tool and the
 * `dispatch_workers` tool, so worker events are published to the sink
 * of the session that triggered the run. The Router's own model comes
 * from `routerModelId` (the `ANON_ROUTER_MODEL` env var in the default
 * composition); without it, runs fail honestly instead of pretending.
 */
export interface CompositionDeps {
  modelClient?: ModelClient;
  providerConfig?: ProviderConfig;
  magpieConfig?: MagpieConfig | null;
  modelRegistry?: ModelRegistry;
  routerModelId?: string;
  /** Explicit endpoint override for the Router model (tests, embeddings). */
  routerEndpoint?: ModelEndpoint;
  /** Worker runner override (tests); defaults to the native runner. */
  nativeRunner?: WorkerRunner;
  /** Memory hooks override; when neither hooks nor store are given, no memory is recorded/recalled. */
  memoryHooks?: MemoryHooks;
  /** Open memory store backing the default hooks (opened from disk in the default composition). */
  memoryStore?: MemoryStore;
  /**
   * ACP runner when harness commands are configured by the embedder.
   * No launch-command configuration source exists yet (open question),
   * so the default composition leaves ACP subtasks unconfigured and
   * they fail per-item instead of stopping the run.
   */
  acpRunner?: WorkerRunner;
  workerLimits?: Partial<WorkerLimits>;
  now?: () => Date;
  idFactory?: () => string;
}

function failedResult(error: string): RouterRunResult {
  return { status: "failed", text: "", turns: 0, toolCalls: 0, error };
}

function endpointMap(
  deps: CompositionDeps,
): Map<string, ModelEndpoint> {
  const providerConfig = deps.providerConfig ?? { endpoints: [] };
  const byModel = new Map<string, ModelEndpoint>();
  for (const reachable of listReachableModels(providerConfig)) {
    if (!byModel.has(reachable.model)) {
      byModel.set(reachable.model, reachable.endpoint);
    }
  }
  const magpieConfig = deps.magpieConfig ?? null;
  if (magpieConfig !== null) {
    for (const model of magpieConfig.models) {
      if (model.protocol === undefined || byModel.has(model.id)) {
        continue;
      }
      byModel.set(model.id, {
        baseUrl: magpieConfig.baseUrl,
        apiKey: magpieConfig.apiKey,
        protocol: model.protocol,
      });
    }
  }
  return byModel;
}

export function createComposedSessionRunner(
  deps: CompositionDeps = {},
): SessionRunner {
  const modelClient = deps.modelClient ?? createHttpModelClient();
  const providerConfig = deps.providerConfig ?? { endpoints: [] };
  const magpieConfig = deps.magpieConfig ?? null;
  const modelRegistry = deps.modelRegistry ?? { models: [] };
  const limits: WorkerLimits = {
    ...DEFAULT_WORKER_LIMITS,
    ...(deps.workerLimits ?? {}),
  };
  const endpoints = endpointMap(deps);
  const resolveEndpoint = (modelId: string): ModelEndpoint => {
    const endpoint = endpoints.get(modelId);
    if (endpoint === undefined) {
      throw new Error(`no endpoint configured for model "${modelId}"`);
    }
    return endpoint;
  };
  const candidates = (): ReturnType<typeof buildCandidates> =>
    buildCandidates(
      reachableModelIdsFromSources({ providerConfig, magpieConfig }),
      modelRegistry,
    );
  const picker = createModelSelectorPicker({ candidates });
  const memoryHooks =
    deps.memoryHooks ??
    (deps.memoryStore !== undefined
      ? createMemoryHooks(deps.memoryStore)
      : undefined);

  return async (input) => {
    const routerModelId = deps.routerModelId?.trim();
    if (routerModelId === undefined || routerModelId === "") {
      return failedResult(
        "router model is not configured: set ANON_ROUTER_MODEL to a reachable model id",
      );
    }
    let routerEndpoint: ModelEndpoint;
    try {
      routerEndpoint = deps.routerEndpoint ?? resolveEndpoint(routerModelId);
    } catch (error) {
      return failedResult(
        error instanceof Error ? error.message : String(error),
      );
    }

    const nativeRunner =
      deps.nativeRunner ??
      createNativeWorkerRunner({
        modelClient,
        resolveEndpoint,
        toolRegistry: new ToolRegistry(),
        maxTurns: limits.maxTurnsPerWorker,
        timeoutMs: limits.timeoutPerWorkerMs,
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      });
    const dispatcher = new WorkerDispatcher({
      runners:
        deps.acpRunner !== undefined
          ? { native: nativeRunner, acp: deps.acpRunner }
          : { native: nativeRunner },
      sink: input.sink,
      picker,
      limits,
      ...(deps.idFactory !== undefined ? { idFactory: deps.idFactory } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });

    const toolRegistry = new ToolRegistry();
    const dispatchTool = createDispatchTool(dispatcher);
    toolRegistry.registerTool(dispatchTool.definition, dispatchTool.handler);
    if (deps.memoryStore !== undefined) {
      for (const tool of createMemoryTools({
        store: deps.memoryStore,
        ...(input.memoryScope !== undefined ? { scope: input.memoryScope } : {}),
        sessionId: input.sessionId,
      })) {
        toolRegistry.registerTool(tool.definition, tool.handler);
      }
    }
    toolRegistry.registerTool(MODEL_SELECTOR_TOOL, (args) => {
      const filters: RankingFilters = {};
      if (typeof args["maxInputUsdPerMillionTokens"] === "number") {
        filters.maxInputUsdPerMillionTokens =
          args["maxInputUsdPerMillionTokens"];
      }
      if (typeof args["maxOutputUsdPerMillionTokens"] === "number") {
        filters.maxOutputUsdPerMillionTokens =
          args["maxOutputUsdPerMillionTokens"];
      }
      if (typeof args["maxPerRequestUsd"] === "number") {
        filters.maxPerRequestUsd = args["maxPerRequestUsd"];
      }
      if (typeof args["maxTimeToFirstTokenMs"] === "number") {
        filters.maxTimeToFirstTokenMs = args["maxTimeToFirstTokenMs"];
      }
      const taskType = args["taskType"];
      return rankModels(
        candidates(),
        typeof taskType === "string" ? taskType : "general",
        { filters },
      );
    });

    const loop = new RouterLoop({
      modelClient,
      endpoint: routerEndpoint,
      model: routerModelId,
      toolRegistry,
      sink: input.sink,
      ...(memoryHooks !== undefined ? { memoryHooks } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
    return loop.run(input);
  };
}

/** Load the on-disk composition inputs (missing files mean empty/absent). */
export async function loadCompositionFromDisk(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}): Promise<CompositionDeps> {
  const env = options?.env ?? process.env;
  const home = options?.home;
  const [providerConfig, magpieConfig, modelRegistry] = await Promise.all([
    loadProviderConfig({ env, ...(home !== undefined ? { home } : {}) }),
    loadMagpieConfig({ env, ...(home !== undefined ? { home } : {}) }),
    loadModelRegistry({ env, ...(home !== undefined ? { home } : {}) }),
  ]);
  const routerModelId = env["ANON_ROUTER_MODEL"];
  let memoryStore: MemoryStore;
  try {
    memoryStore = openMemoryStore(defaultMemoryDbPath(env, home ?? homedir()));
  } catch (error) {
    throw new Error(
      `failed to open memory store: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    providerConfig,
    magpieConfig,
    modelRegistry,
    memoryStore,
    ...(routerModelId !== undefined ? { routerModelId } : {}),
  };
}

/** The runner `anon serve` uses when no composition is injected. */
export async function createDefaultSessionRunner(): Promise<SessionRunner> {
  return createComposedSessionRunner(await loadCompositionFromDisk());
}
