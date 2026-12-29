// Run before service selection and session restoration. Values can contain arbitrary
// user data, so rename only the namespaces, never the contents of a saved value.
export function upgradeStorage(storage: Storage) {
	const marker = "super-toolbox:migrated:1.0.0";
	if (storage.getItem(marker)) return;
	const keys = Array.from({length: storage.length}, (_, i) => storage.key(i));
	for (const key of keys) {
		if (!key?.startsWith("node-tools:")) continue;
		const next = key.replace(/^node-tools:/, "super-toolbox:")
			.replace(/(:user:[^:]+:)node-tools:/, "$1super-toolbox:");
		const value = storage.getItem(key);
		if (value === null) continue;
		if (storage.getItem(next) === null) storage.setItem(next, value);
		// Never let logout or expiry resurrect credentials from the old namespace.
		if (key.startsWith("node-tools:account-session") || key.startsWith("node-tools:lan-receive-token")) {
			storage.removeItem(key);
		}
	}
	storage.setItem(marker, "1");
}

if (typeof window !== "undefined") {
	for (const name of ["localStorage","sessionStorage"] as const) {
		try { upgradeStorage(window[name]); }
		catch { console.warn("本地存储迁移未完成，请检查浏览器存储空间或权限。"); }
	}
}
