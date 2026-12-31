// Same filter and descending key as the saved order pipeline.
export const cases=[];
const actions={
	javascript:["","item.properties = null","delete item.properties"],
	typescript:["","item.properties = null","delete item.properties"],
	python:["pass","item['properties'] = None","item.pop('properties', None)"],
	ruby:["","item['properties'] = nil","item.delete('properties')"],
	php:["","$item->properties = null;","unset($item->properties);"],
	lua:["","item.properties = null","item.properties = nil"]
};
function example(lang, action, body) {
	const js=lang==="javascript"||lang==="typescript";
	const field=k=>lang==="php"?"$item->"+k:lang==="ruby"||lang==="python"?"item['"+k+"']":"item."+k;
	const filter="return "+field("quantity")+(js||lang==="php"?" === ":" == ")+"1"+(lang==="php"?";":"");
	const sort="return "+field("amount")+(lang==="php"?";":"");
	let transform;
	switch(lang){
		case "python": transform="try:\n    item['properties'] = json.loads(item['properties'], parse_float=_decimal)\nexcept Exception:\n    "+body+"\nreturn item";break;
		case "ruby": transform="begin\n  item['properties'] = JSON.parse(item['properties'], decimal_class: ToolboxDecimal)\nrescue StandardError\n  "+body+"\nend\nreturn item";break;
		case "php": transform="try { $item->properties = json_decode_exact($item->properties); } catch (Throwable $e) { "+body+" } return $item;";break;
		case "lua": transform="local ok, parsed = tryParseJson(item.properties)\nif ok then item.properties = parsed else "+body+" end\nreturn item";break;
		default: transform="try {\n  item.properties = JSON.parse(item.properties)\n} catch (error) {\n  "+body+"\n}\nreturn item";
	}
	cases.push({lang,name:lang+"-"+action,filter,sort,transform,desc:true});
}
for(const [lang,bodies] of Object.entries(actions)) bodies.forEach((body,i)=>example(lang,["keep","null","delete"][i],body));
for(const [action,value] of Object.entries({undefined:"undefined",empty:'""',zero:"0",false:"false",object:"{}",array:"[]",copy:"item.price",default:"item.other ?? null",multi:"null; item.invalid = true"}))
	example("javascript",action,"item.properties = "+value);

// Explicit selection only. Keep the historical catch benchmark unchanged.
export const stringifyCases=cases.filter(c=>c.name.endsWith("-keep")).map(spec=>{
	const {lang}=spec;
	const js="try { item.propertiesCopy = JSON.stringify(JSON.parse(item.properties)) } catch (error) {}\nreturn item";
	const transform={
		javascript:js,typescript:js,
		python:"try:\n    item['propertiesCopy'] = json.dumps(json.loads(item['properties']))\nexcept Exception:\n    pass\nreturn item",
		ruby:"begin\n  item['propertiesCopy'] = JSON.generate(JSON.parse(item['properties']))\nrescue StandardError\nend\nreturn item",
		php:"try { $item->propertiesCopy = json_encode_exact(json_decode_exact($item->properties)); } catch (Throwable $e) {} return $item;",
		lua:"local ok, parsed = tryParseJson(item.properties)\nif ok then item.propertiesCopy = stringifyJson(parsed) end\nreturn item"
	}[lang];
	return {...spec,name:lang+"-stringify",transform};
});

export const dateCase={
    ...cases.find(c=>c.name==="javascript-keep"),name:"javascript-date",
    transform:"try { item.create_time = Math.floor(new Date(item.create_time).getTime()/1000) } catch(_){}\nreturn item"
};

