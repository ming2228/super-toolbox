import {batchLayout,resolveBatchCrop,validateBatchSettings} from "../../shared/imageBatch.ts";
import {imageTrimBounds} from "../../shared/imageTrim.ts";
import {extractImagePalette,replaceImageColors} from "../../shared/imageColorReplace.ts";

globalThis.imagePlan=(raw,width,height,buffer)=>{
    try {
        const {action,settings}=JSON.parse(raw);
        if(action==="validate")return JSON.stringify(validateBatchSettings(settings));
        const data=new Uint8ClampedArray(buffer);
        const input={width,height,data};
        if(action==="preview"){
            const scale=Math.min(1,256/Math.max(width,height));
            const w=Math.max(1,Math.round(width*scale)),h=Math.max(1,Math.round(height*scale));
            const pixels=[];
            for(let y=0;y<h;y++)for(let x=0;x<w;x++){
                const i=(Math.floor(y*height/h)*width+Math.floor(x*width/w))*4;
                pixels.push(data[i],data[i+1],data[i+2],data[i+3]);
            }
            return JSON.stringify({palette:extractImagePalette(input),preview:{width:w,height:h,data:pixels}});
        }
        const {operation,crop,resize,colorReplace}=settings;
        const axis=operation==="resize"&&(resize.mode==="padWidth"?"y":resize.mode==="padHeight"?"x":null);
        const c=axis?resize.axisCrop:crop;
        const sides={...c.sides};
        if(axis==="y")sides.left=sides.right=false;
        if(axis==="x")sides.top=sides.bottom=false;
        const rect=["transparent","color"].includes(c.mode)?imageTrimBounds(input,{...c,enabled:true,sides}):resolveBatchCrop(width,height,c);
        if(!rect.width||!rect.height)throw Error("裁切后没有剩余图片");
        if(operation==="colorReplace")data.set(replaceImageColors(input,colorReplace).data);
        return JSON.stringify({rect,layout:batchLayout(rect.width,rect.height,resize)});
    }catch(e){return JSON.stringify({error:e.message});}
};
