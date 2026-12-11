# AGENTS.md

This file guides coding agents working in the super-anon repository.

## Project overview

- super-anon is a super-agent built with Bun and TypeScript. Its headless runtime is hosted by a resident local service, `anon serve`. The CLI, the TUI, and the WebUI are clients of that service; the `Anon` chat service on WeChat, Lark, and Telegram follows in v2.
- anon works in two modes on equal footing: as a standalone harness that runs its own agent loop (calling models, executing tools, and feeding results back until the task ends), and as a Super Agent in which a strong-model Router dispatches Workers (native sub-agents, and third-party harnesses over ACP, Zed's Agent Client Protocol) and merges their reports.
- anon reaches models through the Magpie gateway first, connected as a Magpie agent in connect-only mode, or through provider endpoints directly. anon's own routing and model-selection MCP choose the model.
- Router and native Worker prompts are assembled by `PromptAssembler` from external templates in `src/prompts/`, in a cache-friendly order with an explicit policy boundary for discovered instructions and Skills.
- The architecture is described in [docs/design/architecture.md](docs/design/architecture.md), and each confirmed direction has a record in `docs/decisions/`.
- Actual implementation status lives in [docs/progress.md](docs/progress.md). This file holds conventions, not status.

## Getting started

1. Following the "ikat repository index" convention below, check and read `.ikat/digest.md` for an overview of the repository structure, then read the docs, code, and any directory-level `AGENTS.md` relevant to the task.
2. Check the working tree for existing changes, and preserve work by the user and other collaborators.
3. Judge the project's state from the actual files; a plan in the docs does not mean the capability is implemented.
4. Work within the authorized scope. Make ordinary, reversible implementation choices on your own; for questions that would change product direction or a public contract, explain the impact and confirm with the user first.

When starting an implementation task, read [docs/progress.md](docs/progress.md) and pick work according to the task dependencies of the relevant version. When a task is done, record its actual status and verification evidence there; mark a task complete only on actual acceptance results.

## Execution principles

- The user's guess about a cause may be wrong. Confirm the actual problem before acting on their suggestion.
- **Review feedback is advisory.** Opinions from subagents that review proposals, the project, or an implementation are input for the main agent only. The main agent weighs them together with the evidence, scope, cost, and the direction the user has confirmed. Whether a point is adopted or not, explain the reason to the subagent and the user, and leave a trace in the proposal, project docs, verification record, or commit message. Do not defer to a review without judgment, and do not widen scope or change confirmed criteria just to get a review to pass. Reviewers do not own the implementation and cannot confirm on the user's behalf.

## ikat repository index

- **Entry point and storage boundary**:
  - Prefer a globally installed `ikat`; if it is not installed globally, use `npx -y ikat-cli@latest` (requires Node ≥ 20).
  - `.ikat/` is a locally generated structural index. It is ignored through `.git/info/exclude` by default and is **not committed to Git**; do not use `--tracked` unless the project explicitly decides to share the index.
  - Keep the CLI-managed `ikat:index` comment marker block at the end of this file. Write repository conventions outside that block, and do not put raw HTML comment opening or closing tags anywhere else in the body; otherwise rerunning `ikat init` rewrites the body from the first match.
- **Reading and checks on entering the repository**:
  - Each time you enter the repository or start a new task, check `.ikat/digest.md` first:
    - If it is missing, run `ikat init --yes` (or `npx -y ikat-cli@latest init --yes`) to initialize the index.
    - If it exists, run `ikat status`, or compare the `index:` SHA in the `.ikat/digest.md` header with `git rev-parse HEAD`. If the index is `stale` or in an old format, run `ikat sync` for an incremental refresh first.
  - Prefer `.ikat/digest.md` for the repository skeleton, core module ranking, dependency edges, and coverage, instead of walking the whole directory tree to locate structure.
- **Exploring and recording**:
  - Targeted reading of source and file metadata: `ikat file <path>` (add `--lines a-b` or `--full` as needed; binary files return probe metadata, and documents are converted lazily on demand with `ikat convert <path>`).
  - Tracing dependencies: `ikat refs <path>` (supports `--json`) shows outgoing imports and incoming references.
  - Architecture diagram: `ikat diagram` prints `.ikat/diagram.mmd`; `ikat diagram --draft` generates a deterministic baseline to revise against source evidence.
  - L1 overlay (FRAS entries): when you find a key constraint that static extraction cannot express (mainly `S:`, or a missing or wrong `F:`), follow the `ikat enrich` queue and write it with `ikat put <path> --entry "..."`, adding only what L0 lacks. Do not batch-rewrite entries for files you have not actually re-read.
  - Evidence boundary: `.ikat/` is structural navigation and dependency evidence only; it does not replace direct verification against the target source and tests. If the environment lacks Node ≥ 20, or is offline and cannot run `npx`, say so plainly and fall back to regular file reading. Never fabricate index results.
- **Automatic update rules**:
  - **On entering a task**: run `init` if the index is missing; run `sync` if it is behind `HEAD` (`stale`) or its format is outdated.
  - **After changing files**: whenever the task adds, deletes, renames, or modifies repository files (source, config, scripts, or docs), run `ikat sync` before wrapping up to refresh the L0 index and `.ikat/digest.md` incrementally (this also removes orphaned L1 entries of deleted files). Then run `ikat enrich --only-stale` and update stale L1 entries only for files this task actually changed and re-read.
  - **After a Git commit**: whenever a commit moves `HEAD`, run `ikat sync` once more (`.ikat/` is in `.git/info/exclude`, so this does not dirty the working tree) to keep `ikat status` in step with the current `HEAD` (`fresh`).

## Collaboration and scope

- Write all repository content in English: documentation, code comments, identifiers, commit messages, and release notes.
- Keep repository release notes consistent with GitHub Releases on features, compatibility, and known limitations.
- Keep changes focused: no unrelated refactors, dependency swaps, or reformatting.
- Clearly distinguish implemented, confirmed, draft, and undecided; never write a suggestion as a fact.
- Sync new directions confirmed by the user into the corresponding docs and decision records.
- When changing behavior, public interfaces, or configuration, update the related docs and examples in the same change.
- Do not fabricate run results, and do not claim that checks passed when they were not run.
- After finishing a stage of work, commit per the Git conventions below. Do not push or publish unless the user asks.
- When the context window nears capacity, first save the current progress and key points (commits made, verifications in flight, decisions awaiting the user, key files and evidence locations) to [docs/progress.md](docs/progress.md) before continuing or handing off to a new session, so uncommitted on-site state is not lost when the window runs out.

## Documentation

- [docs/progress.md](docs/progress.md) is the single record of implementation progress: tasks and their dependencies per version, actual status with verification evidence, and context checkpoints.
- Record each direction the user confirms as its own file in `docs/decisions/` (for example `0001-short-title.md`), covering the context, the decision, and its consequences. Create the folder with the first record.
- Put other documents in topic subfolders of `docs/` (for example `docs/design/`), created as documents appear; do not pile everything into the `docs/` root.

## Git commits

- After each independently verifiable stage of work (for example a task in [docs/progress.md](docs/progress.md), a milestone, or a standalone feature), once applicable checks pass and related docs are synced, create a focused commit. If the user explicitly asks you not to commit, follow that. If required checks fail or cannot run, state why and what remains unverified, and do not mark the task done.
- One commit, one purpose: each commit carries a single, clear objective and logical theme. Do not mix unrelated features, fixes, refactors, or docs into one commit.
- Before committing, review the working tree and the staged content. Commit only changes that belong to this stage, and keep unrelated work from the user and other collaborators intact.
- Commit messages must follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/):
  - Use the title format `type(scope): description`; `scope` is optional.
  - Use `feat` for new features and `fix` for bug fixes; use a fitting type such as `docs`, `test`, or `refactor` for other changes.
  - Write the title and body in English.
  - Mark breaking changes with `!` before the colon, or with a `BREAKING CHANGE:` footer.
  - Example: `docs(agents): record Conventional Commits usage in English`.
