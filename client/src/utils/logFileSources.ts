/// <reference lib="dom.asynciterable" />
import {isLogFile} from "./logAnalyzer";

type FilePickers = {
	showDirectoryPicker?: (options: {
		mode: "readwrite";
		startIn?: FileSystemFileHandle;
	}) => Promise<FileSystemDirectoryHandle>;
	showOpenFilePicker?: (options: {
		multiple: boolean;
		types: {description: string; accept: Record<string, string[]>}[];
		excludeAcceptAllOption: boolean;
	}) => Promise<FileSystemFileHandle[]>;
};

export type LogSource = {
	mode: "directory" | "file";
	label: string;
	directory: FileSystemDirectoryHandle;
	entries: {path: string; file: File}[];
};

const byPath = new Intl.Collator("zh-CN", {numeric: true});

export const logFilePickers = window as Window & FilePickers;

async function listLogs(directory: FileSystemDirectoryHandle, prefix = ""): Promise<LogSource["entries"]> {
	const entries: LogSource["entries"] = [];
	for await (const handle of directory.values()) {
		if (handle.kind === "directory") {
			for (const entry of await listLogs(handle as FileSystemDirectoryHandle, prefix + handle.name + "/")) {
				entries.push(entry);
			}
		} else if (isLogFile(handle.name)) {
			entries.push({path: prefix + handle.name, file: await (handle as FileSystemFileHandle).getFile()});
		}
	}
	return entries;
}

async function readLogDirectory(directory: FileSystemDirectoryHandle): Promise<LogSource> {
	const entries = await listLogs(directory);
	if (!entries.length) throw new Error("所选文件夹里没有 .txt 或 .log 文件");
	entries.sort((a, b) => byPath.compare(a.path, b.path));
	return {mode: "directory", label: directory.name, directory, entries};
}

export async function openLogDirectory(): Promise<LogSource> {
	return readLogDirectory(await logFilePickers.showDirectoryPicker!({mode: "readwrite"}));
}

export async function pickLogFile(): Promise<FileSystemFileHandle> {
	const [handle] = await logFilePickers.showOpenFilePicker!({
		multiple: false,
		types: [{description: "日志文件", accept: {"text/plain": [".txt", ".log"]}}],
		excludeAcceptAllOption: true,
	});
	if (!handle || !isLogFile(handle.name)) throw new Error("请选择 .txt 或 .log 文件");
	return handle;
}

export async function openLogFile(handle: FileSystemFileHandle): Promise<LogSource> {
	const directory = await logFilePickers.showDirectoryPicker!({mode: "readwrite", startIn: handle});
	const path = await directory.resolve(handle);
	if (path?.length !== 1) throw new Error("请选择该日志文件直接所在的文件夹");
	const file = await handle.getFile();
	return {mode: "file", label: file.name, directory, entries: [{path: file.name, file}]};
}

export async function refreshLogSource(source: LogSource): Promise<LogSource> {
	if (source.mode === "directory") return readLogDirectory(source.directory);
	const {path} = source.entries[0];
	const handle = await source.directory.getFileHandle(path);
	return {...source, entries: [{path, file: await handle.getFile()}]};
}
