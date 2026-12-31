import assert from "node:assert/strict";
import {test} from "node:test";
import {restorePart,updatePart,type LocalChange} from "./jsonLocalPatch.ts";
import {cachedLocalDraft,samePageLayout,localPipelineBlob,stageLocalDocument,canSaveLocal,localDirty,saveOriginal,reloadOriginal,requestLocalWrite,SourceChanged,getLocalPrefs,importLocal,isLocalId,listLocal,openLocal,pickLocal,readLocal,removeLocal,setLocalPrefs,verifyLocal,writeLocal} from "./jsonLocal.ts";
import http from "../http/defaultInstance.ts";

test("UTF-16 edits replay exactly, compact and reset to the original",() => {
	const text = '"中🍊😀尾"';
	const next = '"中🍊😁尾"';
	let change = updatePart(text,null,next)!;
	assert.deepEqual(change.patches,[{from:4,to:6,text:"😁"}]);
	assert.equal(restorePart(text,change),next);
	for (let i=1;i<100;i++) change = updatePart(text,change,next + i)!;
	assert.deepEqual(change,{snapshot:next + "99",patches:[]});
	change = updatePart(text,change,"啊".repeat(90000))!;
	assert.equal(change.patches.length,0);
	assert.equal(change.snapshot?.length,90000);
	change = updatePart(text,change,"啊".repeat(90000)+"!")!;
	assert.equal(change.patches.length,1);
	assert.equal(restorePart(text,change),"啊".repeat(90000)+"!");
	assert.equal(updatePart(text,change,text),null);
	assert.throws(()=>restorePart(text,{patches:[{from:1,to:99,text:""}]}),/不匹配/);
});

test("memory imports isolate duplicate names, serialize edits and never use HTTP",async t => {
	const requests = ["get","post","put","delete"].map(method => t.mock.method(http,method,()=>assert.fail()));
	const blob = new Blob(["[12345678901234567890]"]);
	const a = await importLocal(blob,"same.json");
	const b = await importLocal(blob,"same.json");
	assert.notEqual(a.id,b.id);
	assert.equal(a.local,"memory");
	assert.equal((await listLocal()).length,2);
	await Promise.all([writeLocal(a.id,0,"[1]"),setLocalPrefs(a.id,{indent:4}),writeLocal(a.id,0,"[2]")]);
	assert.deepEqual(getLocalPrefs(a.id),{indent:4});
	assert.equal((await openLocal(a.id)).content,"[2]");
	assert.equal(await readLocal(b.id,0),"[12345678901234567890]");
	await removeLocal(a.id);
	await removeLocal(b.id);
	assert.equal(isLocalId(a.id),true);
	await assert.rejects(writeLocal(a.id,0,"pending draft"),/不存在/);
	assert.equal((await listLocal()).length,0);
	assert.ok(requests.every(request=>!request.mock.callCount()));
});

test("unavailable IndexedDB degrades to memory, changed source pauses and denied permission removes",async t => {
	const events:CustomEvent[] = [];
	let state = "granted", mtime = 1, permissions = 0;
	const handle = {
		getFile:async()=>new File(["true"],"local.json",{lastModified:mtime}),
		requestPermission:async()=>{ permissions++; return state; }
	};
	Object.assign(globalThis,{window:{
		location:new URL("https://remote.invalid/"), showOpenFilePicker:async()=>[handle],
		dispatchEvent:(e:CustomEvent)=>events.push(e)
	}});
	t.after(()=>{ Reflect.deleteProperty(globalThis,"window"); });
	const [file] = await pickLocal();
	assert.equal(file.local,"memory");
	assert.equal(events.length,1);
	await listLocal();
	assert.equal(permissions,0);
	await writeLocal(file.id,0,"false");
	assert.equal((await openLocal(file.id)).content,"false");
	mtime++;
	await assert.rejects(openLocal(file.id),/变化/);
	assert.equal(cachedLocalDraft(file.id),"false");
	assert.equal(localDirty(file.id),true);
	assert.ok(isLocalId(file.id));
	state = "denied";
	await assert.rejects(openLocal(file.id),/内存草稿/);
	assert.equal((await openLocal(file.id)).content,"false");
	assert.equal(canSaveLocal(file.id),false);
	await removeLocal(file.id);
	const [clean] = await pickLocal();
	await assert.rejects(openLocal(clean.id),/移除/);
	assert.equal(events.at(-1)?.detail.removed,true);
	assert.equal((await listLocal()).length,0);
});