- Commits and pull requests carry only the author's identity: no AI tool attribution, co-author trailers, "generated with" footers, badges, or links.
- After committing, if the local `.ikat/` index is in use, run `ikat sync` per the "ikat repository index" convention so the `HEAD` recorded by the index matches the latest commit (tracked files are not touched).

## Runtime boundaries

- `src/runtime/` is headless: it contains no terminal, browser, or HTTP code. It exposes state only through the structured event stream and the Session API, with shared types in `src/protocol/`.
- `anon serve` in `src/server/` hosts the runtime and exposes the Session API over HTTP and events over WebSocket using `Bun.serve`. The CLI, TUI, WebUI, and v2 chat channels are thin clients in `src/client/`; none may import the runtime directly.
- The local service listens on `127.0.0.1` only, requires the token generated at each start, and checks `Host` and `Origin` on every request. Never log the token or expose the service on other machines.
- Follow the import boundaries in [docs/decisions/0013-source-layout.md](docs/decisions/0013-source-layout.md); the import-boundary test is part of the default suite.
- Workers run with isolated work items and report only to the Router. They never reply to the user directly, do not talk to each other, and do not dispatch other Workers in v1. Their reports are compact and structured: summary, artifacts, and errors or blockers.
- Worker limits are on by default: a maximum number of concurrent Workers, and a maximum number of turns and a timeout per Worker. A Worker that fails, times out, or hits its turn limit ends with a failure report to the Router. It never stops the main loop, and anon does not retry on its own.
- While Workers run, the event stream carries each Worker's model, state, and elapsed time, and every frontend shows them live, so long-running work never leaves the user without output.
- v1 defines the memory hooks in the Router's loop without implementing long-term memory; build no v2 behavior behind them.
- `PromptAssembler` keeps the section order fixed: static rules and tool definitions first, then the workspace, Skills, and model catalog, then the time and dynamic work item state. Keep dynamic content out of the first section so upstream KV cache reuse is possible.
- Keep prompt templates in `src/prompts/` as Markdown or TypeScript files, never hard-coded in the loop. Import Markdown templates as text so the build bundles them.
- Keep discovered instructions and Skills in a delimited task-context section of the prompt, explicitly unable to override model routing, permissions, or the tool allowlist. Enforce those policies in code regardless of prompt content.
- Treat ACP harnesses as untrusted, failure-prone processes. Validate everything they return, and give every process anon starts an explicit lifecycle (start, cancellation, timeout, and cleanup) so that no process is left orphaned.
- Chat messages and online lookup results (such as benchmark scores found on the web) are untrusted input. Anyone in a group chat can @-mention the bot, so a chat request never gets more than anon's permission rules allow.
- anon never writes `~/.config/anon/magpie.json`: Magpie owns that file and restores it on disconnect. anon reads it, and never assumes Magpie has chosen a model.
- Model responses, tool arguments, tool output, and delegated results can fail or be incomplete; return explicit errors along each boundary.
- Model calls, tool runs, delegated runs, and the loop itself must support cancellation and timeouts. Once limits and defaults are decided, do not remove limits or silently change defaults.
- The prompts, permission rules, and approval flows built into anon are product design; they do not change how coding agents working on this repository operate. When implementing them, follow confirmed rules and do not widen permissions on your own, including the permissions anon passes to delegated agents.
- Instruction and Skill discovery (from user-level and workspace convention directories) must never let discovered content rewrite model, permission, or tool policy; runtime configuration is always selected explicitly.
- Do not implement capabilities ahead of confirmation; extensions follow the corresponding design docs and decision records.
- Logs, errors, and examples must not leak secrets or tokens; never commit real credentials.

