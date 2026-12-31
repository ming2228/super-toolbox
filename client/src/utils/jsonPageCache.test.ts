import {test} from "node:test";
import assert from "node:assert/strict";
import {rememberSource,rememberChange,readCachedPage,transferCache} from "./jsonPageCache.ts";
import type {LargeJson} from "./jsonPages.ts";

test("evicted edits use the matching server revision during export and snapshot reads",async()=>{
	const original:LargeJson={array:true,object:false,parts:10,bytes:21,revision:1};
	rememberSource(original,new Blob(["[0,1,2,3,4,5,6,7,8,9]"]),Array.from({length:10},(_,i)=>[2*i+1,2*i+2]));
	let meta=original;
	const texts=Array.from({length:10},(_,i)=>String(i));
	for(let page=0;page<9;page++) {
		const next={...meta,revision:meta.revision+1,bytes:meta.bytes+1};
		texts[page]=String(10+page);
		rememberChange(meta,next,page,texts[page]);
		meta=next;
	}
	const transferred={...meta};
	transferCache(meta,transferred);
	await assert.rejects(readCachedPage(transferred,0,async()=>({text:"0",revision:1})),/文件已变更/);
	const unexpected=async():Promise<never>=>assert.fail("original and unchanged pages are still file-backed");
	assert.equal(await readCachedPage(original,0,unexpected),"0");
	assert.equal(await readCachedPage(meta,9,unexpected),"9");
	for(let pass=0;pass<2;pass++) {
		const parts:string[]=[];
		for(let i=0;i<10;i++) parts.push(await readCachedPage(transferred,i,async()=>({revision:meta.revision,text:texts[i]})));
		assert.deepEqual(parts,texts);
	}
});
