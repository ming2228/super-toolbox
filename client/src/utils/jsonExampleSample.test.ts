import {test} from "node:test";
import assert from "node:assert/strict";
import {sampleDocument} from "./jsonExampleSample.ts";

test("samples complete fields in an incomplete first member without rounding IDs",()=>{
	const {object,fields} = sampleDocument('[{"id":9007199254740993,"price":1.5,"a.b":{"x":true},"tags":[{"nested":2}],"text":"partial');
	assert.equal(object,false);
	assert.deepEqual(fields,[
		{path:["price"],values:[1.5],array:false},
		{path:["a.b","x"],values:[true],array:false},
		{path:["tags"],values:[],array:true}
	]);
	assert.deepEqual(sampleDocument('[{"id":123').fields,[]);
});

test("object root separates keys from value paths and handles quoted keys",()=>{
	const data = sampleDocument(String.raw`{ "a\"b": {"__proto__": "茶\n水"}, "c": {"__proto__": null} }`);
	assert.deepEqual(data,{object:true,keys:['a"b',"c"],fields:[{path:["__proto__"],values:["茶\n水",null],array:false}]});
	assert.deepEqual(sampleDocument('[1,1,null,false,"x"]').fields,[{path:[],values:[1,null,false,"x"],array:false}]);
});

test("bounds members, fields, nesting and prefix even in incomplete drafts",()=>{
	assert.equal(sampleDocument(JSON.stringify(Array.from({length:90},(_,i)=>i))).fields[0].values.length,32);
	assert.equal(sampleDocument(JSON.stringify([Object.fromEntries(Array.from({length:90},(_,i)=>[i,i]))])).fields.length,80);
	assert.deepEqual(sampleDocument('[{"a":{"b":{"c":{"d":1}}},"ok":2}]').fields,[{path:["ok"],values:[2],array:false}]);
	assert.equal(sampleDocument('["'+"a".repeat(32768)+'",3]').fields.length,0);
	assert.doesNotThrow(()=>sampleDocument("[".repeat(32768)));
	assert.deepEqual(sampleDocument('[{"a":1,"b":notJSON}]').fields,[{path:["a"],values:[1],array:false}]);
});
