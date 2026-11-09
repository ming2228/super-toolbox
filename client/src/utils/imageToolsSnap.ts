import type {LayerFrame} from "./imageToolsDocument.ts";

export type SnapGuides = {x?: number; y?: number};

function snapAxis(position:number,size:number,bound:number,threshold:number): {position:number;guide?:number} {
 const anchors=[{position:0,guide:0},{position:(bound-size)/2,guide:bound/2},{position:bound-size,guide:bound}];
 const nearest=anchors.reduce((a,b)=>Math.abs(b.position-position)<Math.abs(a.position-position)?b:a);
 return Math.abs(nearest.position-position)<=threshold ? nearest : {position};
}

export function snapLayerFrame(frame:LayerFrame,canvas:{width:number;height:number},threshold:number): {frame:LayerFrame;guides:SnapGuides} {
 const x=snapAxis(frame.x,frame.width,canvas.width,threshold);
 const y=snapAxis(frame.y,frame.height,canvas.height,threshold);
 const guides:SnapGuides={};
 if(x.guide!==undefined) guides.x=x.guide;
 if(y.guide!==undefined) guides.y=y.guide;
 return {frame:{...frame,x:Math.round(x.position),y:Math.round(y.position)},guides};
}
