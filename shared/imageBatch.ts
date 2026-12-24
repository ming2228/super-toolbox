import {createColorReplaceSettings,validateColorReplaceSettings,type ColorReplaceSettings} from './imageColorReplace.js';
import {imageTrimBounds,type PixelBuffer} from './imageTrim.js';
export const MAX_BATCH_EDGE=16384;
export const MAX_BATCH_PIXELS=32_000_000;
export type BatchCrop={mode:'none'|'free'|'transparent'|'color';unit:'pixels'|'percent';x:number;y:number;width:number;height:number;color:{r:number;g:number;b:number;a:number};tolerance:number;sides:{top:boolean;bottom:boolean;left:boolean;right:boolean}};
export type BatchAlignment='start'|'center'|'end'|'offset';
export type BatchResize={mode:'none'|'width'|'height'|'padWidth'|'padHeight'|'padBoth';width:number;height:number;alignX:BatchAlignment;alignY:BatchAlignment;x:number;y:number;axisCrop:BatchCrop};
export type BatchSettings={operation:'crop'|'resize'|'colorReplace';crop:BatchCrop;resize:BatchResize;colorReplace:ColorReplaceSettings;background:string|null;format:'original'|'png'|'jpeg'|'webp';quality:number;jpegMatte:string};
export type BatchFileResult={id:string;name:string;status:'pending'|'running'|'completed'|'failed'|'cancelled';outputName?:string;width?:number;height?:number;error?:string};
export type ImageBatchJob={id:string;status:'uploading'|'queued'|'running'|'completed'|'cancelled';outputDirectory:string;files:BatchFileResult[];total:number;processed:number;succeeded:number;failed:number;cancelRequested:boolean;createdAt:number};

