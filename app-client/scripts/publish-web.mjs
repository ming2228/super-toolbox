import {copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";

// A running server reads this directory directly. Publish the entry point last
// and let already-open tabs finish lazy imports from the previous build.
export function publishWeb(source, web) {
    const bundled = join(web, "bundled");
    const manifest = join(web, "..", ".web-assets.json");
    const files = dir => readdirSync(dir, {withFileTypes:true}).filter(file => file.isFile()).map(file => file.name).sort();
    const next = files(join(source, "bundled"));
    mkdirSync(bundled, {recursive:true});
    const existing = files(bundled);
    const previous = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : existing;

    for (const name of readdirSync(source)) {
        if (name === "index.html") continue;
        cpSync(join(source, name), join(web, name), {recursive:true, force:name !== "bundled"});
    }
    const staging = join(web, "..", ".web-index.tmp");
    copyFileSync(join(source, "index.html"), staging);
    renameSync(staging, join(web, "index.html"));

    if (existsSync(manifest) && JSON.stringify(next) === JSON.stringify(previous)) return;
    const keep = new Set([...next, ...previous]);
    for (const name of existing) {
        if (!keep.has(name) && /-[\w-]{8}\.[\w.]+$/.test(name)) unlinkSync(join(bundled, name));
    }
    writeFileSync(manifest + ".tmp", JSON.stringify(next));
    renameSync(manifest + ".tmp", manifest);
}
