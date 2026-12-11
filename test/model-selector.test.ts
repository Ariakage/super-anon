import { describe, expect, test } from "bun:test";
import type { ModelEntry, ModelRegistry } from "../src/runtime/model-registry/index.ts";
import {
  TASK_WEIGHTS,
  buildCandidates,
  createModelSelectorPicker,
  rankModels,
  reachableModelIdsFromSources,
  toRankingEntries,
  type RankingResult,
} from "../src/runtime/model-selector/index.ts";

// The consumer-side picker contract (V1-11): the picker created here
// must be structurally assignable to it.
interface WorkerModelPick {
  modelId: string;
  reasons: readonly string[];
  ranking?: readonly { modelId: string; rank: number; score?: number }[];
  score?: number;
}
type WorkerModelPicker = (request: {
  taskType: string;
  title: string;
  workItemId: string;
}) => Promise<WorkerModelPick>;

const candidateA: ModelEntry = {
  id: "model-a",
  benchmarks: { coding: 90, "swe-bench": 80, reasoning: 70, math: 50 },
  cost: { inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 8, perRequestUsd: 0.01 },
  latency: { timeToFirstTokenMs: 100 },
};
const candidateB: ModelEntry = {
  id: "model-b",
  benchmarks: { coding: 60, "swe-bench": 100, reasoning: 80 },
  cost: { inputUsdPerMillionTokens: 12, outputUsdPerMillionTokens: 3, perRequestUsd: 0.001 },
  latency: { timeToFirstTokenMs: 50 },
};
// Missing "swe-bench": under coding weights the present dimensions
// renormalize (weights 0.4 + 0.2), which lifts this candidate up.
const candidateC: ModelEntry = {
  id: "model-c",
  benchmarks: { coding: 100, reasoning: 60 },
  cost: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
  latency: { timeToFirstTokenMs: 500 },
};

function rankingOf(result: RankingResult, modelId: string) {
  const entry = result.rankings.find((candidate) => candidate.modelId === modelId);
  if (entry === undefined) {
    throw new Error(`no ranking entry for ${modelId}`);
  }
  return entry;
}

describe("TASK_WEIGHTS", () => {
  test("pins the default weights per task type", () => {
    expect(TASK_WEIGHTS).toEqual({
      coding: { coding: 0.4, "swe-bench": 0.4, reasoning: 0.2 },
      math: { math: 0.6, reasoning: 0.4 },
      reasoning: { reasoning: 0.7, math: 0.3 },
      general: {},
    });
  });
});

