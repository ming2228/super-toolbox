import assert from "node:assert/strict";
import {test} from "node:test";
import {BlobReader, TextWriter, ZipReader} from "@zip.js/zip.js";
import {BatchOutput, batchDestination, batchByteLimit} from "./batchOutput.ts";
import {initializeUserStorage} from "./userStorage.ts";

test("only loopback Web or the built-in desktop root can select a directory", () => {
 const page = {location:new URL("http://127.0.0.1:1234"), superToolboxDesktop:false};
 Object.assign(globalThis,{window:page});
 try {
  initializeUserStorage("member");
  assert.equal(batchDestination(),"directory");
  page.location.hostname = "toolbox.test";
  assert.equal(batchDestination(),"browser");
  initializeUserStorage("root");
  assert.equal(batchDestination(),"browser");
  page.superToolboxDesktop = true;
  assert.equal(batchDestination(),"directory");
  initializeUserStorage("member");
  assert.equal(batchDestination(),"app");
 } finally {Reflect.deleteProperty(globalThis,"window");}
});

test("batch output flattens paths, preserves bytes, and reserves its failure log", async () => {
 let calls = 0;
 const output = new BatchOutput(5, "图片处理", new AbortController().signal, async (blob,name) => {
  calls++;
  assert.match(name,/^图片处理-\d+\.zip$/);
  const reader = new ZipReader(new BlobReader(blob),{useWebWorkers:false});
  try {
   const entries = await reader.getEntries();
   assert.deepEqual(entries.map(e=>e.filename),["x.png","X (2).png","_CON","失败记录 (2).txt","失败记录.txt"]);
   const values = await Promise.all(entries.map(e=>e.getData!(new TextWriter())));
   assert.deepEqual(values.slice(0,4),["1","2","3","4"]);
   assert.match(values[4],/bad.png\t损坏/);
  } finally {await reader.close();}
  return "browser";
 });
 await Promise.all(["../x.png","..\\X.png","CON.","失败记录.txt"].map((name,i)=>output.add(name,new Blob([String(i+1)]))));
 output.fail("bad.png","损坏");
 assert.equal(await output.finish(),"browser");
 assert.equal(calls,1);
});

test("cancel, all failed, and size limits never start an empty download",async () => {
 const ctl = new AbortController();
 const never = async (): Promise<never> => assert.fail("should not download");
 const empty = new BatchOutput(2,"测试",ctl.signal,never);
 empty.fail("bad","403");
 assert.equal(await empty.finish(),"empty");
 const output = new BatchOutput(2,"测试",ctl.signal,never);
 await assert.rejects(output.add("large",{size:batchByteLimit+1} as Blob),/512 MiB/);
 await output.add("ok",new Blob(["ok"]));
 ctl.abort();
 await assert.rejects(output.finish(),{name:"AbortError"});
 await output.abort();
});

test("a single input is saved as the original file and save failures propagate",async () => {
 const original = new Blob(["abc"]);
 const out = new BatchOutput(1,"下载",new AbortController().signal,async (blob,name) => {
  assert.equal(blob,original);
  assert.equal(name,"a.jpg");
  return "failed";
 });
 await out.add("dir/a.jpg",original);
 await assert.rejects(out.finish(),/保存文件失败/);
});
