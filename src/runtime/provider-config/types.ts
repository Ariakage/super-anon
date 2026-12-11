import type { ModelEndpoint, ModelProtocol } from "../model-access/types.ts";

/**
 * Direct provider endpoint configuration (0009): when anon is not
 * connected to Magpie, users configure generic endpoints directly.
 * anon ships no vendor presets; each endpoint is a base URL, an API
 * key, the protocol it speaks, and the models reachable through it.
 */
export interface EndpointConfig {
  name?: string;
  baseUrl: string;
  apiKey: string;
  protocol: ModelProtocol;
  models: readonly string[];
}

export interface ProviderConfig {
  endpoints: readonly EndpointConfig[];
}

/** A model reachable through a configured endpoint, paired with that endpoint. */
export interface ReachableModel {
  model: string;
  endpoint: ModelEndpoint;
  endpointName?: string;
}
