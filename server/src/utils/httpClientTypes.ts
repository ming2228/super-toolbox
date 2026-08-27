export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type HttpBodyMode = "none" | "json" | "raw" | "urlencoded" | "multipart";
export type HttpAuthMode = "none" | "bearer" | "basic";

export type HttpKvItem = {key: string; value: string; enabled?: boolean};

export type HttpAuth = {token?: string; username?: string; password?: string};

export type HttpCollection = {
	id: string;
	name: string;
	mockEnabled: boolean;
	mockPort: number;
	updateAt: number;
};

export type HttpFolder = {
	id: string;
	collectionId: string;
	parentId: string | null;
	name: string;
	sortOrder: number;
	updateAt: number;
};

export type HttpRequest = {
	id: string;
	collectionId: string;
	folderId: string | null;
	name: string;
	method: HttpMethod;
	url: string;
	query: HttpKvItem[];
	headers: HttpKvItem[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: HttpAuth;
	preScript: string;
	postScript: string;
	description: string;
	exampleStatus: number | null;
	exampleHeaders: Record<string, string> | null;
	exampleBody: string | null;
	timeoutMs: number;
	updateAt: number;
};

export type HttpRequestCreate = {
	collectionId: string;
	folderId: string | null;
	name: string;
	method: string;
	url: string;
	query?: HttpKvItem[];
	headers?: HttpKvItem[];
	bodyMode?: HttpBodyMode;
	bodyText?: string;
	authMode?: HttpAuthMode;
	auth?: HttpAuth;
	preScript?: string;
	postScript?: string;
	description?: string;
	exampleStatus?: number | null;
	exampleHeaders?: Record<string, string> | null;
	exampleBody?: string | null;
	timeoutMs?: number;
};

export type HttpRequestPatch = Partial<Omit<HttpRequestCreate, "collectionId">>;

export type HttpEnvironment = {
	id: string;
	name: string;
	cookieAuto: boolean;
	updateAt: number;
};

export type HttpVarPublic = {
	key: string;
	isSecret: boolean;
	hasValue: boolean;
	value?: string;
};

export type HttpEnvVarPut = {
	environmentId: string;
	key: string;
	value: string;
	isSecret: boolean;
};

export type HttpCollectionVarPut = {
	collectionId: string;
	key: string;
	value: string;
	isSecret: boolean;
};

export type HttpVarRecord = {
	key: string;
	value: string;
	valueEnc: string;
	isSecret: boolean;
};
