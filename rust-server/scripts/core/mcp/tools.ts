import {z} from "zod";
import type {McpPermission} from "../../../../shared/mcpPermissions.js";

export const identifier = z.string().min(1).max(128);

function toolResult(name: string, value: unknown) {
	const text = JSON.stringify(value);
	// Preserve the complete SCAN reply (including every cursor) for the host chunk store.
	if (text.length > 96_000 && (name === "redis_scan_dbs" || name === "redis_scan_keys")) {
		return {scanText: text};
	}
	// Large tool results are often inserted verbatim into the AI conversation.
	const structuredContent = text.length > 96_000 ? {
		truncated: true,
		preview: text.slice(0, 48_000)
	} : value as Record<string, unknown>;
	return {
		structuredContent,
		content: [{type: "text" as const, text: JSON.stringify(structuredContent)}]
	};
}

interface McpServer {
	registerTool(name: string, info: {
		description: string;
		inputSchema: z.ZodObject;
		annotations: Record<string, boolean>;
	}, handler: (input: unknown, ctx: {mcpReq: {signal: AbortSignal}}) => Promise<unknown>): void;
}

export function toolRegistrar(server: McpServer, scopes: readonly string[]) {
	return <S extends z.ZodObject>(
		permission: McpPermission,
		name: string,
		description: string,
		inputSchema: S,
		run: (input: z.output<S>, signal: AbortSignal) => unknown,
		effect: "read" | "write" | "destructive" | "external" = "read"
	) => {
		if (!scopes.includes(permission)) return;
		const schema: z.ZodObject = inputSchema;
		server.registerTool(name, {
			description, inputSchema: schema,
			annotations: {
				readOnlyHint: effect === "read",
				destructiveHint: effect === "destructive" || effect === "external",
				openWorldHint: effect === "external" || name.startsWith("redis_")
			}
		}, async (input, ctx) => {
			try {
				return toolResult(name, await run(input as z.output<S>, ctx.mcpReq.signal));
			} catch (error) {
				const message = error instanceof Error ? error.message : "工具调用失败";
				return {isError: true, content: [{type: "text" as const, text: message.slice(0, 1000)}]};
			}
		});
	};
}

export type RegisterMcpTool = ReturnType<typeof toolRegistrar>;
