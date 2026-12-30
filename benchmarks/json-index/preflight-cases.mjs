import {cases} from './phase-cases.mjs'
export const langs=['javascript','typescript','lua','python','ruby','php']
const nested=['item.data.lines[0].name','item["data"].lines[0]["name"]','item.data.lines[1].name','item["data"]["lines"][0]["name"]','item["data"]["lines"][0]["name"]','$item->data->lines[0]->name']
const suffix=i=>[0,1,5].includes(i)?';':''
const aliases=[
 'const {data} = item; const line = data.lines[0]; return line.name;',
 'let p = item.data; return p.lines[0].name;',
 'local p = item.data; return p.lines[1].name',
 'p = item["data"]\nreturn p["lines"][0]["name"]',
 'p = item["data"]\nreturn p["lines"][0]["name"]',
 '$p = $item->data; return $p->lines[0]->name;'
]
const filters=['return index < length && item.ok === true;','return index < length && item.ok === true;','return index < length and item.ok == true','return index < length and item["ok"] == True','return index < length && item["ok"] == true','return $index < $length && $item->ok === true;']
const dynamic=['return item[item.field] > 1;','return item[item.field] > 1;','return item[item.field] > 1','return item[item["field"]] > 1','return item[item["field"]] > 1','return $item->{$item->field} > 1;']
const dynamicSort=['return item[item.field];','return item[item.field];','return item[item.field]','return item[item["field"]]','return item[item["field"]]','return $item->{$item->field};']
const ofilter=['return value.ok && key !== "z";','return value.ok && key !== "z";','return value.ok and key ~= "z"','return value["ok"] and key != "z"','return value["ok"] && key != "z"','return $value->ok && $key !== "z";']
export function* tests(mode){
 for(const [i,lang] of langs.entries()){
   if(mode==='orders'){
     yield {name:'orders',spec:{lang,filter:cases[lang][3],sort:cases[lang][4]},file:'orders.json',expected:'orders'}
     continue
   }
   if(mode==='large'){
     yield {name:'large',spec:{lang,sort:'return '+nested[i]+suffix(i)},file:'varied.json',expected:'large'}
     continue
   }
   yield {name:'alias',spec:{lang,filter:filters[i],sort:aliases[i]},input:'[{"ok":true,"data":{"lines":[{"name":"\\uD83D\\uDE00"}]}},{"ok":false},{"ok":true,"data":{"lines":[{"name":"A"}]}},{"ok":true,"data":{"lines":[{"name":"\\u0061"}]}}]',expected:[2,3,0]}
   yield {name:'object',spec:{lang,filter:ofilter[i],sort:lang==='php'?'return $key;':'return key'+suffix(i)},input:'{"水":{"ok":true},"z":{"ok":true},"a":{"ok":true},"b":{"ok":false}}',expected:[2,0]}
   yield {name:'precision',spec:{lang,sort:'return '+(['python','ruby'].includes(lang)?'item["v"]':lang==='php'?'$item->v':'item.v')+suffix(i),desc:true},input:'[{"v":9007199254740993},{"v":null},{"v":9007199254740992},{"v":1.00000000000000000001},{"v":1.00000000000000000002},{"v":false},{"v":1e-500},{"v":0},{"v":{}},{"v":[]}]',expected:[0,2,4,3,6,7,1,5,8,9]}
   if(i<2)yield {name:'bigintType',spec:{lang,filter:'return typeof item.v === "bigint";'},input:'[{"v":9007199254740993},{"v":1}]',expected:[0],fallback:1}
   if(lang==='python')yield {name:'multiline',spec:{lang,filter:'return item == """a\nb"""'},input:JSON.stringify(['a\nb','a b']),expected:[0],fallback:2}
   if(['python','ruby','php'].includes(lang)){
    const filter={python:'return isinstance(item["v"],float)',ruby:'return item["v"].is_a?(Float)',php:'return is_object($item->v);'}[lang]
    yield {name:'decimalType',spec:{lang,filter},input:'[{"v":1.5}]',expected:lang==='php'?[0]:[],fallback:1}
   }
   if(i<2)yield {name:'exactFallback',spec:{lang,sort:dynamicSort[i]},input:'[{"field":"p","p":1.00000000000000000002},{"field":"p","p":1.00000000000000000001}]',expected:[1,0],fallback:2}
   yield {name:'fallback',spec:{lang,filter:dynamic[i],sort:dynamicSort[i]},input:'[{"field":"p","p":3},{"field":"p","p":1},{"field":"q","q":2}]',expected:[2,0],fallback:3}
 }
}
