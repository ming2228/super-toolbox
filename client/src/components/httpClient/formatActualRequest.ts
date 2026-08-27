export type ActualRequestView = {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: string;
};

export function formatActualRequest(req: ActualRequestView): string {
	const lines = [`${req.method} ${req.url}`];
	for (const [key, value] of Object.entries(req.headers)) {
		lines.push(`${key}: ${value}`);
	}
	if (req.body) {
		lines.push("", req.body);
	}
	return lines.join("\n");
}
