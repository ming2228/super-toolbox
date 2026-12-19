export function addresses(url){
    // Query values and HTTP methods are not part of endpoint identity.
    const text=String(url??"").trim().split(/[?#]/)[0]
        .replace(/\{\{\s*([^{}]*?)\s*\}\}/g,"{{$1}}")
        .replace(/^(https?):\/\/[^/]+/i,s=>s.toLowerCase().replace(/^http:\/\/(.+):80$/,"http://$1").replace(/^https:\/\/(.+):443$/,"https://$1"));
    const parts=[];
    for(const piece of text.replace(/%([\da-f]{2})/gi,(s,n)=>{
        const c=String.fromCharCode(parseInt(n,16));
        return /[A-Za-z0-9._~-]/.test(c)?c:s.toUpperCase();
    }).split("/")){
        if(piece==="..")parts.pop();
        else if(piece!==".")parts.push(piece);
    }
    return parts.join("/").replace(/\/+$/,"");
}
