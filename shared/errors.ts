// The message of a caught value (`catch (e)` is `unknown`): an Error's message, else the value
// as text. For messages shown to the user or stored on a failed run.
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// The `code` of a Node.js system error ('ENOENT', 'EEXIST', …) or of an error that carries one.
export const errorCode = (e: unknown): string | undefined =>
  e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined;
