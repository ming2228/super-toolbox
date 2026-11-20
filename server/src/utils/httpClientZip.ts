import {
	BlobReader,
	BlobWriter,
	TextReader,
	TextWriter,
	ZipReader,
	ZipWriter,
	configure
} from "@zip.js/zip.js";

configure({useWebWorkers: false});

const ZIP_OPTS = {password: "", encryptionStrength: 3 as const, useWebWorkers: false};

export function httpIoError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function zipOptions(password: string) {
	return {...ZIP_OPTS, password};
}

export async function writeEncryptedZip(
	files: {name: string; text: string}[],
	password: string
): Promise<Uint8Array> {
	const blobWriter = new BlobWriter("application/zip");
	const zipWriter = new ZipWriter(blobWriter, zipOptions(password));
	try {
		for (const file of files) {
			await zipWriter.add(file.name, new TextReader(file.text), zipOptions(password));
		}
		await zipWriter.close();
	} catch (err) {
		try {
			await zipWriter.close();
		} catch {
			/* ignore */
		}
		throw err;
	}
	const blob = await blobWriter.getData();
	return new Uint8Array(await blob.arrayBuffer());
}

async function readZip(
	bytes: Uint8Array,
	password: string
): Promise<{filename: string; text: string}[]> {
	let reader: ZipReader<Blob> | undefined;
	try {
		reader = new ZipReader(new BlobReader(new Blob([new Uint8Array(bytes)])), zipOptions(password));
		const entries = await reader.getEntries();
		const files: {filename: string; text: string}[] = [];
		for (const entry of entries) {
			if (entry.directory) continue;
			const text = await entry.getData(new TextWriter(), zipOptions(password));
			files.push({filename: entry.filename, text});
		}
		return files;
	} catch (err) {
		if ((err as {statusCode?: number}).statusCode) throw err;
		throw httpIoError(400, "密码不正确或解压失败");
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

/** password 空：按无密码 zip 读；失败再当单文件 UTF-8 文本（filename = "import.json"）。 */
export async function readImportBytes(
	bytes: Uint8Array,
	password?: string
): Promise<{filename: string; text: string}[]> {
	if (password) {
		return readZip(bytes, password);
	}
	if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
		return readZip(bytes, "");
	}
	const text = new TextDecoder().decode(bytes);
	return [{filename: "import.json", text}];
}
