// The QuickJS adapter exposes only these Git operations. The Rust host owns
// process limits and returns binary stdout as metadata and base64.
export interface Buffer {
	readonly length: number;
	readonly base64: string;
	readonly valid: boolean;
	readonly nul?: boolean;
	includes(byte: 0): boolean;
	toString(format?: "utf8" | "base64"): string;
}
export const Buffer: {
	alloc(length: 0): Buffer;
	from(text: string): Buffer;
	byteLength(text: string): number;
};
export class TextDecoder {
	decode(data: Buffer): string;
}
interface Hash {
	update(data: string | Buffer): this;
	digest(format: "hex"): string;
}
export function createHash(algorithm: "sha256"): Hash;
export function randomUUID(): string;
export function revealWorktree(path: string): void;

export function gitAuth(op: "credential" | "ssh", body: unknown): unknown;
interface GitResult<T> {
	warning?: string;
	credentialUsed?: boolean;
	identityStatus?: "verified" | "invalid" | "unverified";
	code: number;
	stdout: T;
	stderr: string;
}
export function execFile(file: "git", args: string[], options: {encoding: "buffer"}): Promise<GitResult<Buffer>>;
export function execFile(file: "git", args: string[], options?: {encoding?: "utf8"; indexFile?: string; remote?: unknown}): Promise<GitResult<string>>;
interface GitOutput {
	on(event: "data", listener: (chunk: string) => void): void;
}
export function spawn(file: "git", args: string[], indexFile?: string): {
	stdin: {end(input: string): void};
	stdout: GitOutput;
	stderr: GitOutput;
	on(event: "error", listener: (error: Error) => void): void;
	on(event: "close", listener: (code: number) => void): void;
};

export interface Stats {
	size: number;
	mtime: string | null;
	executable: boolean;
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}
declare const files: {
	readonly sep: string;
	resolve(...paths: string[]): string;
	join(...paths: string[]): string;
	dirname(path: string): string;
	basename(path: string): string;
	relative(from: string, to: string): string;
	isAbsolute(path: string): boolean;
	tmpdir(): string;
	realpathSync: { (path: string): string; native(path: string): string };
	existsSync(path: string): boolean;
	statSync(path: string): Stats;
	lstatSync(path: string): Stats;
	readlinkSync(path: string): string;
	readFileSync(path: string): Buffer;
	readFileSync(path: string, encoding: "utf8"): string;
	mkdirSync(path: string): void;
	mkdtempSync(): string;
	rmSync(path: string, options?: {recursive?: boolean; force?: true}): void;
	renameSync(from: string, to: string): void;
	symlinkSync(target: string, path: string): void;
	writeFileSync(path: string, data: Buffer, options?: {flag: "wx"; mode: 0o755 | 0o644}): void;
};
export default files;

export function workspaceStatus(root: string, mode: "browse" | "scope" | "poll", paths?: string[]): {raw: string; digest: string; large: boolean};
