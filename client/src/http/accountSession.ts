// Only the current document holds this generation. A stale request after a user switch must fail.
export let accountSession = "";
export function setAccountSession(token: string) {
 accountSession = token;
}
