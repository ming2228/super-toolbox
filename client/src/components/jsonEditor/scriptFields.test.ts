import assert from "node:assert/strict";
import test from "node:test";
import {CompletionContext} from "@codemirror/autocomplete";
import {EditorState} from "@codemirror/state";
import {javascript} from "@codemirror/lang-javascript";
import {php} from "@codemirror/lang-php";
import {python} from "@codemirror/lang-python";
import {scriptCompletion} from "./scriptCompletion.ts";
import {lintJs} from "./lintJs.ts";
import {lintPyPhp} from "./lintPyPhp.ts";
import {lintLuaRuby} from "./lintLuaRuby.ts";
import type {LintContext} from "./lintTypes.ts";

for(const [lang,key,read,access,remove,conditional,comment] of [
	["javascript","item.copy","item['copy']","item.","delete item.copy","if (index) {item.copy=1}","//"],
	["typescript","item['copy']","item?.copy",'item["|"]',"delete item.copy","function f(){item.copy=1}","//"],
	["python",'item["copy"]','item.get("copy")','item.get("|")','del item["copy"]','if index:\n  item["copy"]=1',"#"],
	["php","$item->copy","$item->copy","$item->","unset($item->copy)","if ($index) {$item->copy=1;}","//"],
	["ruby",'item["copy"]','item.fetch("copy")','item["|"]','item.delete("copy")','item["copy"]=1 if index',"#"],
	["lua","item.copy",'item["copy"]',"item.","item.copy=nil","if index then item.copy=1 end","--"]
] as const) {
	const js=lang==="javascript" || lang==="typescript";
	async function missing(code:string,root="item") {
		const ctx:LintContext={lang,code,root,stage:"transform",fields:["name"],reserved:[root,"index"]};
		const issues=js?lintJs(ctx):lang==="php" || lang==="python"?lintPyPhp(ctx):await lintLuaRuby(ctx);
		assert.ok(!issues.some(i=>i.blocking),JSON.stringify({code,issues}));
		return issues.filter(i=>i.message.includes("样本")).map(i=>code.slice(i.from,i.to));
	}

	async function suggestions(prefix:string,object=false) {
		const text=(prefix+"return "+access).replaceAll("item",object?"value":"item");
		const state=EditorState.create({doc:text.replace("|",""),extensions:js?[javascript({typescript:lang==="typescript"})]:
			lang==="python"?[python()]:lang==="php"?[php({plain:true})]:[]});
		const complete=scriptCompletion(lang,object?'{"row":{"name":"a"}}':'[{"name":"a"}]',undefined,true);
		const result=await complete(new CompletionContext(state,text.includes("|")?text.indexOf("|"):text.length,false));
		return result?.options.map(option=>option.label);
	}

	const write=key+"=1;\n";
	test(lang+" tracks direct writes only after RHS evaluation and only inside their scope",async()=>{
		assert.deepEqual(await missing(write+"return "+read+";"),[]);
		assert.deepEqual(await missing((write+"return "+read+";").replaceAll("item","value"),"value"),[]);
		assert.deepEqual(await missing(key+"="+read+"; return "+read+";"),["copy"]);
		assert.deepEqual(await missing(write+"return "+read.replace("copy","copi")+";"),["copi"]);
		for(const prefix of [conditional+"\n",comment+" "+write,write+remove+";\n"]) {
			assert.deepEqual(await missing(prefix+"return "+read+";"),["copy"],prefix);
			assert.deepEqual(await suggestions(prefix),["name"],prefix);
		}
		assert.deepEqual(await suggestions(write),["name","copy"]);
		assert.deepEqual(await suggestions(write,true),["name","copy"]);
	});
}

for(const lang of ["javascript","typescript"] as const) {
	test(lang+" recognizes a null initialization before try and ignores strings and future writes",()=>{
		const code=`item.propertiesCopy=null;
			try {item.propertiesCopy=JSON.parse(item.properties); item.copy=JSON.stringify(item.propertiesCopy)}
			catch(e){}
			const text="item.fake=1"; item.other=item.fake + item.future;
			item.future=1; return item`;
		const issues=lintJs({lang,code,root:"item",stage:"transform",fields:["properties"],reserved:["item","JSON"]});
		assert.deepEqual(issues.filter(i=>i.message.includes("样本")).map(i=>code.slice(i.from,i.to)),["fake","future"]);
	});
}

