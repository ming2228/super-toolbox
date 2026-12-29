// Set once at startup. Account changes reload the page so pending writes retain their original scope.
let prefix = "";
let accountId = "";
export const isRootAccount = () => accountId === "root";

export function userPrefix(id: string, service = "local") {
	const scope = service === "local" ? "super-toolbox:" : "super-toolbox:service:" + service + ":";
	return scope + "user:" + encodeURIComponent(id) + ":";
}

export function initializeUserStorage(id: string, preserveLegacyRoot = true, service = "local") {
	accountId = id;
	prefix = service === "local" && preserveLegacyRoot && id === "root" ? "" : userPrefix(id, service);
}

export const userStorageKey = (key: string) => prefix + key;

export const userStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
	getItem: key => localStorage.getItem(prefix + key),
	setItem: (key, value) => localStorage.setItem(prefix + key, value),
	removeItem: key => localStorage.removeItem(prefix + key),
};
