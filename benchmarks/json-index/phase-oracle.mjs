import {cases} from './phase-cases.mjs'
// Run the exact return statements inside each project interpreter.
// Four booleans, an integer key and a check against the dictionary string.
export function program(lang){
 const defs=cases[lang].map((s,i)=>{
   const name='f'+i
   switch(lang){
    case 'python':return 'def '+name+'(item,index,length):\n    '+s
    case 'ruby':return 'def '+name+'(item,index,length)\n'+s+'\nend'
    case 'php':return '$'+name+' = function($item,$index,$length){'+s+'};'
    case 'lua':return 'local function '+name+'(item,index,length) '+s+' end'
    default:return 'function '+name+'(item,index,length){'+s+'}'
   }
 }).join('\n')+'\n'
 const call=i=>lang==='php'?'$f'+i+'($item,$idx,$n)':'f'+i+'(item,idx,n)'
 const mask=[0,1,2,3].map(i=>{
   const c=call(i),k=1<<i
   if(lang==='lua')return '('+c+' and '+k+' or 0)'
   if(lang==='python')return '('+str(k)+' if '+c+' else 0)'
   return '('+c+' ? '+k+' : 0)'
 }).join('+')
 function str(x){return String(x)}
 if(lang==='python')return defs+`item=data["common"]
n=data["length"]
out=[]
for idx,(num,cents) in enumerate(data["rows"],data["start"]):
    item["id"]=num
    item["price"]=cents/100
    out.append(chr(65+${mask})+str(${call(4)})+("1" if ${call(5)}==data["expected"] else "0"))
return "".join(out)`
 if(lang==='ruby')return defs+`item=data["common"]
n=data["length"]
out=+""
data["rows"].each_with_index do |pair,j|
 idx=data["start"]+j
 item["id"]=pair[0]
 item["price"]=pair[1]/100.0
 out << (65+${mask}).chr << ${call(4)}.to_s << (${call(5)} == data["expected"] ? "1" : "0")
end
return out`
 if(lang==='lua')return defs+`local item,n,out=data.common,data.length,{}
for j,pair in ipairs(data.rows) do
 local idx=data.start+j-1
 item.id=pair[1]
 item.price=pair[2]/100
 out[j]=string.char(65+${mask})..tostring(${call(4)})..(${call(5)}==data.expected and '1' or '0')
end
return table.concat(out)`
 if(lang==='php')return defs+`$item=$data->common;
$n=$data->length;
$out="";
foreach($data->rows as $j=>$pair){
 $idx=$data->start+$j;
 $item->id=$pair[0];
 $item->price=$pair[1]/100;
 $out.=chr(65+${mask}).strval(${call(4)}).(${call(5)}===$data->expected?"1":"0");
}
return $out;`
 return defs+`const item=data.common,n=data.length,out=[]
for(let j=0;j<data.rows.length;j++){
 const idx=data.start+j
 item.id=data.rows[j][0]
 item.price=data.rows[j][1]/100
 out.push(String.fromCharCode(65+${mask})+${call(4)}+(${call(5)}===data.expected?"1":"0"))
}
return out.join("")`
}
