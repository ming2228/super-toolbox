export class SourceDownloads {
	private readonly pending = new Map<string, Promise<string>>();
	private readonly attempted = new Set<string>();

	request(coordinate: string, automatic: boolean, download: () => Promise<AppClient.Result<boolean>>) {
		const pending = this.pending.get(coordinate);
		if (pending) return pending;
		if (automatic && this.attempted.has(coordinate)) return;
		this.attempted.add(coordinate);
		const request = download().then(response =>
			response.success && response.result ? "" : response.success ? "源码下载失败" : response.message || "源码下载失败"
		).finally(() => this.pending.delete(coordinate));
		this.pending.set(coordinate, request);
		return request;
	}
}
