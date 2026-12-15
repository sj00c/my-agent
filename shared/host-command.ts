/**
 * How a bot's host_command calls are approved (Codex-style):
 * - `ask`: every command waits for the user.
 * - `sandbox`: runs without asking inside a macOS sandbox: writes only in the bot's work folders and temp folders, no
 *   internet except localhost, credentials unreadable. The model asks the user to run outside it.
 * - `full`: runs without asking, writing anywhere and using the internet, but still with credentials unreadable.
 * Without a sandbox (not macOS) every command asks. In every mode, risky commands (recursive delete, sudo, force push,
 * publishing, uploads, credential files, ...), received-mail turns and turns carrying outside data wait for the user.
 */
export type HostCommandMode = 'ask' | 'sandbox' | 'full';
export const hostCommandModes: HostCommandMode[] = ['ask', 'sandbox', 'full'];
/** Bots without a saved choice, including new ones. */
export const defaultHostCommandMode: HostCommandMode = 'sandbox';
export const MAX_WORK_FOLDERS = 10;
/**
 * `folders`: the bot's work folders (real paths), like a workspace in Claude Code or Codex. The first is the default cwd and
 * receives a copy of every result filed with `deliver` under `output/<day>/`; all of them are writable in the sandbox.
 */
export interface HostCommandPolicy { mode: HostCommandMode; folders: string[]; sandboxAvailable: boolean }