export function createBatchCrop():BatchCrop {
 return {mode:'none',unit:'pixels',x:0,y:0,width:800,height:600,color:{r:255,g:255,b:255,a:255},tolerance:10,sides:{top:true,bottom:true,left:true,right:true}};
}
export function createBatchSettings():BatchSettings {
 return {operation:'crop',crop:createBatchCrop(),resize:{mode:'none',width:800,height:600,alignX:'center',alignY:'center',x:0,y:0,axisCrop:createBatchCrop()},colorReplace:createColorReplaceSettings(),background:null,format:'original',quality:95,jpegMatte:'#ffffff'};
}
function record(value:unknown):Record<string,unknown> {
 if(value===undefined) return {};
 if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error('参数必须是对象');
 return value as Record<string,unknown>;
}
function choice<T extends string>(value:unknown,fallback:T,choices:readonly T[],label:string):T {
 if(value===undefined) return fallback;
 if(typeof value!=='string' || !choices.includes(value as T)) throw new Error(`${label}无效`);
 return value as T;
}
function number(value:unknown,fallback:number,min:number,max:number,label:string,integer=true):number {
 if(value===undefined) return fallback;
 if(typeof value!=='number' || !Number.isFinite(value) || value<min || value>max || (integer && !Number.isInteger(value))) throw new Error(`${label}超出有效范围`);
 return value;
}
function hex(value:unknown,fallback:string):string {
 if(value===undefined) return fallback;
 if(typeof value!=='string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error('背景色必须是六位十六进制颜色');
 return value;
}
function validateBatchCrop(input:unknown):BatchCrop {
 const crop=record(input),defaults=createBatchCrop(),color=record(crop.color),sides=record(crop.sides);
 const unit=choice(crop.unit,'pixels',['pixels','percent'],'裁切坐标单位');
 const limit=unit==='percent'?100:MAX_BATCH_EDGE;
 const parsedSides={...defaults.sides};
 for(const key of ['top','bottom','left','right'] as const) {
  if(sides[key]!==undefined && typeof sides[key]!=='boolean') throw new Error('裁切方向无效');
  if(typeof sides[key]==='boolean') parsedSides[key]=sides[key];
 }
 const parsedColor={...defaults.color};
 for(const key of ['r','g','b','a'] as const) parsedColor[key]=number(color[key],parsedColor[key],0,255,'颜色通道');
 return {mode:choice(crop.mode,'none',['none','free','transparent','color'],'裁切模式'),unit,
   x:number(crop.x,0,0,limit,'裁切X',unit==='pixels'),y:number(crop.y,0,0,limit,'裁切Y',unit==='pixels'),
   width:number(crop.width,unit==='percent'?100:800,unit==='percent'?0.001:1,limit,'裁切宽度',unit==='pixels'),height:number(crop.height,unit==='percent'?100:600,unit==='percent'?0.001:1,limit,'裁切高度',unit==='pixels'),
   color:parsedColor,tolerance:number(crop.tolerance,10,0,100,'颜色容差',false),sides:parsedSides};
}
export function validateBatchSettings(input:unknown):BatchSettings {
 const value=record(input),resize=record(value.resize);
 const axisCrop=record(resize.axisCrop);
 if(axisCrop.mode==='free') throw new Error('单轴向裁切不支持自由裁切，请选择透明边缘或颜色边缘');
 const settings:BatchSettings={
  operation:choice(value.operation,'crop',['crop','resize','colorReplace'],'处理功能'),crop:validateBatchCrop(value.crop),
  colorReplace:value.operation==='colorReplace'?validateColorReplaceSettings(value.colorReplace):createColorReplaceSettings(),
  resize:{mode:choice(resize.mode,'none',['none','width','height','padWidth','padHeight','padBoth'],'尺寸模式'),width:number(resize.width,800,1,MAX_BATCH_EDGE,'目标宽度'),height:number(resize.height,600,1,MAX_BATCH_EDGE,'目标高度'),
   alignX:choice(resize.alignX,'center',['start','center','end','offset'],'水平位置'),alignY:choice(resize.alignY,'center',['start','center','end','offset'],'垂直位置'),x:number(resize.x,0,0,MAX_BATCH_EDGE,'固定X'),y:number(resize.y,0,0,MAX_BATCH_EDGE,'固定Y'),axisCrop:validateBatchCrop(axisCrop)},
  background:value.background===null || value.background===undefined?null:hex(value.background,'#ffffff'),
  format:choice(value.format,'original',['original','png','jpeg','webp'],'输出格式'),quality:number(value.quality,95,1,100,'质量'),jpegMatte:hex(value.jpegMatte,'#ffffff')
 };
 // The UI retains both drafts when switching functions; only the selected
 // operation may reach either the browser submission or the Node processor.
 if(settings.operation==='crop') {settings.resize.mode='none';settings.resize.axisCrop.mode='none';}
 else if(settings.operation==='resize') {
  settings.crop.mode='none';
  if(settings.resize.mode!=='padWidth' && settings.resize.mode!=='padHeight') settings.resize.axisCrop.mode='none';
 }
 else {
  settings.crop.mode='none';settings.resize.mode='none';settings.resize.axisCrop.mode='none';
  if(!settings.colorReplace.rules.length) throw new Error('请先添加颜色替换规则');
 }
 if(settings.operation!=='colorReplace') settings.colorReplace=createColorReplaceSettings();
 return settings;
}
export function assertBatchSize(width:number,height:number) {
 if(!Number.isInteger(width) || !Number.isInteger(height) || width<1 || height<1 || width>MAX_BATCH_EDGE || height>MAX_BATCH_EDGE || width*height>MAX_BATCH_PIXELS) throw new Error('图片尺寸超限：单边最多16384像素，总像素最多3200万');
}
export function resolveBatchCrop(width:number,height:number,crop:BatchCrop) {
 if(crop.mode!=='free') return {x:0,y:0,width,height};
 const sx=crop.unit==='percent'?width/100:1,sy=crop.unit==='percent'?height/100:1;
 const x=Math.min(width,Math.floor(crop.x*sx)),y=Math.min(height,Math.floor(crop.y*sy));
 const right=Math.min(width,Math.ceil((crop.x+crop.width)*sx)),bottom=Math.min(height,Math.ceil((crop.y+crop.height)*sy));
 if(right<=x || bottom<=y) throw new Error('裁切区域在图片范围外');
 return {x,y,width:right-x,height:bottom-y};
}
function offset(space:number,align:BatchAlignment,value:number) {
 return align==='start'?0:align==='end'?space:align==='offset'?Math.min(space,value):Math.round(space/2);
}
export function batchLayout(sourceWidth:number,sourceHeight:number,resize:BatchResize) {
 assertBatchSize(sourceWidth,sourceHeight);
 let scale=1;
 if(resize.mode==='width') scale=resize.width/sourceWidth;
 if(resize.mode==='height') scale=resize.height/sourceHeight;
 if(resize.mode==='padWidth') scale=Math.min(1,resize.width/sourceWidth);
 if(resize.mode==='padHeight') scale=Math.min(1,resize.height/sourceHeight);
 if(resize.mode==='padBoth') scale=Math.min(1,resize.width/sourceWidth,resize.height/sourceHeight);
 const imageWidth=Math.max(1,Math.round(sourceWidth*scale)),imageHeight=Math.max(1,Math.round(sourceHeight*scale));
 const width=resize.mode==='padWidth' || resize.mode==='padBoth'?resize.width:imageWidth;
 const height=resize.mode==='padHeight' || resize.mode==='padBoth'?resize.height:imageHeight;
 assertBatchSize(width,height);
 return {width,height,imageWidth,imageHeight,x:offset(width-imageWidth,resize.alignX,resize.x),y:offset(height-imageHeight,resize.alignY,resize.y)};
}

// Use validated settings. Only edge detection needs to read back the full image from a canvas.
export function planBatchImage(width:number,height:number,settings:BatchSettings,readPixels:()=>PixelBuffer) {
 const {operation,crop,resize}=settings;
 const axis=operation==='resize' && (resize.mode==='padWidth'?'y':resize.mode==='padHeight'?'x':null);
 const c=axis?resize.axisCrop:crop;
 const sides={...c.sides};
 if(axis==='y') sides.left=sides.right=false;
 if(axis==='x') sides.top=sides.bottom=false;
 const rect=c.mode==='transparent'||c.mode==='color'
  ? imageTrimBounds(readPixels(),{...c,mode:c.mode,enabled:true,sides})
  : resolveBatchCrop(width,height,c);
 if(!rect.width || !rect.height) throw new Error('裁切后没有剩余图片');
 return {rect,layout:batchLayout(rect.width,rect.height,resize)};
}
