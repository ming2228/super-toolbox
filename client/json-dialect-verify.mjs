// Usage: SOURCE_DB=... node client/json-dialect-verify.mjs <benchmark.log> ...
// Independent of the pipeline, WASM and embedded languages. Only the input
// columns used by the six equivalent benchmark programs enter the digest.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";

// VERIFY_TYPESCRIPT=1 node --import tsx ... also runs the original scripts
// in QuickJS. Only the three input fields used by these scripts are materialized.
const edit=process.env.EDIT_CASES==="1";
const language=process.env.VERIFY_LANGUAGE||(process.env.VERIFY_TYPESCRIPT==="1"?"typescript":"");
const quick=language?await originalOracle():null;
async function session(lang){
	if(lang==="lua"){
		const {LuaFactory}=await import("wasmoon");
		const {runLua}=await import("./src/components/jsonEditor/luaRuntime.ts");
		const factory=new LuaFactory();
		return (code,data)=>runLua(factory,code,data,[]);
	}
	if(["javascript","typescript"].includes(lang)){
		const {quickSession}=await import("./src/components/jsonEditor/quickScript.ts");
		return quickSession(lang);
	}
	const {loadProgram,wasiSession}=await import("./src/components/jsonEditor/wasiScript.ts");
	const {runtimes}=await import("./src/components/jsonEditor/scriptRuntimes.ts");
	const {join,basename}=await import("node:path");
	const bytes=readFileSync(join(process.env.SUPER_TOOLBOX_WASI_DIR,basename(runtimes[lang].url)));
	assert.equal(createHash("sha256").update(bytes).digest("hex"),runtimes[lang].hash);
	const exec=wasiSession(await loadProgram(lang),Uint8Array.from(bytes).buffer);
	return (code,data)=>exec(code,data,[]);
}
async function originalOracle(){
	const {dialectCases,editCases}=await import("./json-catch-cases.mjs");
	const {pipelineScript}=await import("./src/utils/jsonPipelineScript.ts");
	const spec=(edit?editCases:dialectCases).find(c=>c.lang===language);
	const run=await session(language);
	const select=pipelineScript(spec,false,500000,false);
	const change=pipelineScript(spec,false,500000,true);
	const result=new Map();
	return {
		async accept(rows,index){
			const batch=rows.map(({quantity,amount,order_id},j)=>[index+j,null,{quantity,amount,order_id}]);
			const keys=JSON.parse(await run(select,JSON.stringify(batch)));
			assert.equal(keys.length,batch.length);
			for(const [j,[keep,k]] of keys.entries()){
				assert.equal(keep,batch[j][2].quantity===1);
				if(!keep)continue;
				assert.equal(k,batch[j][2].amount);
				if(!result.has(k))result.set(k,[]);
				result.get(k).push(batch[j]);
			}
		},
		async finish(){
			const hash=createHash("sha256");
			let size=0;
			for(const k of [...result.keys()].sort((a,b)=>b-a)){
				const group=result.get(k);
				for(let j=0;j<group.length;j+=1000){
					const rows=JSON.parse(await run(change,JSON.stringify(group.slice(j,j+1000))));
					for(const row of rows)hash.update(JSON.stringify(row)+"\n");
					size+=rows.length;
				}
			}
			assert.equal(size,451435);
			return hash.digest("hex");
		}
	};
}

const db=new DatabaseSync(process.env.SOURCE_DB,{readOnly:true});
const buckets=new Map();
let index=0, count=0;
try {
	db.exec("PRAGMA query_only=ON; BEGIN");
	const sources=db.prepare("SELECT id,large FROM json_edit WHERE json_extract(large,'$.bytes')=?").all(444150242);
	assert.equal(sources.length,1);
	const {id,large}=sources[0];
	const read=db.prepare("SELECT content FROM json_edit_chunk WHERE file_id=? AND part=?");
	const {parts}=JSON.parse(large);
	for(let part=0;part<parts;part++) {
		const members=JSON.parse("["+read.get(id,part).content+"]");
		if(quick)await quick.accept(members,index);
		for(const row of members) {
			const i=index++;
			if(row.quantity!==1)continue;
			assert.equal(typeof row.order_id,"string");
			assert(Number.isSafeInteger(row.amount));
			if(!buckets.has(row.amount)) buckets.set(row.amount,[]);
			buckets.get(row.amount).push(JSON.stringify([row.order_id,i,i+1,edit?i+3:1.25])+"\n");
			count++;
		}
	}
} finally {
	db.close();
}
assert.equal(index,500000);
assert.equal(count,451435);
const hash=createHash("sha256");
for(const amount of [...buckets.keys()].sort((a,b)=>b-a)) {
	for(const line of buckets.get(amount))hash.update(line);
}
const digest=hash.digest("hex");
console.log({index,count,digest});
if(quick){
	assert.equal(await quick.finish(),digest);
	console.log(language,"agrees with all source rows and ordered results.");
}
for(const path of process.argv.slice(2)) {
	const results=readFileSync(path,"utf8").split("\n").filter(s=>s.startsWith('{"type":"result"')).map(JSON.parse);
	assert(results.length);
	for(const row of results) {
		assert.equal(row.name,row.lang+(edit?"-edit":"-dialect"));
		assert.equal(row.count,count);
		assert.equal(row.rowsHash,digest,row.lang);
		console.log(row.lang,row.ms,(row.rss.combined.increaseKiB/1024).toFixed(1),row.streamed);
	}
}
