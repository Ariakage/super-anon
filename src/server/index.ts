/**
 * The resident local service behind `anon serve` (0012): HTTP handlers
 * for the Session API (`./http.ts`) and the `Bun.serve` binding with
 * single-instance state (`./serve.ts`).
 */
export * from "./composition.ts";
export * from "./webui.ts";
export * from "./http.ts";
export * from "./app.ts";
export * from "./serve.ts";
