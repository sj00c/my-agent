/**
 * How a bot's host_command and host_transfer calls are approved (Codex-style):
 * - `ask`: every call waits for the user.
 * - `sandbox`: commands run without asking inside a macOS sandbox: writes only in the bot's work folders and temp folders,
 *   no internet except localhost, credentials unreadable. The model may rerun one outside it (outsideSandbox) without asking.
 * - `full`: commands run without asking, writing anywhere and using the internet, with credentials unreadable (read-protect).
 * In every mode only these wait for the user: deleting commands (rm, find -delete, discarding git changes, force push,
 * disk erase, ...), host_transfer that overwrites an existing host file or copies a credential/.env/key file in,
 * received-mail turns and turns carrying outside data. Everything else, including sudo, publishing and uploads, runs unasked.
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