describe("rankModels weighted scoring", () => {
  test("coding weights: hand-computed composites with missing-dimension renormalization", () => {
    const result = rankModels([candidateA, candidateB, candidateC], "coding");
    expect(result.taskType).toBe("coding");
    expect(result.weights).toEqual({ coding: 0.4, "swe-bench": 0.4, reasoning: 0.2 });
    expect(result.filteredOut).toEqual([]);

    // A: 0.4*90 + 0.4*80 + 0.2*70 = 36 + 32 + 14 = 82 (weights sum to 1).
    expect(rankingOf(result, "model-a").score).toBeCloseTo(82, 10);
    // B: 0.4*60 + 0.4*100 + 0.2*80 = 24 + 40 + 16 = 80.
    expect(rankingOf(result, "model-b").score).toBeCloseTo(80, 10);
    // C lacks swe-bench: (0.4*100 + 0.2*60) / (0.4 + 0.2) = 52 / 0.6.
    expect(rankingOf(result, "model-c").score).toBeCloseTo(52 / 0.6, 10);

    // The renormalized C overtakes A despite the missing dimension.
    expect(result.rankings.map((entry) => entry.modelId)).toEqual([
      "model-c",
      "model-a",
      "model-b",
    ]);
    expect(result.rankings.map((entry) => entry.rank)).toEqual([1, 2, 3]);

    // dimensionScores are restricted to the effective weight keys.
    expect(rankingOf(result, "model-a").dimensionScores).toEqual({
      coding: 90,
      "swe-bench": 80,
      reasoning: 70,
    });
    expect(rankingOf(result, "model-c").dimensionScores).toEqual({
      coding: 100,
      reasoning: 60,
    });
  });

  test("ties break by modelId ascending, not input order", () => {
    const z: ModelEntry = { id: "model-z", benchmarks: { coding: 80 } };
    const a: ModelEntry = { id: "model-a", benchmarks: { coding: 80 } };
    const result = rankModels([z, a], "coding");
    expect(rankingOf(result, "model-z").score).toBeCloseTo(80, 10);
    expect(result.rankings.map((entry) => entry.modelId)).toEqual([
      "model-a",
      "model-z",
    ]);
    expect(result.rankings.map((entry) => entry.rank)).toEqual([1, 2]);
  });

  test("unscored candidates rank after scored ones, in input order, with no score key", () => {
    const unscoredFirst: ModelEntry = { id: "unscored-1" };
    const scored: ModelEntry = { id: "scored", benchmarks: { coding: 50 } };
    // Has benchmarks, but none in the coding weight set.
    const unscoredMathOnly: ModelEntry = {
      id: "unscored-2",
      benchmarks: { math: 99 },
    };
    const result = rankModels(
      [unscoredFirst, scored, unscoredMathOnly],
      "coding",
    );
    expect(result.rankings.map((entry) => entry.modelId)).toEqual([
      "scored",
      "unscored-1",
      "unscored-2",
    ]);
    expect(result.rankings.map((entry) => entry.rank)).toEqual([1, 2, 3]);
    const first = result.rankings[1];
    const third = result.rankings[2];
    if (first === undefined || third === undefined) {
      throw new Error("expected three ranking entries");
    }
    expect("score" in first).toBe(false);
    expect("score" in third).toBe(false);
    expect(first.dimensionScores).toEqual({});
    expect(third.dimensionScores).toEqual({});
  });

  test("general uses equal weight 1 over the union of observed benchmark keys", () => {
    const g1: ModelEntry = { id: "model-g1", benchmarks: { coding: 80, math: 60 } };
    const g2: ModelEntry = {
      id: "model-g2",
      benchmarks: { coding: 100, "swe-bench": 40 },
    };
    const g3: ModelEntry = { id: "model-g3", benchmarks: { math: 90 } };
    const result = rankModels([g1, g2, g3], "general");
    expect(result.weights).toEqual({ coding: 1, math: 1, "swe-bench": 1 });
    // Averages over each candidate's present dimensions: g1 70, g2 70, g3 90.
    expect(rankingOf(result, "model-g1").score).toBeCloseTo(70, 10);
    expect(rankingOf(result, "model-g2").score).toBeCloseTo(70, 10);
    expect(rankingOf(result, "model-g3").score).toBeCloseTo(90, 10);
    // g1/g2 tie at 70 and break by modelId ascending.
    expect(result.rankings.map((entry) => entry.modelId)).toEqual([
      "model-g3",
      "model-g1",
      "model-g2",
    ]);
  });

  test("unknown task types fall back to the general rule", () => {
    const candidates: ModelEntry[] = [
      { id: "model-x", benchmarks: { coding: 80, math: 60 } },
      { id: "model-y", benchmarks: { coding: 100, "swe-bench": 40 } },
    ];
    const unknown = rankModels(candidates, "quantum-widgets");
    const general = rankModels(candidates, "general");
    expect(unknown.taskType).toBe("quantum-widgets");
    expect(unknown.weights).toEqual(general.weights);
    expect(unknown.rankings).toEqual(general.rankings);
  });

  test("custom weights override the task-type defaults", () => {
    const mathStrong: ModelEntry = {
      id: "math-strong",
      benchmarks: { coding: 10, math: 95 },
    };
    const codingStrong: ModelEntry = {
      id: "coding-strong",
      benchmarks: { coding: 90, math: 10 },
    };
    const result = rankModels([codingStrong, mathStrong], "coding", {
      weights: { math: 1 },
    });
    expect(result.weights).toEqual({ math: 1 });
    expect(result.rankings.map((entry) => entry.modelId)).toEqual([
      "math-strong",
      "coding-strong",
    ]);
    expect(rankingOf(result, "math-strong").dimensionScores).toEqual({ math: 95 });
  });

  test("is pure and deterministic: inputs unmutated, repeat calls equal", () => {
    const candidates: ModelEntry[] = [
      { id: "model-b", benchmarks: { coding: 60 } },
      { id: "model-a", benchmarks: { coding: 90 } },
    ];
    const before = JSON.stringify(candidates);
    const first = rankModels(candidates, "coding");
    const second = rankModels(candidates, "coding");
    expect(JSON.stringify(candidates)).toBe(before);
    expect(candidates.map((entry) => entry.id)).toEqual(["model-b", "model-a"]);
    expect(first).toEqual(second);
  });
});

