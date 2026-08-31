type Listener = () => void;

const listeners = new Set<Listener>();

export function subscribeVaultStatusChanged(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function notifyVaultStatusChanged(): void {
	for (const listener of [...listeners]) {
		listener();
	}
}
