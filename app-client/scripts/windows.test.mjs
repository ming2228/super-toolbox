import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {test} from "node:test";
import {buildWindowsInstaller, windowsSigning} from "./windows.mjs";
import {models} from "./ocr-models.mjs";

test("Windows installers stage the selected channel and publish independently", t => {
    const desktop = mkdtempSync(path.join(tmpdir(), "toolbox windows-"));
    t.after(() => rmSync(desktop, {recursive:true, force:true}));
    const target = path.join(desktop, "target");
    const release = path.join(target, "release");
    mkdirSync(path.join(release, "locales"), {recursive:true});
    mkdirSync(path.join(desktop, "dist"));
    const ocr = path.join(desktop, "src-tauri/gen/ocr");
    mkdirSync(ocr, {recursive:true});
    for (const file of [...Object.keys(models), "NOTICE.txt"]) writeFileSync(path.join(ocr,file), file);
    const binary = Buffer.alloc(128);
    binary.writeUInt32LE(64, 60);
    binary.writeUInt16LE(0x8664, 68);
    writeFileSync(path.join(release, "super-toolbox.exe"), binary);
    for (const file of ["libcef.dll", "icudtl.dat", "resources.pak"])
        writeFileSync(path.join(release, file), "CEF");
    for (const file of ["index.html", "web-build.txt"])
        writeFileSync(path.join(desktop, "dist", file), "app");

    const installers = [];
    assert.equal(windowsSigning(desktop), null);
    const pin = path.join(desktop, ".windows-signing-identity");
    writeFileSync(pin, "invalid");
    assert.throws(() => windowsSigning(desktop), /fingerprint/);
    const fingerprint = "AB".repeat(20);
    writeFileSync(pin, fingerprint.toLowerCase() + "\n");
    assert.equal(windowsSigning(desktop, {SUPER_TOOLBOX_SIGNTOOL:"C:/SDK tools/signtool.exe"}).tool,
        "C:/SDK tools/signtool.exe");
    for (const debug of [false, true]) {
        const productName = debug ? "Super Toolbox Debug" : "Super Toolbox";
        const identifier = debug ? "local.nodetools.rust.debug" : "local.nodetools.rust";
        const outputDir = path.join(desktop, debug ? "debug" : "release");
        const iconDir = path.join(desktop, debug ? "icons-debug" : "icons");
        const filePrefix = debug ? "Super-Toolbox-Debug-0.1.27-001" : "Super-Toolbox-0.1.27";
        const displayVersion = debug ? "0.1.27-debug.1" : "0.1.27";
        const channel = {debug, productName, identifier, outputDir, iconDir, filePrefix,
            displayVersion, version:"0.1.27", build:debug ? 1 : 0};
        const folder = path.join(outputDir, "Windows", "x64");
        const previous = filePrefix.replace("0.1.27","0.1.26") + "-Windows-x64-setup.exe";
        mkdirSync(folder,{recursive:true});
        writeFileSync(path.join(folder,previous),"old");
        assert.throws(() => buildWindowsInstaller(desktop, target, path.join(desktop, "missing"), channel,
            () => {throw Error("compile failed");}, () => {}), /compile failed/);
        const emit = (_, args) => writeFileSync(args.find(arg => arg.startsWith("/DOUTPUT=")).slice(9), "test");
        assert.throws(() => buildWindowsInstaller(desktop, target, path.join(desktop, "missing"), channel,
            emit, (_, args) => {if (args.at(-1).endsWith("-setup.exe")) throw Error("sign failed");}), /sign failed/);
        assert.deepEqual(readdirSync(folder),[previous]);
        const signed = [];
        buildWindowsInstaller(desktop, target, path.join(desktop, "missing"), channel, (_, args) => {
            const value = key => args.find(arg => arg.startsWith("/D" + key + "=")).slice(key.length + 3);
            assert.equal(value("PRODUCT_NAME"), productName);
            assert.deepEqual(signed, [productName + ".exe"]);
            assert.equal(value("SIGN_ARGS"), windowsSigning(desktop).args.join(" "));
            assert.equal(value("SIGN_TOOL"), windowsSigning(desktop).tool);
            assert.equal(value("APP_ID"), identifier);
            assert.equal(value("VERSION"), displayVersion);
            assert.equal(value("NUMERIC_VERSION"), debug ? "0.1.27.1" : "0.1.27.0");
            assert.equal(args.includes("/DDEBUG_CHANNEL"), debug);
            assert.equal(value("ICON_PATH"), path.join(iconDir, "icon.ico"));
            assert.deepEqual(readFileSync(path.join(value("STAGE"), productName + ".exe")), binary);
            const remove = readFileSync(value("REMOVE_LIST"), "utf8");
            for (const file of [...Object.keys(models), "NOTICE.txt"]) {
                assert.equal(readFileSync(path.join(value("STAGE"), "ocr", file), "utf8"), file);
                assert.ok(remove.includes('Delete "$INSTDIR\\ocr\\' + file + '"'));
            }
            assert.ok(remove.includes('Delete "$INSTDIR\\' + productName + '.exe"'));
            writeFileSync(value("OUTPUT"), identifier);
        }, (_, args) => {
            assert.equal(args[args.indexOf("/sha1")+1], fingerprint);
            assert.equal(args[args.indexOf("/fd")+1], "SHA256");
            assert.equal(args[args.indexOf("/td")+1], "SHA256");
            signed.push(path.basename(args.at(-1)));
        });
        const name = filePrefix + "-Windows-x64-setup.exe";
        assert.deepEqual(signed, [productName + ".exe", name]);
        assert.deepEqual(readdirSync(folder), [name]);
        installers.push(path.join(folder, name));
    }
    assert.deepEqual(installers.map(file => readFileSync(file, "utf8")),
        ["local.nodetools.rust", "local.nodetools.rust.debug"]);
});