describe("rankModels filters", () => {
  test("a value exceeding a set ceiling filters the candidate out with a reason", () => {
    const result = rankModels([candidateA, candidateB], "coding", {
      filters: { maxInputUsdPerMillionTokens: 5 },
    });
    expect(result.filteredOut).toEqual([
      { modelId: "model-b", reasons: ["inputUsdPerMillionTokens 12 exceeds max 5"] },
    ]);
    expect(result.rankings.map((entry) => entry.modelId)).toEqual(["model-a"]);
  });

  test("a value exactly at the ceiling is kept", () => {
    const atMax: ModelEntry = {
      id: "at-max",
      benchmarks: { coding: 70 },
      cost: { inputUsdPerMillionTokens: 5 },
    };
    const result = rankModels([atMax], "coding", {
      filters: { maxInputUsdPerMillionTokens: 5 },
    });
    expect(result.filteredOut).toEqual([]);
    expect(result.rankings.map((entry) => entry.modelId)).toEqual(["at-max"]);
  });

  test("missing cost under a set filter filters the candidate out", () => {
    const noCost: ModelEntry = { id: "no-cost", benchmarks: { coding: 70 } };
    const partialCost: ModelEntry = {
      id: "partial-cost",
      benchmarks: { coding: 70 },
      cost: { outputUsdPerMillionTokens: 1 },
    };
    const result = rankModels([candidateA, noCost, partialCost], "coding", {
      filters: { maxInputUsdPerMillionTokens: 5 },
    });
    expect(result.filteredOut).toEqual([
      { modelId: "no-cost", reasons: ["missing cost.inputUsdPerMillionTokens"] },
      {
        modelId: "partial-cost",
        reasons: ["missing cost.inputUsdPerMillionTokens"],
      },
    ]);
    expect(result.rankings.map((entry) => entry.modelId)).toEqual(["model-a"]);
  });

  test("missing latency under a set latency filter filters the candidate out", () => {
    const noLatency: ModelEntry = {
      id: "no-latency",
      benchmarks: { coding: 70 },
      cost: { inputUsdPerMillionTokens: 1 },
    };
    const result = rankModels([noLatency], "coding", {
      filters: { maxTimeToFirstTokenMs: 250 },
    });
    expect(result.filteredOut).toEqual([
      {
        modelId: "no-latency",
        reasons: ["missing latency.timeToFirstTokenMs"],
      },
    ]);
    expect(result.rankings).toEqual([]);
  });

  test("multiple filter failures collect every reason in stable field order", () => {
    const bad: ModelEntry = {
      id: "bad",
      benchmarks: { coding: 70 },
      cost: { inputUsdPerMillionTokens: 12, outputUsdPerMillionTokens: 20 },
      latency: { timeToFirstTokenMs: 999 },
    };
    const result = rankModels([bad], "coding", {
      filters: {
        maxInputUsdPerMillionTokens: 5,
        maxOutputUsdPerMillionTokens: 10,
        maxPerRequestUsd: 1,
        maxTimeToFirstTokenMs: 250,
      },
    });
    expect(result.filteredOut).toEqual([
      {
        modelId: "bad",
        reasons: [
          "inputUsdPerMillionTokens 12 exceeds max 5",
          "outputUsdPerMillionTokens 20 exceeds max 10",
          "missing cost.perRequestUsd",
          "timeToFirstTokenMs 999 exceeds max 250",
        ],
      },
    ]);
  });
});

describe("buildCandidates", () => {
  test("merges registry entries, dedupes ids in first-occurrence order, bare entries otherwise", () => {
    const registry: ModelRegistry = {
      models: [
        { id: "model-b", benchmarks: { coding: 1 } },
        { id: "model-a", benchmarks: { coding: 2 } },
      ],
    };
    const candidates = buildCandidates(
      ["model-a", "missing-1", "model-b", "model-a", "missing-2", "missing-1"],
      registry,
    );
    expect(candidates).toEqual([
      { id: "model-a", benchmarks: { coding: 2 } },
      { id: "missing-1" },
      { id: "model-b", benchmarks: { coding: 1 } },
      { id: "missing-2" },
    ]);
    const bare = candidates[1];
    if (bare === undefined) {
      throw new Error("expected a bare candidate");
    }
    expect("benchmarks" in bare).toBe(false);
  });
});

describe("reachableModelIdsFromSources", () => {
  test("provider ids first, then Magpie ids, deduped in order", () => {
    const ids = reachableModelIdsFromSources({
      providerConfig: {
        endpoints: [
          {
            baseUrl: "https://one.example/v1",
            apiKey: "key-1",
            protocol: "openai-chat",
            models: ["m1", "m2"],
          },
          {
            name: "second",
            baseUrl: "https://two.example/v1",
            apiKey: "key-2",
            protocol: "anthropic-messages",
            models: ["m2", "m3"],
          },
        ],
      },
      magpieConfig: {
        baseUrl: "http://127.0.0.1:4000/v1",
        apiKey: "magpie-key",
        models: [{ id: "m3" }, { id: "m4" }, { id: "m1" }],
      },
    });
    expect(ids).toEqual(["m1", "m2", "m3", "m4"]);
  });

  test("absent and null sources contribute nothing", () => {
    expect(reachableModelIdsFromSources({})).toEqual([]);
    expect(
      reachableModelIdsFromSources({ providerConfig: null, magpieConfig: null }),
    ).toEqual([]);
    expect(
      reachableModelIdsFromSources({
        magpieConfig: {
          baseUrl: "http://127.0.0.1:4000/v1",
          apiKey: "magpie-key",
          models: [{ id: "only-magpie" }],
        },
      }),
    ).toEqual(["only-magpie"]);
  });
});

