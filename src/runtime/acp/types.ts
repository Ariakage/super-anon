/**
 * ACP Worker configuration (V1-06, decisions 0002, 0005 and 0010).
 *
 * anon acts as the ACP client and each third-party harness runs as an
 * ACP agent process that anon starts and owns. Permission requests
 * from a harness are decided under anon's own rules: the default
 * policy denies, and an explicit policy must opt in to allowing.
 */

/** How anon answers one harness permission request. */
export type AcpPermissionDecision = "allow" | "deny";

/** One permission option offered by the harness, mirrored for the policy. */
export interface AcpPermissionOptionInfo {
  optionId: string;
  kind: string;
  name?: string;
}

/** The information handed to an {@link AcpPermissionPolicy}. */
export interface AcpPermissionRequestInfo {
  sessionId: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  options: readonly AcpPermissionOptionInfo[];
}

/**
 * Decides a harness permission request. Returning `"allow"` selects
 * the harness's allow-once (or allow-always) option; anything else —
 * including a policy that throws — is treated as a denial.
 */
export type AcpPermissionPolicy = (
  info: AcpPermissionRequestInfo,
) => Promise<AcpPermissionDecision> | AcpPermissionDecision;

/** Dependencies for {@link createAcpWorkerRunner}. */
export interface AcpWorkerDeps {
  /** Launch command for the harness, for example `["codex-acp"]`. */
  command: readonly string[];
  /** Working directory for the harness process and its session. */
  cwd?: string;
  /** Extra environment variables for the harness process. */
  env?: Readonly<Record<string, string>>;
  /** Permission policy; defaults to denying every request. */
  permissionPolicy?: AcpPermissionPolicy;
  /** Harness name carried by Worker events for this runner. */
  harness?: string;
  /** How long to wait for the harness to answer `initialize`. */
  startupTimeoutMs?: number;
  now?: () => Date;
}
