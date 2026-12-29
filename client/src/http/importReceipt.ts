// The preview is transient and belongs only to this modal instance. Never
// write the receipt to localStorage, history, query strings or a global cache.
export class ImportReceipt {
	private token?: string;
	private generation = 0;
	private cancelRequest: (token: string) => Promise<unknown>;

	constructor(cancel: (token: string) => Promise<unknown>) {
		this.cancelRequest = cancel;
	}
	cancel = () => {
		const token = this.consume();
		if (token) void this.cancelRequest(token);
	};
	consume() {
		this.generation++;
		const token = this.token;
		this.token = undefined;
		return token;
	}
	begin() {
		this.cancel();
		const generation = this.generation;
		return (token?: string) => {
			if (generation !== this.generation) {
				if (token) void this.cancelRequest(token);
				return false;
			}
			this.token = token;
			return true;
		};
	}
}

export function commitSource<T extends object>(token: string | undefined, original: T) {
	return token ? {importReceipt: token} : original;
}
