import {planBatchImage,validateBatchSettings} from "../../shared/imageBatch.ts";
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
        const plan=planBatchImage(width,height,settings,()=>input);
        if(settings.operation==="colorReplace")data.set(replaceImageColors(input,settings.colorReplace).data);
        return JSON.stringify(plan);
    }catch(e){return JSON.stringify({error:e.message});}
};
