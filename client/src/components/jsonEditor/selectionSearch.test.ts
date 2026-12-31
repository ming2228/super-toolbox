import {test} from "node:test";
import assert from "node:assert/strict";
import {SearchQuery} from "@codemirror/search";
import {Text} from "@codemirror/state";
import {queryForSelection} from "./selectionSearch.ts";
import {scanText,literal} from "../../utils/largeJsonSearch.ts";

test("prefill matches only the selected text in literal and regexp mode",()=>{
	for(const regexp of [false,true]) {
		for(const selection of ["用户🍊","price [5] $ ^?+{2}|().*","a\\nb","a\nb","a\tb","x".repeat(500)]) {
			const search=queryForSelection(selection,regexp);
			const text="a\nb # a\\nb # price 5 # "+selection;
			const cm=new SearchQuery({search,regexp,caseSensitive:true});
			const matches=[...cm.getCursor(Text.of(text.split("\n")))];
			assert.equal(matches.at(-1)?.from,text.length-selection.length);
			const query=regexp ? search : search.replace(/\\([nrt\\])/g,(_,ch)=>ch==="n"?"\n":ch==="r"?"\r":ch==="t"?"\t":"\\");
			assert.deepEqual(scanText({text,query,options:{...literal,regexp},kind:"last"}).spans[0],{offset:text.length-selection.length,length:selection.length});
		}
	}
});

test("empty and oversized selections do not override the current search",()=>{
	assert.equal(queryForSelection("",false),"");
	assert.equal(queryForSelection("x".repeat(65537),true),"");
});
