import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {test} from "node:test";
import {buildChannel, bundleConfig, lockBuild, recordBuild} from "./channel.mjs";
import {publishMac, snapshotMac} from "./artifacts.mjs";

function fixture(t) {
    const root = mkdtempSync(path.join(tmpdir(), "toolbox-channel-"));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    mkdirSync(path.join(root,"src-tauri"));
    const version = value => writeFileSync(path.join(root,"src-tauri/tauri.conf.json"),JSON.stringify({
        productName:"Super Toolbox",identifier:"local.nodetools.rust",version:value
    }));
    version("0.1.27");
    return {root,version};
}

test("shared builds exclude one another and recover archived numbers", t=>{
    const {root}=fixture(t);
    const unlock=lockBuild(root);
    assert.throws(()=>lockBuild(root),/Another build/);
    unlock();
    lockBuild(root)();
    const dest=path.join(root,"debug","Windows","x64");
    mkdirSync(dest,{recursive:true});
    writeFileSync(path.join(dest,"Super-Toolbox-Debug-0.1.27-012-Windows-x64-setup.exe"),"ok");
    assert.equal(buildChannel(root,[]).build,13);
});

test("default builds count only successful Debug installers for this version", t=>{
    const {root,version} = fixture(t);
    const debug = buildChannel(root,[]);
    assert.equal(debug.displayVersion,"0.1.27-debug.1");
    assert.equal(debug.identifier,"local.nodetools.rust.debug");
    assert.equal(bundleConfig(debug).bundle.macOS.bundleVersion,"1");
    assert.equal(buildChannel(root,["--debug"]).build,1);
    recordBuild(debug);
    const release=buildChannel(root,["--release","--target","x86_64-apple-darwin"]);
    assert.deepEqual(release.options,["--target","x86_64-apple-darwin"]);
    assert.equal(release.identifier,"local.nodetools.rust");
    assert.equal(release.displayVersion,"0.1.27");
    recordBuild(release);
    assert.equal(buildChannel(root,[]).build,2);
    assert.throws(()=>buildChannel(root,["--debug","--release"]));
    version("0.1.28");
    assert.equal(buildChannel(root,[]).build,1);
});

test("macOS prunes older builds only after verification and keeps the other channel intact", t=>{
    const {root}=fixture(t);
    const dmg=path.join(root,"release/bundle/dmg");
    mkdirSync(dmg,{recursive:true});
    const files=[];
    for (const args of [[],["--release"],[]]) {
        const channel=buildChannel(root,args);
        const before=snapshotMac(root);
        const suffix=channel.debug?"aarch64":"x64";
        const name=channel.productName+"_0.1.27_"+suffix+".dmg";
        writeFileSync(path.join(dmg,name),channel.displayVersion);
        if (channel.build === 2) {
            assert.throws(()=>publishMac(root,channel.outputDir,true,{channel,before,verify(){throw Error("invalid");}}),/invalid/);
            assert.equal(readFileSync(files[0],"utf8"),"0.1.27-debug.1");
        }
        assert.equal(publishMac(root,channel.outputDir,true,{channel,before,verify:()=>{},trash:()=>assert.fail()}),true);
        const arch=channel.debug?"ARM64":"Intel";
        files.push(path.join(channel.outputDir,"macOS",arch,channel.filePrefix+"-macOS-"+arch+".dmg"));
        recordBuild(channel);
    }
    assert.ok(!existsSync(files[0]));
    assert.deepEqual(files.slice(1).map(file=>readFileSync(file,"utf8")),["0.1.27","0.1.27-debug.2"]);
    assert.equal(buildChannel(root,[]).build,3);
});
