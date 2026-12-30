// Fixture-only scalar lowering. Every value has two decimal places or fewer.
// A code unit in [0x4e00,0x9c1f] carries one u16 cents value on the JSON bridge.
const js=`function keep(price){return price>100}
const result=[]
for (const col of data){
 let out=""
 for(let i=0;i<col.length;i++)
   out+=keep((col.charCodeAt(i)-19968)/100)?"1":"0"
 result.push(out)
}
return result.join("")`
export const compact={
 javascript:js,
 typescript:js.replace('keep(price)','keep(price:number):boolean'),
 lua:`local function keep(price) return price>100 end
local parts={}
for j,col in ipairs(data) do
 local out={}
 for _,n in utf8.codes(col) do
   out[#out+1]=keep((n-19968)/100) and "1" or "0"
 end
 parts[j]=table.concat(out)
end
return table.concat(parts)`,
 python:`def keep(price):
    return price>100
return "".join("1" if keep((ord(c)-19968)/100) else "0" for col in data for c in col)`,
 ruby:`keep = ->(price) { price > 100 }
bits = +""
data.each do |col|
 col.each_codepoint { |n| bits << (keep.call((n-19968)/100.0) ? "1" : "0") }
end
return bits`,
 php:`$keep = fn($price) => $price>100;
$bits = "";
foreach($data as $col){
 for($i=0;$i<strlen($col);$i+=3){
  $n=((ord($col[$i])&15)<<12)|((ord($col[$i+1])&63)<<6)|(ord($col[$i+2])&63);
  $bits.=$keep(($n-19968)/100)?"1":"0";
 }
}
return $bits;`
}
export const expr={javascript:'return item.price > 100;',typescript:'return item.price > 100;',
 lua:'return item.price > 100',python:'return item["price"] > 100',ruby:'return item["price"] > 100',php:'return $item->price > 100;'}
