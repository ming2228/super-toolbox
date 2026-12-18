// Set once at startup. Account changes reload the page so pending writes retain their original scope.
let prefix = "";

export function initializeUserStorage(id: string) {
	prefix = id === "root" ? "" : `node-tools:user:${encodeURIComponent(id)}:`;
}

export const userStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
	getItem: key => localStorage.getItem(prefix + key),
	setItem: (key, value) => localStorage.setItem(prefix + key, value),
	removeItem: key => localStorage.removeItem(prefix + key),
};
