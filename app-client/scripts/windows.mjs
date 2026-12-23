import {execFileSync} from "node:child_process";
import {copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from "node:fs";
import path from "node:path";

// The Tauri 3 alpha bundler expects obsolete CEF DLLs. Use the runtime
// shipped by cef-dll-sys alongside the executable instead.
export function buildWindowsInstaller(desktop, target, media) {
    const release = path.join(target, "release");
    const config = JSON.parse(readFileSync(path.join(desktop, "src-tauri/tauri.conf.json"), "utf8"));
    const arch = {"34404":"x64", "43620":"arm64"};
    const binary = path.join(release, "super-toolbox.exe");
    const exe = readFileSync(binary);
    const cpu = arch[exe.readUInt16LE(exe.readUInt32LE(60) + 4)];
    if (!cpu) throw Error("Unsupported Windows executable architecture");
    const out = path.join(release, "bundle/nsis");
    mkdirSync(out, {recursive:true});
    const temp = mkdtempSync(path.join(out, "build-"));
    const stage = path.join(temp, "files");
    const installer = path.join(out, config.productName + "_" + config.version + "_" + cpu + "-setup.exe");
    try {
        mkdirSync(stage);
        copyFileSync(binary, path.join(stage, config.productName + ".exe"));
        for (const name of readdirSync(release)) {
            if (/^(CREDITS\.html|vk_swiftshader_icd\.json)$|\.(dll|pak|dat|bin)$/i.test(name))
                copyFileSync(path.join(release, name), path.join(stage, name));
        }
        cpSync(path.join(release, "locales"), path.join(stage, "locales"), {recursive:true});
        cpSync(path.join(desktop, "dist"), path.join(stage, "web"), {recursive:true});
        if (existsSync(media)) {
            mkdirSync(path.join(stage, "media"));
            copyFileSync(media, path.join(stage, "media/ffmpeg.exe"));
            const license = path.join(path.dirname(media), "LICENSE");
            if (existsSync(license)) copyFileSync(license, path.join(stage, "media/LICENSE"));
        }
        const redist = process.env.VCINSTALLDIR && path.join(process.env.VCINSTALLDIR, "Redist/MSVC");
        const crt = (process.env.SUPER_TOOLBOX_VC_CRT ?? process.env.NODE_TOOLS_VC_CRT) || (redist && existsSync(redist) &&
            readdirSync(redist).sort((a,b) => b.localeCompare(a, "en", {numeric:true}))
                .map(version => path.join(redist, version, cpu, "Microsoft.VC143.CRT"))
                .find(dir => existsSync(dir)));
        if (crt) for (const dll of readdirSync(crt).filter(x => x.endsWith(".dll")))
            copyFileSync(path.join(crt, dll), path.join(stage, dll));
        for (const file of ["libcef.dll", "icudtl.dat", "resources.pak", "web/index.html", "web/web-build.txt"])
            if (!statSync(path.join(stage, file)).size) throw Error("Empty file: " + file);

        const remove = path.join(temp, "remove.nsh");
        const {commands, size} = removalList(stage);
        writeFileSync(remove, "\uFEFF" + commands.join("\r\n"));
        const cached = path.join(process.env.LOCALAPPDATA, "tauri/NSIS/makensis.exe");
        const compiler = process.env.MAKENSIS || (existsSync(cached) ? cached : "makensis.exe");
        const output = path.join(temp, path.basename(installer));
        execFileSync(compiler, ["/V2", "/DVERSION=" + config.version, "/DSIZE=" + Math.ceil(size / 1024),
            "/DICON_PATH=" + path.join(desktop, "src-tauri/icons/icon.ico"),
            "/DSTAGE=" + stage, "/DREMOVE_LIST=" + remove, "/DOUTPUT=" + output,
            path.join(desktop, "scripts/windows.nsi")], {stdio:"inherit"});
        renameSync(output, installer);
        console.log("Installer:", installer);
    } finally {
        rmSync(temp, {recursive:true, force:true});
    }
}

// Uninstall only files in this build, preserving user-created files.
export function removalList(stage) {
    let size = 0;
    const commands = [];
    function visit(dir) {
        for (const entry of readdirSync(dir, {withFileTypes:true})) {
            const file = path.join(dir, entry.name);
            const relative = path.relative(stage, file).replaceAll(path.sep, "\\").replaceAll("$", () => "$$");
            if (entry.isDirectory()) visit(file);
            else size += statSync(file).size;
            commands.push((entry.isDirectory() ? "RMDir" : "Delete") + ' "$INSTDIR\\' + relative + '"');
        }
    }
    visit(stage);
    return {commands, size};
}
