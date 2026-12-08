import {lookup} from "node:dns";
import {BlockList, isIP, type LookupFunction} from "node:net";
import type {FastifyRequest} from "fastify";
import {Agent} from "undici";
import {isLoopbackProxyAddress} from "./lanReceiveInbox.js";

export type HttpNetworkAccess = "allow-loopback" | "deny-loopback";

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");

const local = new BlockList();
local.addSubnet("10.0.0.0", 8);
local.addSubnet("172.16.0.0", 12);
local.addSubnet("192.168.0.0", 16);
local.addSubnet("169.254.0.0", 16);
local.addSubnet("fc00::", 7, "ipv6");
local.addSubnet("fe80::", 10, "ipv6");

const unspecified = new BlockList();
unspecified.addAddress("0.0.0.0");
unspecified.addAddress("::", "ipv6");

function matches(list: BlockList, address: string): boolean {
	const family = isIP(address);
	return family !== 0 && list.check(address, family === 6 ? "ipv6" : "ipv4");
}

export function createHttpClientAccessResolver(proxyAddresses?: string) {
	const proxies = new BlockList();
	for (const address of proxyAddresses?.split(",").map(value => value.trim()).filter(Boolean) ?? []) {
		const family = isIP(address);
		if (family === 0) throw new Error("NODE_TOOLS_HTTP_TRUSTED_PROXIES 必须填写逗号分隔的代理 IP 地址");
		proxies.addAddress(address, family === 6 ? "ipv6" : "ipv4");
	}
	const isProxy = proxyAddresses === undefined ? isLoopbackProxyAddress
		: (ip: string) => matches(proxies, ip);

	return (request: Pick<FastifyRequest, "raw" | "headers">): HttpNetworkAccess => {
		let address = request.raw.socket.remoteAddress;
		if (!address) return "deny-loopback";
		const forwarded = request.headers["x-forwarded-for"];
		const hops = typeof forwarded === "string" ? forwarded.split(",") : [];
		if (proxyAddresses !== undefined || forwarded) {
			// Walk from the socket peer to the first address outside the trusted proxies.
			while (isProxy(address)) {
				const previous = hops.pop()?.trim();
				if (!previous || !isIP(previous)) return "deny-loopback";
				address = previous;
			}
		}
		return matches(loopback, address) || matches(local, address) ? "allow-loopback" : "deny-loopback";
	};
}

export const httpClientAccessFromRequest = createHttpClientAccessResolver(process.env.NODE_TOOLS_HTTP_TRUSTED_PROXIES);

export class HttpLoopbackDenied extends Error {
	readonly statusCode = 403;

	constructor() {
		super("当前客户端无法通过服务端访问回环地址");
	}
}

function isLoopbackTarget(address: string): boolean {
	// Unspecified addresses can also connect back to the current machine.
	return matches(loopback, address) || matches(unspecified, address);
}

export function checkHttpDestination(url: URL, access?: HttpNetworkAccess): void {
	if (access !== "deny-loopback") return;
	const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (hostname === "localhost" || hostname.endsWith(".localhost") || isLoopbackTarget(hostname)) {
		throw new HttpLoopbackDenied();
	}
}

export const lookupWithoutLoopback: LookupFunction = (hostname, options, callback) => {
	lookup(hostname, {...options, all: true}, (error, addresses) => {
		if (error) return callback(error, "", 0);
		const allowed = addresses.filter(({address}) => !isLoopbackTarget(address));
		if (addresses.length > 0 && allowed.length === 0) return callback(new HttpLoopbackDenied(), "", 0);
		if (options.all) return callback(null, allowed);
		const first = allowed[0];
		return callback(null, first?.address ?? "", first?.family ?? 0);
	});
};

const publicDispatcher = new Agent({connect: {lookup: lookupWithoutLoopback}});

export async function fetchHttpDestination(url: URL, options: RequestInit, access?: HttpNetworkAccess): Promise<Response> {
	checkHttpDestination(url, access);
	const init = {...options, redirect: "manual" as const,
		...(access === "deny-loopback" ? {dispatcher: publicDispatcher} : {})};
	try {
		return await fetch(url, init);
	} catch (error) {
		if (error instanceof Error && error.cause instanceof HttpLoopbackDenied) throw error.cause;
		throw error;
	}
}