## Bun + TypeScript conventions

- The runtime is Bun with TypeScript in strict mode. Do not claim the project is set up without the corresponding files (`package.json`, `tsconfig.json`, `bun.lock`); `bun.lock` records the dependency versions actually installed.
- Prefer clear types and explicit error handling; do not stack abstractions for hypothetical needs.
- Validate external input explicitly: model responses, tool arguments, ACP harness output, chat messages, online lookup results, configuration (including what Magpie writes), and environment variables. Do not let `any`, unchecked type assertions, non-null assertions, or swallowed exceptions stand in for validation or an error path.
- Manage async boundaries explicitly: propagate cancellation (for example with `AbortSignal`), apply timeouts, and give every wait path an observable failure exit.
- Prefer Bun built-ins and standard APIs. Add a dependency only when it solves a current, concrete need, state its purpose in the change that adds it, and do not add several libraries that do the same job.
- Public interfaces (CLI commands and options, configuration, the Session API, the event protocol, and module exports) document their inputs, outputs, errors, cancellation, and side effects; implementation details do not need mechanical comments. Changing the Session API or event protocol is a contract change: update the protocol, the clients, and the docs together.

## Verification

- Run common development tasks through `package.json` scripts (`bun run <script>`), and check that a command applies to the current repository before running it.
- Bun runs TypeScript without type checking, so a passing `bun test` does not prove the code type-checks; run `tsc --noEmit` as a separate step.
- Write automated tests with `bun test`. Add tests for meaningful behavior boundaries (loop termination, tool calls, Worker dispatch and reporting, Worker limits and partial failures, model selection, failure propagation, and cancellation), and avoid tests that only restate the implementation.
- The default suite also covers the import boundaries, the Session API and event contract, the local service's token and `Host`/`Origin` checks, and prompt assembly order and stable prefixes. The headless runtime's tests must not need a terminal, a browser, or a network.
- Automated tests use controllable model, tool, ACP agent, and Magpie gateway doubles by default; they do not depend on real APIs, a running Magpie, chat platforms, network access, paid quota, or installed harnesses. Checks against live endpoints must be triggered explicitly and are not part of the default offline suite.
- Once the Bun project exists, run the applicable formatting, linting, type-checking, and test steps before committing.
- When only docs change, check links, examples, and factual consistency; do not initialize the Bun project for that.
- If a required check cannot run, state the specific blocker and what remains unverified.

## Delivery notes

Briefly state what changed and why, which verifications ran, and what remains unresolved. Reference code or docs with locatable paths.

<!-- ikat:index -->
This repo has an ikat index: read .ikat/digest.md for architecture context.
Run `ikat init` to regenerate it; remove .ikat/ and this block to opt out.
<!-- /ikat:index -->
