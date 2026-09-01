import {BlobReader, BlobWriter, ZipWriter, configure} from "@zip.js/zip.js";
configure({useWebWorkers: false});

export async function buildInboxZipBlob(
	entries: Array<{file: File; relativePath: string}>
): Promise<Blob> {
	const writer = new BlobWriter("application/zip");
	const zip = new ZipWriter(writer);
	try {
		for (const e of entries) {
			await zip.add(e.relativePath.replace(/\\/g, "/"), new BlobReader(e.file));
		}
		await zip.close();
	} catch (err) {
		try {
			await zip.close();
		} catch {
			/* ignore */
		}
		throw err;
	}
	return writer.getData();
}
