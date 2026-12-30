import assert from "node:assert/strict";
import {test} from "node:test";
import {sparsePreview} from "./jsonSparsePreview.ts";

const encode=(words:number[])=>Buffer.from(new Uint32Array(words).buffer).toString("base64");
const signal=new AbortController().signal;
test("sparse native result preserves keys, byte offsets, large integers and sort order",async()=>{
	const rows=['"茶": "饮品"','"b":9007199254740993','"c":1','"d":2','"e":3','"f":4.00'];
	const pages=[" \n"+rows.slice(0,2).join(",  "),rows[2],rows[3],"\t"+rows.slice(4).join(",")];
	const source=Buffer.from("{"+pages.join(",")+"}");
	const spans=rows.flatMap(row=>{
		const pos=source.indexOf(row);
		return [pos,pos+row.indexOf(":")+1,pos+Buffer.byteLength(row)];
	});
	const index={object:true,ids:encode([5,1,0]),spans:encode(spans)};
	const reads:number[]=[];
	const output=await sparsePreview(index,[[2,2],[1,1],[1,1],[2,2]],async i=>{reads.push(i);return pages[i];},signal);
	assert.deepEqual(reads,[3,0]);
	assert.equal(await output?.text(),'{'+[rows[5],rows[1],rows[0]].join(",")+'}');
});
test("empty and inconsistent selections never read unnecessary pages",async()=>{
	const read=async()=>{throw Error("unexpected read");};
	const index={object:false,ids:"",spans:encode([1,1,2])};
	assert.equal(await (await sparsePreview(index,[],read,signal))?.text(),"[]");
	assert.equal(await sparsePreview({...index,ids:encode([0])},[[2,2]],read,signal),undefined);
	await assert.rejects(sparsePreview({...index,ids:encode([1])},[[1,1]],read,signal),/无效/);
});
