/**
 * WebUI barrel: the DOM-free view model (`view.ts`, reused unchanged by
 * the React app) plus the React component. The browser entry point is
 * `main.tsx`, bundled from `index.html` (not re-exported here, so
 * importing this barrel never pulls in styles or `react-dom/client`).
 */
export * from "./view.ts";
export { WebUiApp, type WebUiClient } from "./App.tsx";
