/**
 * The shape of `~/.config/anon/magpie.json` (0003): the file Magpie writes
 * when anon is connected to its gateway, and restores on disconnect. anon
 * only reads it, never writes it. The exact keys Magpie writes are an open
 * question in 0003, so the reader in `./load.ts` is tolerant about aliases;
 * this is anon's canonical in-memory shape.
 */
import type { ModelProtocol } from "../model-access/types.ts";

export interface MagpieModel {
  id: string;
  protocol?: ModelProtocol;
}

export interface MagpieConfig {
  baseUrl: string;
  apiKey: string;
  models: readonly MagpieModel[];
}
