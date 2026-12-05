export enum SandboxType {
  NONE = "none",
  MACOS_SEATBELT = "macos.seatbelt",
  LINUX_LANDLOCK = "linux.landlock",
}

export type ExecInput = {
  cmd: Array<string>;
  workdir: string | undefined;
  timeoutInMillis: number | undefined;
};

/**
 * Result of executing a command. Caller is responsible for checking `code` to
 * determine whether the command was successful.
 */
export type ExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  /**
   * For `apply_patch`, path -> backup content (null if the file didn't exist
   * before the patch). Used to revert the change (e.g. `/undo`).
   */
  backups?: Record<string, string | null>;
  /** For `apply_patch`, whether the patch was applied. */
  success?: boolean;
  /** For `apply_patch`, amount of fuzz used when matching context. */
  fuzz?: number;
};

/**
 * Value to use with the `metadata` field of a `ResponseItem` whose type is
 * `function_call_output`.
 */
export type ExecOutputMetadata = {
  exit_code: number;
  duration_seconds: number;
  working_directory?: string;
};