test("comments between field and operator and dynamic deletion defaults do not change writes",()=>{
	const ctx={root:"item",stage:"transform" as const,fields:["name"],reserved:["item","index"]};
	assert.deepEqual(lintJs({...ctx,lang:"javascript",code:"item.copy /* ok */ = 1; return item.copy"}),[]);
	assert.deepEqual(lintPyPhp({...ctx,lang:"php",code:"$item->copy /* ok */ = 1; return $item->copy;"}),[]);
	assert.deepEqual(lintPyPhp({...ctx,lang:"python",code:'item["copy"]=1\nitem.pop(index,"copy")\nreturn item["copy"]'}),[]);
});

test("assigning the result of Python pop also removes the tracked key",()=>{
	const code='item["copy"]=1\nremoved=item.pop("copy")\nreturn item["copy"]';
	const issues=lintPyPhp({lang:"python",code,root:"item",stage:"transform",fields:["name"],reserved:["item"]});
	assert.ok(issues.some(issue=>issue.from===code.lastIndexOf("copy") && issue.message.includes("样本")));
});

test("initialized fields survive wrapping, chaining, annotations and nullish assignments",()=>{
	const common={root:"item",reserved:["item"],stage:"transform" as const,fields:["name"]};
	for(const lang of ["javascript","typescript"] as const) {
		for(const write of ["(item.copy) = 1","(item.copy = 1)","item.copy ??= 1","item.copy ||= 1",
			'item["co\\u0070y"] = 1',"item.second = item.copy = 1"]) {
			assert.deepEqual(lintJs({...common,lang,code:write+"; return item.copy;"}),[],write);
		}
	}
	for(const write of ["$item->copy ??= 1","($item->copy = 1)"]) {
		assert.deepEqual(lintPyPhp({...common,lang:"php",code:write+"; return $item->copy;"}),[],write);
	}
	for(const write of ['item["copy"]: int = 1','(item["copy"]) = 1']) {
		assert.deepEqual(lintPyPhp({...common,lang:"python",code:write+'\nreturn item["copy"]'}),[],write);
	}
});

test("lint worker does not keep a stale missing field after adding an initialization",async t=>{
	const {Worker}=await import("node:worker_threads");
	const {once}=await import("node:events");
	const {lintContexts}=await import("./useScriptLint.ts");
	const worker=new Worker(`
		const {parentPort,workerData}=require("node:worker_threads");
		global.self=global;
		self.postMessage=data=>parentPort.postMessage(data);
		import(workerData).then(()=>parentPort.on("message",data=>self.onmessage({data})));
	`,{eval:true,workerData:new URL("./scriptLint.worker.ts",import.meta.url).href});
	t.after(()=>worker.terminate());
	let id=0;
	const order=`item.propertiesCopy = null;
try {
  item.propertiesCopy = JSON.parse(item.properties);
  item.propertiesCopyString = JSON.stringify(item.propertiesCopy);
  item.custom_printer_text = typeof item.custom_printer_text === "object" ? JSON.stringify(item.custom_printer_text) : null;
  item.unit_id = JSON.parse(item.unit_id)
} catch (error) {}
const d_100 = decimal(100);
item.unit_price = decimal(item.unit_price).div(d_100);
item.price = decimal(item.price).div(d_100);
item.amount = decimal(item.amount).div(d_100);
return item;`;
	for(const [lang,valid,missing] of [
		["javascript",order,"return item.propertiesCopy"],
		["typescript",order.replaceAll("\n","\r\n"),"return item.propertiesCopy"],
		["lua","item.propertiesCopy = null; return item.propertiesCopy","return item.propertiesCopy"],
		["ruby",'item["propertiesCopy"] = nil; return item["propertiesCopy"]','return item["propertiesCopy"]'],
		["python",'item["propertiesCopy"] = None\nreturn item["propertiesCopy"]','return item["propertiesCopy"]'],
		["php","$item->propertiesCopy = null; return $item->propertiesCopy;","return $item->propertiesCopy;"]
	] as const) {
		for (const transform of [missing,valid,valid,missing]) {
			const contexts=lintContexts(lang,{transform},["properties","custom_printer_text","unit_id","unit_price","price","amount"]);
			worker.postMessage({id:++id,contexts});
			const [reply]=await once(worker,"message");
			assert.equal(reply.id,id);
			assert.equal(reply.error,undefined,lang);
			if(transform===valid) assert.deepEqual(reply.results,[[]],lang);
			else assert.match(reply.results[0][0].message,/样本中未找到字段 propertiesCopy/,lang);
		}
	}
});
