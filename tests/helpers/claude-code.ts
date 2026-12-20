/**
 * Claude Code request shapes for tests. Claude Code sends `metadata.user_id` on every Messages
 * request: `user_<64-hex device/user hash>_account_<account uuid, or empty>_session_<session uuid>`.
 * The values here are made up; none is a real account.
 */

export const DEVICE_HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
export const ACCOUNT_UUID = "0c6a1b7e-4d2f-4a8b-9e31-5f7d2c8a4b19";
export const SESSION_A = "3f2b9c1e-7a4d-4e8b-9c2a-5d6e7f8a9b0c";
export const SESSION_B = "b5e8d2a4-1c3f-4e6a-8b7d-9f0a1c2e3d4b";

/** Claude Code's `metadata.user_id` for a session (the account part may be empty). */
export function claudeCodeUserId(session: string, account: string = ACCOUNT_UUID): string {
  return `user_${DEVICE_HASH}_account_${account}_session_${session}`;
}

export function claudeCodeMetadata(session: string, account?: string): { user_id: string } {
  return { user_id: claudeCodeUserId(session, account) };
}

/** Claude Code's own continuation wording (see SUMMARY_ENVELOPE in src/diff/compaction.ts). */
export const CC_SUMMARY_OPENING =
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:";
