// Only the two-decimal fixture uses this fixed-width transport.
const js = `function keep(item){return item.price>100}
const bits=[]
for(let i=0;i<data.length;i+=6){
  const item={price:Number(data.slice(i,i+6))}
  bits.push(keep(item)?"1":"0")
}
return bits.join("")`
export const predicates={
 javascript:js,
 typescript:js.replace('keep(item)','keep(item:{price:number}):boolean'),
 lua:`local function keep(item) return item.price > 100 end
local bits={}
for i=1,#data,6 do
 local item={price=tonumber(string.sub(data,i,i+5))}
 bits[#bits+1]=keep(item) and "1" or "0"
end
return table.concat(bits)`,
 python:`def keep(item):
    return item["price"] > 100
return "".join("1" if keep({"price":float(data[i:i+6])}) else "0" for i in range(0,len(data),6))`,
 ruby:`keep = ->(item) { item["price"] > 100 }
bits = +""
(0...data.bytesize).step(6) do |i|
  item = {"price" => data.byteslice(i,6).to_f}
  bits << (keep.call(item) ? "1" : "0")
end
return bits`,
 php:`$keep = fn($item) => $item->price > 100;
$bits = "";
for($i=0;$i<strlen($data);$i+=6){
 $item=(object)["price"=>(float)substr($data,$i,6)];
 $bits.=$keep($item)?"1":"0";
}
return $bits;`
}