// Each language returns [order id, original index, integer sum, exact decimal].
// Keep all 451435 matches, including repeated order ids, in stable sort order.
export const dialectCases=cases.filter(c=>c.name.endsWith("-keep")).map(spec=>{
	const js='return [item.order_id,index,[item.quantity,index].reduce((s,v)=>s+v,0),decimal(item.quantity).plus("0.25")]';
	const transform={
		javascript:js,typescript:js,
		python:'return [item["order_id"],index,sum([item["quantity"],index]),Decimal(item["quantity"])+Decimal("0.25")]',
		ruby:'return [item["order_id"],index,[item["quantity"],index].sum,BigDecimal(item["quantity"])+BigDecimal("0.25")]',
		php:'return [$item->order_id,$index,array_sum([$item->quantity,$index]),decimal($item->quantity)->add("0.25")];',
		lua:'local s=0; for _,v in ipairs({item.quantity,index}) do s=s+v end; return {item.order_id,index,s,decimal(item.quantity):plus("0.25")}'
	}[spec.lang];
	return {...spec,name:spec.lang+"-dialect",transform};
});

// The saved order pipeline formats to minutes and divides four cent amounts.
export const divisionCases=["plain","decimal"].map(method=>{
	const decimal=method==="decimal";
	const fields=["price","unit_price","amount","one_price"];
	const transform=[
		'try {',
		'  item.create_time = dayjs(item.create_time).format("YYYY-MM-DD HH:mm")',
		'}catch(_){}',
		'const d_100 = '+(decimal?"decimal(100)":"100")+";",
		...fields.map(k=>"item."+k+" = "+(decimal?"decimal(item."+k+").div(d_100)":"item."+k+" / d_100")),
		'return item'
	].join("\n");
	return {...cases.find(c=>c.name==="javascript-keep"),name:"division-"+method,transform};
});

// Same ordered rows in all six runtimes. The second update reads the first.
export const editCases=dialectCases.map(spec=>{
	const lang=spec.lang;
	const a=lang==="php"?"$item->quantity":lang==="python"||lang==="ruby"?'item["quantity"]':"item.quantity";
	const b=lang==="php"?"$item->amount":lang==="python"||lang==="ruby"?'item["amount"]':"item.amount";
	const id=lang==="php"?"$item->order_id":lang==="python"||lang==="ruby"?'item["order_id"]':"item.order_id";
	const i=lang==="php"?"$index":"index";
	const first=["javascript","typescript"].includes(lang)?a+" += "+i:a+" = "+a+" + "+i;
	const values=[id,i,a,b].join(",");
	const transform=[first,b+" = "+a+" + 2","return "+(lang==="lua"?"{"+values+"}":"["+values+"]")].join(lang==="php"?";\n":"\n")+(lang==="php"?";":"");
	return {...spec,name:lang+"-edit",transform};
});

// Real export: keep enough members for the large-document pipeline while
// scanning all 500k input records. Test equivalent success and error branches.
export function guardCases(count=20000) {
	const js=`try {
  item.price = item.price + 1;
  item.unit_id = JSON.parse(item.unit_id);
  item.amount = item.amount + 2;
} catch (_) {
  item.quantity = 0;
}
return item;`;
	const scripts={
		javascript:js,typescript:js,
		python:`try:
    item['price'] = item['price'] + 1
    item['unit_id'] = json.loads(item['unit_id'], parse_float=Decimal)
    item['amount'] = item['amount'] + 2
except Exception:
    item['quantity'] = 0
return item`,
		ruby:`begin
  item['price'] = item['price'] + 1
  item['unit_id'] = JSON.parse(item['unit_id'], decimal_class: ToolboxDecimal)
  item['amount'] = item['amount'] + 2
rescue StandardError
  item['quantity'] = 0
end
return item`,
		php:`try {
  $item->price = $item->price + 1;
  $item->unit_id = json_decode_exact($item->unit_id);
  $item->amount = $item->amount + 2;
} catch (Throwable $e) {
  $item->quantity = 0;
}
return $item;`,
		lua:`item.price = item.price + 1
local ok, parsed = tryParseJson(item.unit_id)
if ok then
  item.unit_id = parsed
  item.amount = item.amount + 2
else
  item.quantity = 0
end
return item`
	};
	return Object.entries(scripts).map(([lang,transform])=>({
		lang,name:lang+"-guard",desc:true,transform,
		filter:lang==="php"?"return $index < "+count+";":"return index < "+count,
		sort:lang==="php"?"return $item->amount;":lang==="ruby"||lang==="python"?"return item['amount']":"return item.amount"
	}));
}
