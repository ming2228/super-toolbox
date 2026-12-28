// Build-time only. Pack the exact same FP16 models on Windows and macOS.
import {createHash} from "node:crypto";
import {copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const revision = "664a945953e46186b37203fa4902a20d60a32809";
export const models = JSON.parse(readFileSync(new URL("../../rust-server/src/ai/ppocr-v6.json", import.meta.url), "utf8"));
const matches = (bytes, hash) => createHash("sha256").update(bytes).digest("hex") === hash;

export async function prepareOcr(desktop) {
    const dir = path.join(desktop, "src-tauri/gen/ocr");
    mkdirSync(dir, {recursive:true});
    for (const [name, hash] of Object.entries(models)) {
        const file = path.join(dir, name);
        if (existsSync(file) && matches(readFileSync(file), hash)) continue;
        console.log("Downloading PP-OCRv6 Medium:", name);
        const url = "https://raw.githubusercontent.com/zibo-chen/ocr-rs/" + revision + "/models/" + name;
        const response = await fetch(url, {signal:AbortSignal.timeout(180000)});
        if (!response.ok) throw Error("Cannot fetch " + name + ": HTTP " + response.status);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!matches(bytes, hash)) throw Error("Invalid OCR model checksum: " + name);
        writeFileSync(file + ".part", bytes);
        renameSync(file + ".part", file);
    }
    copyFileSync(path.join(desktop, "scripts/ocr-notices.txt"), path.join(dir, "NOTICE.txt"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await prepareOcr(fileURLToPath(new URL("../", import.meta.url)));
}
