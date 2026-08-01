import crypto from "crypto";
import fs from "fs";

export function md5File(absPath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("md5");
		const stream = fs.createReadStream(absPath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}
