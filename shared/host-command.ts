/**
 * How a bot's host_command calls are approved (Codex-style):
 * - `ask`: every command waits for the user.
 * - `sandbox`: runs without asking inside a macOS sandbox (writes only in the working folder and temp folders, no internet
 *   except localhost); the model asks the user to run outside it. Without a sandbox (not macOS) every command asks.
 * - `full`: runs without asking and without a sandbox.
 * In every mode, risky commands (recursive delete, sudo, force push, ...), received-mail turns and turns carrying outside
 * data still wait for the user.
 */
export type HostCommandMode = 'ask' | 'sandbox' | 'full';
export const hostCommandModes: HostCommandMode[] = ['ask', 'sandbox', 'full'];
/** Bots without a saved choice, including new ones. */
export const defaultHostCommandMode: HostCommandMode = 'sandbox';
export interface HostCommandPolicy { mode: HostCommandMode; sandboxAvailable: boolean }