test("native reads are bounded and only explicit save sends modified ranges",async t => {
	Object.assign(globalThis,{window:{location:new URL("http://localhost/")}});
	t.after(()=>{ Reflect.deleteProperty(globalThis,"window"); });
	let source = Buffer.from('[' + Array(20).fill('"'+ "中".repeat(200000)+'"').join(",") + ']');
	const {indexJson} = await import("./jsonPages.ts");
	const changes = new Map<number,LocalChange>();
	let revision = 1;
	const ok = (result:unknown)=>({success:true,result});
	const record = () => ({id:"native",name:"big.json",size:source.length,mtime:1,revision});
	let conflict = true;
	t.mock.method(http,"post",async (url:string,body:any) => {
		if (url.endsWith("/pick")) return ok(record());
		assert.equal(body.revision,revision);
		if (url.endsWith("/save")) {
			assert.equal(body.parts.length,1);
			assert.equal(body.parts[0].part,1);
			assert.equal(body.parts[0].text,part.slice(0,-1)+'!"');
			if (conflict) return {success:false,code:409,message:"源文件已变更，请重新读取"};
			const [from,to] = body.meta.index.ranges[1];
			source = Buffer.concat([source.subarray(0,from),Buffer.from(body.parts[0].text),source.subarray(to)]);
			revision++;
			return ok({...record(),meta:{...body.meta,index:await indexJson(new Blob([source]),()=>{}),changed:[]}});
		}
		assert.ok(url.endsWith("/refresh"));
		assert.deepEqual(body,{revision});
		source = Buffer.from("false");
		revision++;
		return ok({...record(),meta:{version:3,changed:[],bytes:5,prefs:{}}});
	});
	t.mock.method(http,"get",async (url:string,args:{offset:number;length:number})=>{
		if (url.endsWith("/files")) return ok([{id:"native",revision}]);
		if (url.endsWith("/index")) return ok(await indexJson(new Blob([source]),()=>{}));
		if (url.includes("/changes/")) return ok({change:changes.get(Number(url.split("/").at(-1))) ?? null});
		assert.ok(args.length<=1024*1024);
		return ok({data:source.subarray(args.offset,args.offset+args.length).toString("base64")});
	});
	t.mock.method(http,"put",async (_:string,body:any)=>{
		assert.equal(body.revision,revision);
		assert.deepEqual(body.meta.changed,[]);
		assert.equal(body.meta.version,1);
		assert.deepEqual(body.meta.index.metrics[1],[1,1]);
		assert.equal(body.meta.bytes,source.length);
		assert.equal(body.meta.prefs.undo,undefined);
		if (body.change) changes.set(body.part,body.change);
		return ok({revision:++revision});
	});
	t.mock.method(http,"delete",async (url:string)=> url.endsWith("?revision="+revision) ? ok(true) : {success:false,code:409,message:"版本冲突"});
	const [file] = await pickLocal();
	assert.equal(file.local,"disk");
	assert.ok(file.large!.parts>10);
	const part = await readLocal(file.id,1);
	const draft = await writeLocal(file.id,1,'{},[1,2]',file.large!.revision);
	assert.deepEqual(draft.large?.metrics?.[1],[2,5]);
	assert.deepEqual(file.large?.metrics?.[1],[1,1]);
	await setLocalPrefs(file.id,{indent:4});
	assert.deepEqual((await openLocal(file.id)).large?.metrics?.[1],[2,5]);
	await writeLocal(file.id,1,part.slice(0,-1)+'!"',draft.large!.revision);
	assert.equal(revision,3);
	assert.equal(localDirty(file.id),true);
	await setLocalPrefs(file.id,{undo:{steps:[part]},indent:2});
	assert.equal(changes.size,0);
	assert.equal(revision,4);
	assert.equal(await readLocal(file.id,1),part.slice(0,-1)+'!"');
	await assert.rejects(writeLocal(file.id,1,"bad",file.large!.revision),/其他窗口/);
	await verifyLocal(file.id);
	revision++;
	await assert.rejects(verifyLocal(file.id),/其他窗口/);
	await assert.rejects(removeLocal(file.id),/版本冲突/);
	assert.equal(await readLocal(file.id,1),part.slice(0,-1)+'!"');
	revision--;
	await assert.rejects(saveOriginal(file.id),SourceChanged);
	assert.equal(localDirty(file.id),true);
	conflict = false;
	const saved = await saveOriginal(file.id);
	assert.equal(saved.bytes,source.length);
	assert.deepEqual(saved.large?.metrics?.[1],[1,1]);
	assert.equal(localDirty(file.id),false);
	assert.equal(await readLocal(file.id,1),part.slice(0,-1)+'!"');
	assert.equal((await reloadOriginal(file.id)).content,"false");
	await removeLocal(file.id);
});

