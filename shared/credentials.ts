/** Metadata shapes only. Secret values (passwords, app passwords) never appear here. */
/** Saved web login metadata. Username and password live only in Keychain; `usernameHint` shows at most the first two characters. */
export interface WebLoginInfo {
  id: string;
  label: string;
  /** Exact https origins where the login may be filled, e.g. https://nsso.kist.re.kr */
  origins: string[];
  /** True: every bot may use it. False: only `botIds` (which may become empty when those bots are deleted). */
  allBots: boolean;
  botIds: string[];
  usernameHint: string;
  updatedAt: string;
}
