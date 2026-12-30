// Compiled only inside the existing sandbox. Each wrapper passes the source
// row to the original language without parsing its numbers in the host.
export function wrapper({lang,filter,sort},object,length){
 const args=object?'key,value':'item,index,length'
 const obj=object
 switch(lang){
 case 'javascript': case 'typescript':
 return `function keep(${args}){${filter||'return true;'}\n}
function field(${args}){${sort||'return null;'}\n}
return data.map(([i,k,v])=>{
 const args=${obj?'[k,v]':'[v,i,'+length+']'}
 const ok=keep(...args)
 if(typeof ok!=="boolean")throw Error("non-boolean filter")
 const x=ok?field(...args):null
 return [ok,typeof x==="number"||typeof x==="bigint"||typeof x==="string"||Decimal.isDecimal(x)?x:null]
})`
 case 'lua':
 return `local function keep(${args}) ${filter||'return true'}\nend
local function field(${args}) ${sort||'return null'}\nend
local out={}
for i,r in ipairs(data) do
 local ok=keep(${obj?'r[2],r[3]':'r[3],r[1],'+length})
 assert(type(ok)=='boolean','non-boolean filter')
 local k=null
 if ok then k=field(${obj?'r[2],r[3]':'r[3],r[1],'+length}) end
 out[i]=array{ok,k or null}
end
return array(out)`
 case 'python':
 return `keep=_script_function("keep(${args})",${JSON.stringify(filter||'return True')})
field=_script_function("field(${args})",${JSON.stringify(sort||'return None')})
out=[]
for i,k,v in data:
    args=${obj?'(k,v)':'(v,i,'+length+')'}
    ok=keep(*args)
    if type(ok) is not bool: raise ValueError("non-boolean filter")
    out.append([ok,field(*args) if ok else None])
return out`
 case 'ruby':
 return `def keep(${args})
${filter||'return true'}
end
def field(${args})
${sort||'return nil'}
end
return data.map do |i,k,v|
 args=${obj?'[k,v]':'[v,i,'+length+']'}
 ok=keep(*args)
 raise "non-boolean filter" unless ok==true || ok==false
 [ok,ok ? field(*args) : nil]
end`
 case 'php':{
 const params=args.split(',').map(a=>'$'+a).join(',')
 return `$keep=function(${params}){${filter||'return true;'}\n};
$field=function(${params}){${sort||'return null;'}\n};
$out=[];
foreach($data as $r){
 $a=${obj?'[$r[1],$r[2]]':'[$r[2],$r[0],'+length+']'};
 $ok=$keep(...$a);
 if(!is_bool($ok)) throw new Exception("non-boolean filter");
 $out[]=[$ok,$ok?$field(...$a):null];
}
return $out;`
 }
 default:throw Error('unsupported language')
 }
}