test("view indentation does not expand a single edit to a snapshot",async () => {
	const {preserveLayout}=await import("./jsonLocalPatch.ts");
	const old='  { "name": "中 文", "id": 100, "more": "'+"x".repeat(300000)+'" }';
	const compact=JSON.stringify(JSON.parse(old));
	const next=preserveLayout(old,compact,compact.replace("100","101"));
	assert.equal(next,old.replace("100","101"));
	assert.equal(updatePart(old,null,next)?.patches[0].text,"1");
});

test("browser requests write on demand, aborts conflicts, retains BOM and survives denied writes",async t => {
	const calls:string[] = [];
	let source = new File(["\ufeff{ \"编号\": 1 }\n"],"sample.json",{lastModified:1});
	let race = false, refused = false;
	const handle = {
		getFile:async()=>source,
		requestPermission:async({mode}:{mode:string})=>{
			calls.push(mode);
			return refused && mode==="readwrite" ? "denied" : "granted";
		},
		createWritable:async()=>{
			const chunks:Blob[] = [];
			return {
				write:async(chunk:Blob)=>{
					chunks.push(chunk);
					if (race) source=new File(["\ufeff"+text.replace("2","3")],source.name,{lastModified:source.lastModified});
				},
				close:async()=>{source=new File(chunks,source.name,{lastModified:3});},
				abort:async()=>{ calls.push("abort"); }
			};
		}
	};
	Object.assign(globalThis,{window:{
		location:new URL("https://remote.invalid/"), showOpenFilePicker:async()=>[handle],
		dispatchEvent:()=>{}
	}});
	t.after(()=>{ Reflect.deleteProperty(globalThis,"window"); });
	const [file] = await pickLocal();
	assert.equal(canSaveLocal(file.id),true);
	await writeLocal(file.id,0,"{");
	assert.deepEqual(calls,[]);
	const permission = requestLocalWrite(file.id);
	assert.deepEqual(calls,["readwrite"]);
	await permission;
	await assert.rejects(saveOriginal(file.id),SyntaxError);
	assert.equal(localDirty(file.id),true);
	const text = '{ "编号": 2 }\n';
	await writeLocal(file.id,0,text);
	const saved = await saveOriginal(file.id);
	assert.equal(saved.content,text);
	assert.equal(saved.bytes,Buffer.byteLength("\ufeff"+text));
	assert.deepEqual(Buffer.from(await source.arrayBuffer()),Buffer.from("\ufeff"+text));
	assert.equal(localDirty(file.id),false);
	assert.deepEqual(calls,["readwrite"]);
	await stageLocalDocument(file.id,new Blob([text]),saved.textVersion!);
	await saveOriginal(file.id);
	assert.deepEqual(Buffer.from(await source.arrayBuffer()),Buffer.from("\ufeff"+text));
	await writeLocal(file.id,0,"true");
	const original = source;
	source = new File([text.replace("2","3")],source.name,{lastModified:source.lastModified});
	await assert.rejects(saveOriginal(file.id),SourceChanged);
	assert.equal(await source.text(),text.replace("2","3"));
	source = original;
	race = true;
	await assert.rejects(saveOriginal(file.id),SourceChanged);
	assert.equal(calls.at(-1),"abort");
	assert.equal(await source.text(),text.replace("2","3"));
	source=new File(["null"],source.name,{lastModified:2});
	assert.equal(await source.text(),"null");
	assert.equal(await readLocal(file.id,0),"true");
	assert.equal((await reloadOriginal(file.id)).content,"null");
	assert.equal(localDirty(file.id),false);
	await removeLocal(file.id);
	const [other] = await pickLocal();
	await writeLocal(other.id,0,"false");
	refused = true;
	await assert.rejects(saveOriginal(other.id),/写入授权/);
	assert.equal(canSaveLocal(other.id),false);
	assert.equal((await openLocal(other.id)).content,"false");
	assert.equal(await source.text(),"null");
	await removeLocal(other.id);
});

test("whole document staging preserves original on undo and keeps edits session-only",async()=>{
	const original=new Blob(["[2,1]"]);
	const file=await importLocal(original,"pipeline.json");
	const next=new Blob(["[1,2]"]);
	const staged=await stageLocalDocument(file.id,next,file.textVersion!,original);
	assert.equal(localDirty(file.id),true);
	await setLocalPrefs(file.id,{indent:4});
	assert.equal(await readLocal(file.id,0),"[1,2]");
	await assert.rejects(stageLocalDocument(file.id,original,file.textVersion!),/窗口/);
	await stageLocalDocument(file.id,original,staged.textVersion!);
	assert.equal(localDirty(file.id),false);
	assert.equal(await readLocal(file.id,0),"[2,1]");
	assert.equal(getLocalPrefs(file.id).indent,4);
	await removeLocal(file.id);
});

