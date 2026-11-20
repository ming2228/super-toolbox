import sharp from "sharp";
import {assertBatchSize,batchLayout,MAX_BATCH_PIXELS,resolveBatchCrop,validateBatchSettings,type BatchSettings} from "../../../shared/imageBatch.js";
import {imageTrimBounds} from "../../../shared/imageTrim.js";
import {extractImagePalette,replaceImageColors} from "../../../shared/imageColorReplace.js";

export async function analyzeBatchColorReference(input:Buffer) {
 const metadata=await sharp(input,{limitInputPixels:MAX_BATCH_PIXELS,animated:false,pages:1}).metadata();
 if(!['jpeg','png','webp','gif','tiff'].includes(metadata.format ?? '')) throw new Error('不支持的图片格式');
 assertBatchSize(metadata.width ?? 0,metadata.height ?? 0);
 const decoded=await sharp(input,{limitInputPixels:MAX_BATCH_PIXELS,animated:false,pages:1}).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
 const {width,height}=decoded.info; assertBatchSize(width,height);
 const data=new Uint8ClampedArray(decoded.data.buffer,decoded.data.byteOffset,decoded.data.byteLength);
 const palette=extractImagePalette({width,height,data});
 const scale=Math.min(1,256/Math.max(width,height)),previewWidth=Math.max(1,Math.round(width*scale)),previewHeight=Math.max(1,Math.round(height*scale));
 const preview:number[]=[];
 // Copy original RGBA samples without Canvas premultiplication or resampling color blends.
 for(let y=0;y<previewHeight;y++)for(let x=0;x<previewWidth;x++) {
  const offset=(Math.min(height-1,Math.floor(y*height/previewHeight))*width+Math.min(width-1,Math.floor(x*width/previewWidth)))*4;
  preview.push(data[offset],data[offset+1],data[offset+2],data[offset+3]);
 }
 return {palette,preview:{width:previewWidth,height:previewHeight,data:preview}};
}

export async function processBatchImage(input:Buffer,settings:BatchSettings):Promise<{data:Buffer;width:number;height:number;extension:string}> {
 // Validation disables the unselected operation, even if both UI drafts exist.
 const config=validateBatchSettings(settings);
 const metadata=await sharp(input,{limitInputPixels:MAX_BATCH_PIXELS,animated:false,pages:1}).metadata();
 if(!['jpeg','png','webp','gif','tiff'].includes(metadata.format ?? '')) throw new Error('不支持的图片格式');
 assertBatchSize(metadata.width ?? 0,metadata.height ?? 0);
 const decoded=await sharp(input,{limitInputPixels:MAX_BATCH_PIXELS,animated:false,pages:1}).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
 const {width,height}=decoded.info;
 assertBatchSize(width,height);
 const axis=config.operation==='resize' ? config.resize.mode==='padWidth'?'y':config.resize.mode==='padHeight'?'x':undefined : undefined;
 // Padding crops remove matching edges only along the permitted axis.
 const cropSettings=axis ? config.resize.axisCrop : config.crop;
 const sides={...cropSettings.sides};
 if(axis==='y') {sides.left=false;sides.right=false;}
 if(axis==='x') {sides.top=false;sides.bottom=false;}
 const crop=cropSettings.mode==='transparent' || cropSettings.mode==='color'
  ? imageTrimBounds({width,height,data:decoded.data},{enabled:true,mode:cropSettings.mode,color:cropSettings.color,tolerance:cropSettings.tolerance,sides})
  : resolveBatchCrop(width,height,cropSettings);
 if(!crop.width || !crop.height) throw new Error('裁切后没有剩余图片，结果为空');
 const layout=batchLayout(crop.width,crop.height,config.resize);
 const source = config.operation==='colorReplace'
  ? replaceImageColors({width,height,data:new Uint8ClampedArray(decoded.data.buffer,decoded.data.byteOffset,decoded.data.byteLength)},config.colorReplace).data
  : decoded.data;
 const resized=await sharp(source,{raw:{width,height,channels:4}}).extract({left:crop.x,top:crop.y,width:crop.width,height:crop.height}).resize(layout.imageWidth,layout.imageHeight,{fit:'fill'}).png().toBuffer();
 let output=sharp({create:{width:layout.width,height:layout.height,channels:4,background:config.background ?? {r:0,g:0,b:0,alpha:0}}}).composite([{input:resized,left:layout.x,top:layout.y}]);
 const format=config.format==='original' ? (metadata.format==='jpeg' || metadata.format==='webp'?metadata.format:'png') : config.format;
 if(format==='jpeg') output=output.flatten({background:config.jpegMatte}).jpeg({quality:config.quality});
 else if(format==='webp') output=output.webp({quality:config.quality});
 else output=output.png();
 return {data:await output.toBuffer(),width:layout.width,height:layout.height,extension:format==='jpeg'?'.jpg':`.${format}`};
}
