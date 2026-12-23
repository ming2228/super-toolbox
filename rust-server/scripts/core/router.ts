// Request and response surface provided by storage/main.js inside QuickJS.
type Route = {Params?: Record<string, string>; Querystring?: Record<string, string | undefined>; Body?: unknown};
export type RouteRequest<R extends Route = Route> = {
	localRoot?: boolean;
	gitAdmin?: boolean;
	method: string;
	protocol: string;
	headers: Record<string, string | undefined>;
	params: NonNullable<R["Params"]>;
	query: NonNullable<R["Querystring"]>;
	body: R["Body"];
};
type RouteReply = {
	header(name: string, value: string): void;
	send(value: unknown): unknown;
};
type Handler<R extends Route> = (request: RouteRequest<R>, reply: RouteReply) => unknown;
interface Register {
	<R extends Route = Route>(path: string, handler: Handler<R>): void;
	<R extends Route = Route>(path: string, options: {bodyLimit: number}, handler: Handler<R>): void;
}
export interface Router {
	get: Register;
	put: Register;
	post: Register;
	patch: Register;
	delete: Register;
	addHook(event: "onRequest", handler: Handler<Route>): void;
	setErrorHandler(handler: (error: unknown, request: RouteRequest, reply: RouteReply) => unknown): void;
}
