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
