import fs from "fs";
import path from "path";
import {Uint8ArrayReader, Uint8ArrayWriter, ZipReader, configure} from "@zip.js/zip.js";
import {requireInboxEnabled, requireInboxStoragePath, resolveInboxWriteAbs} from "./lanReceiveInbox.js";

configure({useWebWorkers: false});

function cleanupExtract(written: string[], touchedDirs: string[], storagePath: string) {
	for (const dest of written) {
		try {
			fs.unlinkSync(dest);
		} catch {
			/* ignore */
		}
	}
	const dirs = new Set<string>();
	const root = path.resolve(storagePath);
	for (const start of touchedDirs) {
		let dir = path.resolve(start);
		while (dir.startsWith(root) && dir !== root) {
			dirs.add(dir);
			dir = path.dirname(dir);
		}
	}
	for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
		try {
			fs.rmdirSync(dir);
		} catch {
			/* not empty or missing */
		}
	}
}

export async function extractInboxZipBuffer(bytes: Uint8Array): Promise<{names: string[]}> {
	requireInboxEnabled();
	const storagePath = requireInboxStoragePath();
	const written: string[] = [];
	const touchedDirs: string[] = [];
	const names: string[] = [];
	let reader: ZipReader<Uint8Array> | undefined;
	try {
		reader = new ZipReader(new Uint8ArrayReader(bytes));
		const entries = await reader.getEntries({filenameValidation: "tolerant"});
		for (const entry of entries) {
			if (entry.directory || !entry.getData) continue;
			const filename = entry.filename.replace(/\\/g, "/");
			const dest = resolveInboxWriteAbs(path.basename(filename), filename);
			touchedDirs.push(path.dirname(dest));
			const data = await entry.getData(new Uint8ArrayWriter());
			fs.writeFileSync(dest, Buffer.from(data));
			written.push(dest);
			names.push(path.relative(storagePath, dest).split(path.sep).join("/"));
		}
		return {names};
	} catch (err) {
		cleanupExtract(written, touchedDirs, storagePath);
		throw err;
	} finally {
		if (reader) {
			try {
				await reader.close();
			} catch {
				/* ignore */
			}
		}
	}
}