test("script input coalesces unchanged pages and encodes only edited ranges",async()=>{
	const {pipelineIndex}=await import("./jsonPipelineIndex.ts");
	const {indexJson}=await import("./jsonPages.ts");
	const rows=Array.from({length:12},(_,i)=>JSON.stringify({i,value:"x".repeat(900000)}));
	const document="["+rows.join(", ")+"]";
	const source=new Blob(["\ufeff  ",document,"\n"]);
	pipelineIndex.set(source,await indexJson(source,()=>{}));
	const file=await importLocal(source,"large.json");
	const signal=new AbortController().signal;
	const revision=file.large!.revision;
	const slices:number[][]=[];
	const slice=source.slice.bind(source);
	source.slice=(a,b)=>{slices.push([a!,b!]);return slice(a,b);};
	const blob=await localPipelineBlob(file.id,signal,revision);
	assert.ok(blob);
	assert.deepEqual(slices,[[6,source.size-2]]);
	assert.equal(await blob.text(),document);
	await assert.rejects(localPipelineBlob(file.id,AbortSignal.abort(),revision),{name:"AbortError"});
	const part=await readLocal(file.id,4);
	const next=await writeLocal(file.id,4,part.replace('"i":4','"i":"中🍊"'),revision);
	await assert.rejects(localPipelineBlob(file.id,signal,revision),/窗口/);
	slices.length=0;
	const edited=await localPipelineBlob(file.id,signal,next.large!.revision);
	assert.equal(await edited?.text(),document.replace('"i":4','"i":"中🍊"'));
	const [start,end]=pipelineIndex.get(source)!.ranges[4];
	assert.deepEqual(slices,[[6,start-1],[start,end],[end+1,source.size-2]]);
	const controller=new AbortController();
	source.slice=(a,b)=>{if(a===start)controller.abort();return slice(a,b);};
	await assert.rejects(localPipelineBlob(file.id,controller.signal,next.large!.revision),{name:"AbortError"});
	const restored=await writeLocal(file.id,4,part,next.large!.revision);
	assert.equal(await (await localPipelineBlob(file.id,signal,restored.large!.revision))?.text(),document);
	const staged=await stageLocalDocument(file.id,source,String(restored.large!.revision));
	assert.equal(await localPipelineBlob(file.id,signal,staged.large!.revision),undefined);
	await removeLocal(file.id);
});

test("handle-backed script input checks file metadata before reusing slices",async t=>{
	const {pipelineIndex}=await import("./jsonPipelineIndex.ts");
	const {indexJson}=await import("./jsonPages.ts");
	const rows=Array.from({length:12},(_,i)=>JSON.stringify(String(i))+":"+JSON.stringify("中".repeat(300000)));
	const document="{"+rows.join(",\n")+"}";
	let source=new File(["\ufeff",document,"\n"],"large.json",{lastModified:1});
	pipelineIndex.set(source,await indexJson(source,()=>{}));
	const handle={getFile:async()=>source};
	Object.assign(globalThis,{window:{
		location:new URL("https://remote.invalid/"),showOpenFilePicker:async()=>[handle],dispatchEvent:()=>{}
	}});
	t.after(()=>{ Reflect.deleteProperty(globalThis,"window"); });
	const [file]=await pickLocal();
	let revision=file.large!.revision;
	const read=()=>localPipelineBlob(file.id,new AbortController().signal,revision);
	assert.equal(await (await read())?.text(),document);
	for (const part of [0,1,11]) {
		rows[part]=JSON.stringify(String(part))+':"新"';
		const edited=await writeLocal(file.id,part,(part?"\n":"")+rows[part],revision);
		revision=edited.large!.revision;
	}
	assert.equal(await (await read())?.text(),"{"+rows.join(",\n")+"}");
	source=new File([source],source.name,{lastModified:2});
	await assert.rejects(read,SourceChanged);
	await removeLocal(file.id);
});

test("saving must preserve page membership even for identical neighbouring records",()=>{
	const meta={array:true,object:false,parts:2,bytes:11000000,revision:1,metrics:[[1001,3003],[999,2997]] as [number,number][]};
	assert.equal(samePageLayout(meta,{...meta,revision:2,metrics:[[1001,5005],[999,2997]]}),true);
	assert.equal(samePageLayout(meta,{...meta,metrics:[[1000,3000],[1000,3000]]}),false);
	assert.equal(samePageLayout(meta,{...meta,metrics:undefined}),false);
	assert.equal(samePageLayout(meta,undefined),false);
});
