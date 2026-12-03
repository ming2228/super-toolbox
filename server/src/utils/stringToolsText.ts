export function formatJsonText(input: string, space?: number): string {
	const indent = typeof space === "number" && space >= 0 ? space : 2;
	return JSON.stringify(JSON.parse(input), null, indent);
}

export function encodeBase64(input: string): string {
	return Buffer.from(input).toString("base64");
}

export function decodeBase64(input: string): string {
	return Buffer.from(input, "base64").toString("utf-8");
}
