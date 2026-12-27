// Keep writes for a document ordered, including the active-document preference.
export class EditorWrites {
	private pending = new Map<string, Promise<void>>();

	run(key: string, write: () => Promise<void>) {
		const previous = this.pending.get(key);
		const current = (previous ?? Promise.resolve()).catch(() => {}).then(write).finally(() => {
			if (this.pending.get(key) === current) this.pending.delete(key);
		});
		this.pending.set(key, current);
		return current;
	}
}
