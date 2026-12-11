import type { AcpHarnessConfig } from "../protocol/index.ts";
import {
  buildCandidates,
  createAcpWorkerRunner,
  createDispatchTool,
  createHttpModelClient,
  createMemoryHooks,
  createMemoryTools,
  defaultMemoryDbPath,
  createModelSelectorPicker,
  createNativeWorkerRunner,
  DEFAULT_WORKER_LIMITS,
  defaultAnonSettingsPath,
  listReachableModels,
  loadAnonSettings,
  loadMagpieConfig,
  loadModelRegistry,
  loadProviderConfig,
  modelRegistryPath,
  MODEL_SELECTOR_TOOL,
  openMemoryStore,
  parseAnonSettings,
  parseModelRegistry,
  rankModels,
  reachableModelIdsFromSources,
  RouterLoop,
  saveAnonSettings,
  saveModelRegistry,
  ToolRegistry,
  WorkerDispatcher,
  type AnonSettings,
  type MagpieConfig,
  type MemoryHooks,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStore,
  type ModelClient,
  type ModelEndpoint,
  type ModelEntry,
  type ModelRegistry,
  type ReasoningEffort,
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
  /** Static settings fallback when no settingsPath is given. */
  settings?: AnonSettings;
  /** When set, settings are reloaded from this file at the start of every run. */
  settingsPath?: string;
  /** When set, the model registry is reloaded from this file at the start of every run. */
  registryPath?: string;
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

/**
 * Build one named ACP runner from its settings entry. Permission
 * requests are denied unless the harness explicitly opts into
 * `permission: "allow"` (auto-approve) in settings — configuring a
 * harness is the trust decision, per-harness.
 */
export function acpRunnerFromConfig(
  name: string,
  config: AcpHarnessConfig,
): WorkerRunner {
  return createAcpWorkerRunner({
    command: config.command,
    harness: name,
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    permissionPolicy: async () =>
      config.permission === "allow" ? "allow" : "deny",
  });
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
  const memoryHooks =
    deps.memoryHooks ??
    (deps.memoryStore !== undefined
      ? createMemoryHooks(deps.memoryStore)
      : undefined);

  return async (input) => {
    // Hot reload: settings and the model registry are re-read per run
    // when paths are configured, so admin-API/TUI edits apply to the
    // next run without a restart.
    let settings: AnonSettings = deps.settings ?? {};
    let registryNow: ModelRegistry = modelRegistry;
    try {
      if (deps.settingsPath !== undefined) {
        settings = await loadAnonSettings({ path: deps.settingsPath });
      }
      if (deps.registryPath !== undefined) {
        registryNow = await loadModelRegistry({ path: deps.registryPath });
      }
    } catch (error) {
      return failedResult(
        `failed to load settings/model registry: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const resolveEffort = (modelId: string): ReasoningEffort | undefined =>
      settings.modelEfforts?.[modelId] ??
      registryNow.models.find((m) => m.id === modelId)?.effort ??
      settings.defaultEffort;
    const candidates = (): ReturnType<typeof buildCandidates> =>
      buildCandidates(
        reachableModelIdsFromSources({ providerConfig, magpieConfig }),
        registryNow,
      );
    const picker = createModelSelectorPicker({ candidates });

    const routerModelId = settings.routerModel?.trim() || deps.routerModelId?.trim();
    if (routerModelId === undefined || routerModelId === "") {
      return failedResult(
        "router model is not configured: set routerModel in settings or ANON_ROUTER_MODEL to a reachable model id",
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
        resolveEffort,
        toolRegistry: new ToolRegistry(),
        maxTurns: limits.maxTurnsPerWorker,
        timeoutMs: limits.timeoutPerWorkerMs,
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      });
    const acpRunners: Record<string, WorkerRunner> = {};
    for (const [name, harnessConfig] of Object.entries(
      settings.acpHarnesses ?? {},
    )) {
      acpRunners[name] = acpRunnerFromConfig(name, harnessConfig);
    }
    const dispatcher = new WorkerDispatcher({
      runners: {
        native: nativeRunner,
        ...(deps.acpRunner !== undefined ? { acp: deps.acpRunner } : {}),
        ...(Object.keys(acpRunners).length > 0 ? { acpRunners } : {}),
      },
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

    const routerEffort = resolveEffort(routerModelId);
    const loop = new RouterLoop({
      modelClient,
      endpoint: routerEndpoint,
      model: routerModelId,
      toolRegistry,
      sink: input.sink,
      ...(routerEffort !== undefined ? { effort: routerEffort } : {}),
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
  const resolvedHome = home ?? homedir();
  return {
    providerConfig,
    magpieConfig,
    modelRegistry,
    memoryStore,
    settingsPath: defaultAnonSettingsPath(env, resolvedHome),
    registryPath: modelRegistryPath(env, resolvedHome),
    ...(routerModelId !== undefined ? { routerModelId } : {}),
  };
}

/** The runner `anon serve` uses when no composition is injected. */
export async function createDefaultSessionRunner(): Promise<SessionRunner> {
  return createComposedSessionRunner(await loadCompositionFromDisk());
}

/**
 * Management-plane operations behind the `/admin` routes (0012
 * contract extension): settings + model-registry read/write. Saves
 * are validated and atomic; the composed runner re-reads both files
 * per run, so writes apply to the next run without a restart.
 */
export interface ModelAdminApi {
  getSettings(): Promise<{ settings: AnonSettings; path: string }>;
  saveSettings(input: unknown): Promise<AnonSettings>;
  listModels(): Promise<{
    models: readonly ModelEntry[];
    reachableModelIds: readonly string[];
    path: string;
  }>;
  upsertModel(entry: unknown): Promise<ModelEntry>;
  deleteModel(id: string): Promise<boolean>;
  listMemory(scope?: MemoryScope): Promise<readonly MemoryRecord[]>;
  deleteMemory(id: string): Promise<boolean>;
  exportMemoryMarkdown(scope?: MemoryScope): Promise<string>;
}

export function createModelAdmin(deps: CompositionDeps & {
  settingsPath: string;
  registryPath: string;
}): ModelAdminApi {
  const providerConfig = deps.providerConfig ?? { endpoints: [] };
  const magpieConfig = deps.magpieConfig ?? null;
  const requireMemoryStore = (): MemoryStore => {
    if (deps.memoryStore === undefined) {
      throw new Error("memory store is not configured");
    }
    return deps.memoryStore;
  };
  return {
    async getSettings() {
      return {
        settings: await loadAnonSettings({ path: deps.settingsPath }),
        path: deps.settingsPath,
      };
    },
    async saveSettings(input: unknown) {
      return saveAnonSettings(deps.settingsPath, parseAnonSettings(input));
    },
    async listModels() {
      const registry = await loadModelRegistry({ path: deps.registryPath });
      return {
        models: registry.models,
        reachableModelIds: reachableModelIdsFromSources({
          providerConfig,
          magpieConfig,
        }),
        path: deps.registryPath,
      };
    },
    async upsertModel(entry: unknown) {
      const parsed = parseModelRegistry({ models: [entry] });
      const model = parsed.models[0];
      if (model === undefined) {
        throw new Error("model entry is required");
      }
      const current = await loadModelRegistry({ path: deps.registryPath });
      const models = current.models.filter((m) => m.id !== model.id);
      models.push(model);
      const saved = await saveModelRegistry(deps.registryPath, { models });
      const found = saved.models.find((m) => m.id === model.id);
      return found ?? model;
    },
    async deleteModel(id: string) {
      const current = await loadModelRegistry({ path: deps.registryPath });
      const models = current.models.filter((m) => m.id !== id);
      if (models.length === current.models.length) {
        return false;
      }
      await saveModelRegistry(deps.registryPath, { models });
      return true;
    },
    async listMemory(scope?: MemoryScope) {
      return requireMemoryStore().list(scope);
    },
    async deleteMemory(id: string) {
      return requireMemoryStore().delete(id);
    },
    async exportMemoryMarkdown(scope?: MemoryScope) {
      return requireMemoryStore().exportMarkdown(scope);
    },
  };
}

/** Default composition plus its admin API, for `anon serve`. */
export async function createDefaultComposition(): Promise<{
  runner: SessionRunner;
  admin: ModelAdminApi;
}> {
  const deps = await loadCompositionFromDisk();
  const settingsPath = deps.settingsPath ?? defaultAnonSettingsPath();
  const registryPath = deps.registryPath ?? modelRegistryPath(process.env, homedir());
  return {
    runner: createComposedSessionRunner(deps),
    admin: createModelAdmin({ ...deps, settingsPath, registryPath }),
  };
}