describe("toRankingEntries", () => {
  test("projects to the protocol shape, omitting score when undefined", () => {
    const result = rankModels(
      [
        { id: "scored", benchmarks: { coding: 50 } },
        { id: "unscored" },
      ],
      "coding",
    );
    const entries = toRankingEntries(result);
    expect(entries).toHaveLength(2);
    const scoredEntry = entries[0];
    const unscoredEntry = entries[1];
    if (scoredEntry === undefined || unscoredEntry === undefined) {
      throw new Error("expected two entries");
    }
    expect(scoredEntry.modelId).toBe("scored");
    expect(scoredEntry.rank).toBe(1);
    expect(scoredEntry.score).toBeCloseTo(50, 10);
    expect(unscoredEntry.modelId).toBe("unscored");
    expect(unscoredEntry.rank).toBe(2);
    expect("score" in unscoredEntry).toBe(false);
    expect(Object.keys(unscoredEntry).sort()).toEqual(["modelId", "rank"]);
  });
});

describe("createModelSelectorPicker", () => {
  test("picks the top-ranked model with pinned reasons (consumer contract shape)", async () => {
    const candidates: ModelEntry[] = [
      { id: "low", benchmarks: { coding: 60 } },
      { id: "top", benchmarks: { coding: 80 } },
    ];
    const picker: WorkerModelPicker = createModelSelectorPicker({
      candidates: () => candidates,
    });
    const pick = await picker({
      taskType: "coding",
      title: "Write the thing",
      workItemId: "work-1",
    });
    expect(pick.modelId).toBe("top");
    expect(pick.score).toBeCloseTo(80, 10);
    expect(pick.reasons).toEqual([
      'ranked #1 of 2 reachable models for "coding"',
      "composite score 80",
    ]);
    expect(pick.ranking).toEqual([
      { modelId: "top", rank: 1, score: 80 },
      { modelId: "low", rank: 2, score: 60 },
    ]);
  });

  test("reports filtered-out counts in the reasons", async () => {
    const candidates: ModelEntry[] = [
      { id: "cheap", benchmarks: { coding: 80 }, cost: { inputUsdPerMillionTokens: 2 } },
      { id: "pricey", benchmarks: { coding: 95 }, cost: { inputUsdPerMillionTokens: 12 } },
    ];
    const picker = createModelSelectorPicker({
      candidates: async () => candidates,
      filters: { maxInputUsdPerMillionTokens: 5 },
    });
    const pick = await picker({
      taskType: "coding",
      title: "Write the thing",
      workItemId: "work-2",
    });
    expect(pick.modelId).toBe("cheap");
    expect(pick.taskType).toBe("coding");
    expect(pick.reasons).toEqual([
      'ranked #1 of 1 reachable models for "coding"',
      "composite score 80",
      "1 model(s) filtered out by cost/latency limits",
    ]);
    expect(pick.filteredOut).toEqual([
      {
        modelId: "pricey",
        reasons: ["inputUsdPerMillionTokens 12 exceeds max 5"],
      },
    ]);
    expect(pick.ranking).toEqual([{ modelId: "cheap", rank: 1, score: 80 }]);
  });

  test("unscored pick: first reachable model, reason says so, no score key", async () => {
    const picker = createModelSelectorPicker({
      candidates: () => [{ id: "first" }, { id: "second" }],
    });
    const pick = await picker({
      taskType: "general",
      title: "Anything",
      workItemId: "work-3",
    });
    expect(pick.modelId).toBe("first");
    expect("score" in pick).toBe(false);
    expect(pick.reasons).toEqual([
      'ranked #1 of 2 reachable models for "general"',
      "no local scores; first reachable model",
    ]);
    expect(pick.ranking).toEqual([
      { modelId: "first", rank: 1 },
      { modelId: "second", rank: 2 },
    ]);
  });

  test("empty candidates throw the pinned error", async () => {
    const picker = createModelSelectorPicker({ candidates: () => [] });
    await expect(
      picker({ taskType: "coding", title: "x", workItemId: "work-4" }),
    ).rejects.toThrow("model-selector: no reachable models to pick from");
  });

  test("all candidates filtered out throw the same error", async () => {
    const picker = createModelSelectorPicker({
      candidates: () => [
        { id: "pricey", benchmarks: { coding: 95 }, cost: { inputUsdPerMillionTokens: 12 } },
      ],
      filters: { maxInputUsdPerMillionTokens: 5 },
    });
    await expect(
      picker({ taskType: "coding", title: "x", workItemId: "work-5" }),
    ).rejects.toThrow("model-selector: no reachable models to pick from");
  });
});
