import {useEffect, useMemo, useRef, useState} from "react";
import {Alert, Button, Checkbox, ColorPicker, Flex, Modal, Select, Slider, Space, Spin, Typography} from "antd";
import {BgColorsOutlined} from "@ant-design/icons";
import type {ImageLayer, LayerFrame} from "../../utils/imageToolsDocument.ts";
import type {ImageOps} from "../../utils/imageToolsTypes.ts";
import type {ApplyImageOpsFn} from "../../utils/imageToolsCompute.ts";
import {cropRectFromDrag} from "../../utils/imageToolsList.ts";
import {croppedLayerFrame} from "../../utils/imageToolsRender.ts";
import {
 createCropSettings, cropOpsFromSettings, cropRectForSettings, rgbaColorCss, sampleImageColor,
 type CropMode, type CropRect
} from "../../utils/imageToolsCrop.ts";
import ImageNumberInput from "./ImageNumberInput.tsx";

type Props = {layer: ImageLayer; apply: ApplyImageOpsFn; onCancel: () => void; onApply: (ops: ImageOps, frame: LayerFrame) => void};

export default function ImageCropModal({layer, apply, onCancel, onApply}: Props) {
 const [settings,setSettings]=useState(()=>createCropSettings(layer.source,layer.ops));
 const [autoRect,setAutoRect]=useState(()=>cropRectForSettings(layer.source,settings));
 // Free crop is already stored in settings; copying it into state in an effect
 // creates a second update chain through all four controlled number inputs.
 const rect=useMemo(()=>settings.mode==="free" ? cropRectForSettings(layer.source,settings) : autoRect,[layer.source,settings,autoRect]);
 const [computing,setComputing]=useState(false);
 const [saving,setSaving]=useState(false);
 const [picking,setPicking]=useState(false);
 const [colorCleared,setColorCleared]=useState(false);
 const [error,setError]=useState("");
 // Modal mounts its children lazily, after this component's initial effects.
 // Track the actual canvas attachment so its first draw cannot be missed.
 const [previewCanvas,setPreviewCanvas]=useState<HTMLCanvasElement | null>(null);
 const sourceCanvas=useRef<HTMLCanvasElement | null>(null);
 const drag=useRef<{x:number;y:number;pointer:number} | null>(null);
 const mounted=useRef(true);
 useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);

 useEffect(()=>{
  if(settings.mode==="free") {
   if(error) setError("");
   if(computing) setComputing(false);
   return;
  }
  setError("");
  setComputing(true);
  const timer=setTimeout(()=>{
   try {
    const next=cropRectForSettings(layer.source,settings);
    setAutoRect(next);
    if(!next.width || !next.height) setError("边缘裁切后没有剩余图片，请调整颜色、容差或裁切方向");
   } catch(reason) {setError(reason instanceof Error ? reason.message : "预览失败");}
   finally {setComputing(false);}
  },100);
  return ()=>clearTimeout(timer);
 },[settings,layer.source]);

 // Keep the original pixels available for alpha-aware sampling, even outside the crop.
 useEffect(()=>{
  const canvas=document.createElement("canvas");
  canvas.width=layer.source.width;canvas.height=layer.source.height;
  canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(layer.source.data),canvas.width,canvas.height),0,0);
  sourceCanvas.current=canvas;
  return ()=>{sourceCanvas.current=null;canvas.width=0;canvas.height=0;};
 },[layer.source]);
 useEffect(()=>{
  const canvas=previewCanvas,original=sourceCanvas.current;
  if(!canvas || !original) return;
  canvas.width=original.width;canvas.height=original.height;
  const ctx=canvas.getContext("2d");if(!ctx) return;
  ctx.drawImage(original,0,0);
  if(picking || !rect.width || !rect.height) return;
  const {x,y,width,height}=rect;
  ctx.fillStyle="rgba(0,0,0,0.55)";
  ctx.fillRect(0,0,canvas.width,y);ctx.fillRect(0,y+height,canvas.width,canvas.height-y-height);
  ctx.fillRect(0,y,x,height);ctx.fillRect(x+width,y,canvas.width-x-width,height);
  ctx.strokeStyle="#4096ff";ctx.lineWidth=Math.max(1,canvas.width/700*2);
  ctx.strokeRect(x,y,width,height);
 },[previewCanvas,layer.source,rect,picking]);

 const point=(event:React.PointerEvent<HTMLDivElement>)=>{
  if(!previewCanvas) return null;
  const box=previewCanvas.getBoundingClientRect();
  if(!box.width || !box.height) return null;
  // Keep coordinates relative to the image, including when a drag starts in
  // the surrounding checkerboard. cropRectFromDrag clips them to its edges.
  return {x:(event.clientX-box.left)*previewCanvas.width/box.width,y:(event.clientY-box.top)*previewCanvas.height/box.height};
 };
 const setCropNumber=(key:keyof CropRect,value:number)=>{
  const crop={...rect,[key]:Math.round(value)};
  crop.x=Math.max(0,Math.min(layer.source.width-1,crop.x));crop.y=Math.max(0,Math.min(layer.source.height-1,crop.y));
  crop.width=Math.max(1,Math.min(layer.source.width-crop.x,crop.width));crop.height=Math.max(1,Math.min(layer.source.height-crop.y,crop.height));
  setSettings(previous=>({...previous,freeCrop:crop}));
  return crop[key];
 };
 const applyCrop=async()=>{
  if(saving || computing || picking) return;
  const next=cropOpsFromSettings(layer.ops,settings);
  setSaving(true);setError("");
  try {
   const [before,after]=await Promise.all([apply(layer.source,layer.ops),apply(layer.source,next)]);
   if(!mounted.current) return;
   if(!after.width || !after.height) {setError("裁切范围内没有剩余图片，请调整设置");return;}
   onApply(next,croppedLayerFrame(layer.frame,before,after));
  } catch(reason) {if(mounted.current) setError(reason instanceof Error ? reason.message : "裁切失败");}
  finally {if(mounted.current) setSaving(false);}
 };
 const auto=settings.mode!=="free";
 return <Modal open title={`裁剪图片 · ${layer.name}`} width={880} onCancel={saving ? undefined : onCancel}
  mask={{closable:false}} closable={!saving} keyboard={!saving && !picking} destroyOnHidden
  footer={<Space><Button disabled={saving} onClick={onCancel}>取消</Button><Button type="primary" disabled={computing || picking || !rect.width || !rect.height || !!error} loading={saving} onClick={()=>void applyCrop()}>应用裁剪</Button></Space>}>
  <Typography.Paragraph type="secondary">仅裁切当前图层，画布尺寸保持不变；取消不会保存更改。预览显示原图，蓝框表示保留区域。</Typography.Paragraph>
  <Flex gap={20} className="image-crop-body">
   <Flex vertical gap={12} className="image-crop-settings">
    <label className="image-tools-field"><span>裁切模式</span><Select aria-label="裁切模式" value={settings.mode} disabled={saving}
     options={[{value:"free",label:"自由裁切"},{value:"transparent",label:"透明边缘"},{value:"color",label:"颜色边缘"}]}
     onChange={(mode:CropMode)=>{drag.current=null;setPicking(false);setSettings(previous=>({...previous,mode}));}}/></label>
    {settings.mode==="color" && <>
     <Flex align="center" gap={6}><Typography.Text>颜色：</Typography.Text>
      <ColorPicker aria-label="边缘颜色" value={colorCleared ? "" : rgbaColorCss(settings.color)} allowClear disabled={saving}
       showText={color=>color.toRgb().a===0 ? "透明" : color.toHexString()}
       onChange={color=>{setColorCleared(color.cleared);const rgba=color.toRgb();setSettings(previous=>({...previous,color:{r:rgba.r,g:rgba.g,b:rgba.b,a:Math.round(rgba.a*255)}}));}}
       onClear={()=>{setColorCleared(true);setSettings(previous=>({...previous,color:{r:0,g:0,b:0,a:0}}));}}/>
     </Flex>
     <Button icon={<BgColorsOutlined/>} type={picking?"primary":"default"} disabled={saving} onClick={()=>setPicking(previous=>!previous)}>{picking?"取消吸取":"吸取颜色"}</Button>
     {picking && <Typography.Text type="secondary">点击预览图片，吸取原始像素颜色及透明度。</Typography.Text>}
     <div><Typography.Text type="secondary">颜色容差 {settings.tolerance}%</Typography.Text><Slider aria-label="颜色容差" min={0} max={100} value={settings.tolerance} disabled={saving} onChange={tolerance=>setSettings(previous=>({...previous,tolerance}))}/></div>
    </>}
    {auto && <>
     <Typography.Text type="secondary">裁切方向</Typography.Text>
     <Space wrap>{([["top","上"],["bottom","下"],["left","左"],["right","右"]] as const).map(([key,label])=><Checkbox key={key} checked={settings.sides[key]} disabled={saving} onChange={event=>setSettings(previous=>({...previous,sides:{...previous.sides,[key]:event.target.checked}}))}>{label}</Checkbox>)}</Space>
     <Typography.Text type="secondary">{settings.mode==="transparent"?"仅裁去完全透明的外边缘，保留半透明像素。":"按所选颜色与透明度裁切外边缘，容差为 0 时精确匹配。"}</Typography.Text>
    </>}
    <Typography.Text strong>{auto?"保留区域（像素）":"裁剪区域（像素）"}</Typography.Text>
    {auto ? <Typography.Text code style={{whiteSpace:"pre-line"}}>{`X: ${rect.x}  Y: ${rect.y}\n${rect.width} × ${rect.height} px`}</Typography.Text> : <>
     {([["x","X"],["y","Y"],["width","宽"],["height","高"]] as const).map(([key,label])=><label key={key} className="image-tools-number-row"><span>{label}</span><ImageNumberInput label={`裁剪${label}`} min={key==="x" || key==="y"?0:1} value={rect[key]} disabled={computing || saving || picking} onCommit={value=>setCropNumber(key,value)}/></label>)}
     <Button disabled={saving} onClick={()=>setSettings(previous=>({...previous,freeCrop:null}))}>清除框选裁剪</Button>
    </>}
   </Flex>
   <div className="image-crop-preview" style={{cursor:picking || !auto ? "crosshair":"default"}}
     onPointerDown={event=>{
      if(saving || event.button!==0 || drag.current) return;
      const p=point(event);
      if(!p) return;
      if(picking) {const color=sampleImageColor(layer.source,p.x,p.y);if(color) {setColorCleared(false);setSettings(previous=>({...previous,color}));setPicking(false);}return;}
      if(auto) return;
      event.currentTarget.setPointerCapture(event.pointerId);drag.current={...p,pointer:event.pointerId};
     }}
     onPointerMove={event=>{if(!drag.current || drag.current.pointer!==event.pointerId || auto || saving) return;const p=point(event);if(!p) return;const freeCrop=cropRectFromDrag(drag.current.x,drag.current.y,p.x,p.y,layer.source.width,layer.source.height);if(freeCrop) setSettings(previous=>({...previous,freeCrop}));}}
     onPointerUp={event=>{if(drag.current?.pointer!==event.pointerId) return;drag.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);}}
     onPointerCancel={event=>{if(drag.current?.pointer===event.pointerId) drag.current=null;}}
     onLostPointerCapture={event=>{if(drag.current?.pointer===event.pointerId) drag.current=null;}}>
    <Spin spinning={computing || saving}>
     <canvas ref={setPreviewCanvas} aria-label="裁剪预览" style={{width:`${45*layer.source.width/layer.source.height}vh`}}/>
    </Spin>
   </div>
  </Flex>
  {error && <Alert type="error" showIcon title={error} style={{marginTop:16}}/>}
 </Modal>;
}
