import {ConsoleStdout, File, OpenFile, PreopenDirectory, WASI} from "@bjorn3/browser_wasi_shim";

type Language = "python" | "ruby" | "php";
const marker = "\n__TOOLBOX_RESULT__";
// The worker only reaches this loader after the selected WASM has been verified.
// Separate imports prevent an optional language from pulling in the other adapters.
export async function loadProgram(language: Language) {
	switch (language) {
		case "python": return (await import("./pythonScript.ts")).pythonScript;
		case "ruby": return (await import("./rubyScript.ts")).rubyScript;
		case "php": return (await import("./phpScript.ts")).phpScript;
	}
}

// These pinned modules each define one unbounded linear memory. Add a 128 MiB
// maximum (2048 pages, unsigned LEB128) before instantiation, after verification.
export function boundedModule(bytes:ArrayBuffer) {
	const input = new Uint8Array(bytes);
	let pos = 8;
	while (pos < input.length) {
		const section = input[pos++];
		let size = 0;
		for (let shift = 0; ; shift += 7) {
			if (shift > 28 || pos >= input.length) throw Error("无效的 WASM 文件");
			const byte = input[pos++];
			size += (byte & 127) * 2 ** shift;
			if (byte < 128) break;
		}
		if (section === 5) {
			if (size !== 4 || input[pos-1] !== 4 || input[pos] !== 1 || input[pos+1] !== 0) break;
			const output = new Uint8Array(bytes.byteLength + 2);
			output.set(input.subarray(0,pos+size));
			output[pos-1] = size + 2;
			output[pos+1] = 1;
			output.set([0x80, 0x10],pos+size);
			output.set(input.subarray(pos+size), pos+size+2);
			return new WebAssembly.Module(output);
		}
		pos += size;
	}
	throw Error("不支持的运行环境内存配置");
}

export function wasiScript(program: Awaited<ReturnType<typeof loadProgram>>, bytes:ArrayBuffer, code:string, source:string, logs:string[]) {
	return wasiSession(program,bytes)(code,source,logs);
}

export function wasiSession(program:Awaited<ReturnType<typeof loadProgram>>, bytes:ArrayBuffer) {
	// Share compiled instructions only. Each call owns its memory, files and IO.
	const module = boundedModule(bytes);
	return (code:string, source:string, logs:string[] = []) => runWasi(program,module,code,source,logs);
}

function runWasi(program:Awaited<ReturnType<typeof loadProgram>>, module:WebAssembly.Module, code:string, source:string, logs:string[]) {
	const {command,name,header,footer} = program;
	const language = command[0];
	const body = language === "python" ? JSON.stringify(code) : code;
	const file = (text:string) => new File(new TextEncoder().encode(text), {readonly:true});
	const root = new PreopenDirectory("/",new Map([[name,file(header+body+footer)],["data.json",file(source)]]));
	const capture = (limit:number) => {
		let length = 0;
		let text = "";
		const decoder = new TextDecoder();
		const fd = new ConsoleStdout(chunk => {
			length += chunk.byteLength;
			if (length > limit) throw Error("脚本输出过大");
			text += decoder.decode(chunk, {stream:true});
		});
		return {fd, read:() => text + decoder.decode()};
	};
	const stdout = capture(32 * 1024 * 1024);
	const stderr = capture(128 * 1024);
	const env = language === "php" ? ["REDIRECT_STATUS=200", "SCRIPT_FILENAME=/script.php"] : [];
	const wasi = new WASI(command,env,[new OpenFile(file("")),stdout.fd,stderr.fd,root],{debug:false});
	// Only the script and input may be opened. In particular, never allow the
	// guest to allocate host memory by extending a virtual file.
	const api = wasi.wasiImport;
	const open = api.path_open;
	api.path_open = (...args) => (args[4] & 9) || wasi.fds.length >= 512 ? 63 : open(...args);
	for (const op of ["fd_allocate", "fd_filestat_set_size", "fd_pwrite", "fd_renumber",
		"path_create_directory", "path_link", "path_rename", "path_symlink", "path_unlink_file", "path_remove_directory"]) {
		api[op] = () => 63;
	}
	const instance = new WebAssembly.Instance(module, {wasi_snapshot_preview1:wasi.wasiImport});
	const status = wasi.start(instance as Parameters<WASI["start"]>[0]);
	const output = stdout.read();
	const error = stderr.read().trim();
	const split = output.lastIndexOf(marker);
	const log = (split < 0 ? output : output.slice(0,split)).trimEnd();
	if (log) logs.push(...log.slice(0,100000).split("\n").slice(0,100));
	if (status || split < 0) {
		const detail = (error || log || "脚本未返回 JSON").slice(-3000).replace(/\x1b\[[0-9;]*m/g, "");
		const location = [...detail.matchAll(/script\.(?:py|php|rb)(?::|", line | on line )(\d+)/g)].at(language === "ruby" ? 0 : -1);
		const line = location ? Math.max(1,Number(location[1])-(header.split("\n").length-1)) : undefined;
		throw Object.assign(Error(detail), {line});
	}
	if (error) logs.push(error.slice(0,2000));
	return output.slice(split+marker.length).trim();
}
