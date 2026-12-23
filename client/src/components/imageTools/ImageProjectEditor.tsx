import {randomId} from "../../utils/randomId.ts";
import {saveDownload} from "../../utils/saveDownload.ts";
import {useCallback, useEffect, useRef, useState, type SetStateAction} from "react";
import {Alert, Button, Checkbox, ColorPicker, Flex, Slider, Collapse, Space, Spin, Tooltip, Typography, message} from "antd";
import {ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, EyeInvisibleOutlined, EyeOutlined, RedoOutlined, ScissorOutlined, UndoOutlined, UploadOutlined} from "@ant-design/icons";
import {
 addImageLayers, commitDocument, createImageLayer,
 endHistoryGroup, MAX_IMAGE_EDGE, moveLayer, patchLayer, redoDocument, removeLayer, selectLayer,
 undoDocument, updateCanvas, validCanvasSize, type DocumentHistory, type ImageDocument, type ImageLayer, type LayerFrame
} from "../../utils/imageToolsDocument.ts";
import type {ImageOps} from "../../utils/imageToolsTypes.ts";
import {createDefaultImageOps} from "../../utils/imageToolsTypes.ts";
import {type ApplyImageOpsFn} from "../../utils/imageToolsCompute.ts";
import {decodeImageFile} from "../../utils/imageToolsDecode.ts";
import {exportDownloadFileName} from "../../utils/imageToolsExportName.ts";
import {drawImageComposition} from "../../utils/imageToolsRender.ts";
import {prepareImageExportCanvas} from "../../utils/imageToolsExport.ts";
import ImageCanvasEditor from "./ImageCanvasEditor.tsx";
import ImageCropModal from "./ImageCropModal.tsx";
import {useLayerPreviews} from "./useLayerPreviews.ts";
import ImageNumberInput from "./ImageNumberInput.tsx";
import ImageExportModal from "./ImageExportModal.tsx";
import ImageColorReplaceModal from "./ImageColorReplaceModal.tsx";

import type {ImageProject, ImageProjectExportSettings} from "../../utils/imageToolsProjects.ts";

const ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/bmp,image/tiff,.jpg,.jpeg,.png,.webp,.gif,.bmp,.tif,.tiff";
const round = (n: number) => Math.round(n * 100) / 100;

type Props = {project: ImageProject; apply: ApplyImageOpsFn | null; shortcutsEnabled: boolean; onUpdate: (id: string, update: (project: ImageProject) => ImageProject) => void};

export default function ImageProjectEditor({project, apply, shortcutsEnabled, onUpdate}: Props) {
 const history=project.history;
 const setHistory=useCallback((update:SetStateAction<DocumentHistory>)=>onUpdate(project.id,current=>({...current,history:typeof update==="function"?update(current.history):update})),[project.id,onUpdate]);
 const doc=history.present;
 const lockAspect=project.lockAspect;
 const setLockAspect=(value:boolean)=>onUpdate(project.id,current=>({...current,lockAspect:value}));
 const [cropLayer,setCropLayer]=useState<ImageLayer | null>(null);
 const [colorLayer,setColorLayer]=useState<ImageLayer | null>(null);
 const [saving,setSaving]=useState(false);
 const [importing,setImporting]=useState(false);
 const [exportOpen,setExportOpen]=useState(false);
 const [exportError,setExportError]=useState("");
 const fileInput=useRef<HTMLInputElement>(null);
 const mounted=useRef(true);
 const importBusy=useRef(false);
 const selected=doc.layers.find(layer=>layer.id===doc.selectedId) ?? null;
 const {imageForLayer,isReady,version,errors}=useLayerPreviews(doc.layers,apply);
 const missingPreviews=doc.layers.filter(layer=>layer.visible && !isReady(layer));
 const previewError=Object.entries(errors).filter(([id])=>doc.layers.some(layer=>layer.id===id && layer.visible)).map(([id,error])=>`${doc.layers.find(layer=>layer.id===id)?.name}: ${error}`).join("；");

 useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);

 const commit=useCallback((change:(current:ImageDocument)=>ImageDocument, group: string | null = null)=>{
  setHistory(previous=>commitDocument(previous,change(previous.present),group));
 },[setHistory]);
 const finish=useCallback(()=>setHistory(endHistoryGroup),[setHistory]);
 const select=useCallback((id:string | null)=>setHistory(previous=>({...endHistoryGroup(previous),present:selectLayer(previous.present,id)})),[setHistory]);
 const changeFrame=useCallback((id:string,frame:LayerFrame,group:string)=>{
  commit(current=>{
   const previous=current.layers.find(layer=>layer.id===id)?.frame;
   if(previous && previous.x===frame.x && previous.y===frame.y && previous.width===frame.width && previous.height===frame.height) return current;
   return patchLayer(current,id,{frame});
  },group);
 },[commit]);
 const changeOps=(update:(ops:ImageOps)=>ImageOps,group: string | null = null)=>{
  if(!selected) return;
  const id=selected.id;
  commit(current=>{const layer=current.layers.find(item=>item.id===id);return layer ? patchLayer(current,id,{ops:update(layer.ops)}) : current;},group);
 };

 const importFiles=useCallback(async(files:File[])=>{
  if(importBusy.current || !files.length) return;
  importBusy.current=true;setImporting(true);
  const layers: ImageLayer[]=[];
  try {
   for(const file of files) {
    const decoded=await decodeImageFile(file);
    if(!decoded.ok) {message.error(`${file.name}：${decoded.message}`);continue;}
    if(!validCanvasSize(decoded.buffer.width,decoded.buffer.height)) {message.error(`${file.name}：图片尺寸过大（单边最多 16384 像素、总像素最多 3200 万）`);continue;}
    layers.push(createImageLayer(randomId(),file.name,decoded.kind,decoded.buffer));
   }
   if(layers.length) commit(current=>addImageLayers(current,layers));
  } finally {importBusy.current=false;if(mounted.current) setImporting(false);}
 },[commit]);

 useEffect(()=>{
  const onKey=(event:KeyboardEvent)=>{
   if(!shortcutsEnabled || exportOpen || cropLayer || colorLayer || saving || event.defaultPrevented || event.isComposing) return;
   const target=event.target as HTMLElement | null;
   if(target?.closest("input,textarea,select,[contenteditable=true],[role=slider],[role=spinbutton]")) return;
   const modifier=event.ctrlKey || event.metaKey;
   if(modifier && event.key.toLowerCase()==="z") {event.preventDefault();setHistory(event.shiftKey ? redoDocument : undoDocument);}
   else if(modifier && event.key.toLowerCase()==="y") {event.preventDefault();setHistory(redoDocument);}
   else if(!modifier && (event.key==="Delete" || event.key==="Backspace") && doc.selectedId) {event.preventDefault();commit(current=>removeLayer(current,current.selectedId!));}
  };
  window.addEventListener("keydown",onKey);
  return ()=>window.removeEventListener("keydown",onKey);
 },[shortcutsEnabled,exportOpen,cropLayer,colorLayer,saving,doc.selectedId,commit,setHistory]);

 const setCanvasNumber=(key:"width"|"height",value:number | null)=>{
  if(value==null) return;
  if(!validCanvasSize(key==="width"?value:doc.canvas.width,key==="height"?value:doc.canvas.height)) {
   message.warning("画布单边最多 16384 像素，总像素最多 3200 万");return false;
  }
  commit(current=>updateCanvas(current,{[key]:value}));
 };
 const setFrameNumber=(key:keyof LayerFrame,value:number | null)=>{
  if(!selected || value==null || !Number.isFinite(value)) return;
  const frame={...selected.frame,[key]:Math.round(value)};
  if(lockAspect && key==="width") frame.height=Math.max(1,Math.round(selected.frame.height*frame.width/selected.frame.width));
  if(lockAspect && key==="height") frame.width=Math.max(1,Math.round(selected.frame.width*frame.height/selected.frame.height));
  if(frame.width>MAX_IMAGE_EDGE || frame.height>MAX_IMAGE_EDGE) {message.warning("图片单边最多 16384 像素");return false;}
  commit(current=>patchLayer(current,selected.id,{frame}));
 };

 const handleSave=async(settings:ImageProjectExportSettings)=>{
  if(!apply || saving) return;
  const snapshot=doc;
  const {format,quality,exportName}=settings;
  setSaving(true); setExportError("");
  onUpdate(project.id,current=>({...current,...settings}));
  const bitmaps:ImageBitmap[]=[];
  try {
   const images=new Map<string,ImageBitmap>();
   for(const layer of snapshot.layers) {
    if(!layer.visible) continue;
    const pixels=await apply(layer.source,layer.ops);
    if(!pixels.width || !pixels.height) throw new Error(`${layer.name}：处理结果为空，请调整裁剪`);
    const bitmap=await createImageBitmap(new ImageData(new Uint8ClampedArray(pixels.data),pixels.width,pixels.height));
    bitmaps.push(bitmap);images.set(layer.id,bitmap);
   }
   const canvas=document.createElement("canvas");canvas.width=snapshot.canvas.width;canvas.height=snapshot.canvas.height;
   const ctx=canvas.getContext("2d");if(!ctx) throw new Error("无法创建导出画布");
   drawImageComposition(ctx,snapshot,layer=>images.get(layer.id));
   const output=prepareImageExportCanvas(canvas,settings);
   const mime=format==="jpeg"?"image/jpeg":`image/${format}`;
   const blob=await new Promise<Blob | null>(resolve=>output.toBlob(resolve,mime,quality/100));
   if(!blob) throw new Error("导出失败，请减小画布尺寸后重试");
   if(blob.type!==mime) throw new Error("当前浏览器不支持所选导出格式");
   const status=await saveDownload(blob,exportDownloadFileName(exportName.trim() || "画布",format));
   if(status==="failed") return;
   if(status==="browser") message.success(`已导出 ${output.width} × ${output.height} 图片`);
   if(mounted.current) setExportOpen(false);
  } catch(error) {const text=error instanceof Error ? error.message : "导出失败";if(mounted.current) setExportError(text);else message.error(text);}
  finally {for(const bitmap of bitmaps) bitmap.close();if(mounted.current) setSaving(false);}
 };

 return <Flex vertical className="image-tools-project-editor" gap={12}>
  <Flex className="image-tools-toolbar" align="center" justify="space-between" gap={12}>
   <Space>
    <Typography.Text strong ellipsis title={project.name}>{project.name}</Typography.Text>
    <Tooltip title="撤销（⌘/Ctrl+Z）"><Button aria-label="撤销" icon={<UndoOutlined/>} disabled={!history.past.length || !!cropLayer || saving} onClick={()=>setHistory(undoDocument)}>撤销</Button></Tooltip>
    <Tooltip title="重做（⌘/Ctrl+Shift+Z）"><Button aria-label="重做" icon={<RedoOutlined/>} disabled={!history.future.length || !!cropLayer || saving} onClick={()=>setHistory(redoDocument)}>重做</Button></Tooltip>
   </Space>
   <Space><Tooltip title="图层靠近画布边缘和中线时自动吸附；按住 Shift 临时关闭吸附"><Typography.Text type="secondary" className="image-tools-toolbar-hint">拖动吸附对齐 · 拉角缩放 · Alt+拖动平移</Typography.Text></Tooltip>
    <Button type="primary" loading={saving} disabled={!apply} onClick={()=>{setExportError("");setExportOpen(true);}}>导出图片</Button>
   </Space>
  </Flex>
  <Flex gap={12} className="image-tools-workspace">
   <Flex vertical className="image-tools-right" flex={1}>
    <ImageCanvasEditor doc={doc} imageForLayer={imageForLayer} previewVersion={version} lockAspect={lockAspect} onSelect={select} onFrameChange={changeFrame} onGestureEnd={finish} onFiles={files=>void importFiles(files)}/>
    <div className="image-tools-preview-status">{previewError ? <Alert type="error" showIcon title={previewError}/> : missingPreviews.length>0 && <Space size={8}><Spin size="small"/><Typography.Text type="secondary">正在处理 {missingPreviews.length} 个图层…</Typography.Text></Space>}</div>
   </Flex>
   <Flex vertical className="image-tools-properties image-tools-project-inspector">
    <Collapse ghost size="small" defaultActiveKey={["canvas","layers","properties"]} items={[
     {key:"canvas",label:"画布",children:<><section className="image-tools-panel-section">
     <Typography.Text strong>画布</Typography.Text>
     <Flex gap={8} style={{marginTop:10}}>
      <label className="image-tools-field"><span>宽度</span><ImageNumberInput label="画布宽度" min={1} max={MAX_IMAGE_EDGE} value={doc.canvas.width} onCommit={v=>setCanvasNumber("width",v)}/></label>
      <label className="image-tools-field"><span>高度</span><ImageNumberInput label="画布高度" min={1} max={MAX_IMAGE_EDGE} value={doc.canvas.height} onCommit={v=>setCanvasNumber("height",v)}/></label>
     </Flex>
     <Flex align="center" gap={6} style={{marginTop:12}}>
      <Typography.Text>背景色：</Typography.Text>
      <ColorPicker aria-label="画布背景色" value={doc.canvas.background ?? ""} allowClear
       showText={color=>color.toRgb().a===0 ? "透明" : color.toHexString()}
       onChange={color=>commit(current=>updateCanvas(current,{background:color.cleared ? null : color.toRgbString()}),color.cleared ? null : "background")}
       onClear={()=>{commit(current=>updateCanvas(current,{background:null}),"background");finish();}} onChangeComplete={finish}
       onOpenChange={open=>{if(!open) finish();}}/>
     </Flex>
    </section></>},
     {key:"layers",label:"图层",children:<><section className="image-tools-panel-section image-tools-layers-section">
     <Flex justify="space-between" align="center"><Typography.Text strong>图层</Typography.Text><Typography.Text type="secondary">{doc.layers.length}</Typography.Text></Flex>
     <input ref={fileInput} type="file" multiple accept={ACCEPT} hidden onChange={event=>{if(event.target.files) void importFiles(Array.from(event.target.files));event.target.value="";}}/>
     <Button block icon={<UploadOutlined/>} loading={importing} style={{marginTop:10}} onClick={()=>fileInput.current?.click()}>导入图片</Button>
     <div className="image-tools-layer-list">
      {[...doc.layers].reverse().map((layer,frontIndex)=><div key={layer.id} className={`image-tools-layer${selected?.id===layer.id?" active":""}${!layer.visible?" hidden":""}`} role="button" tabIndex={0} aria-label={`选择图层 ${layer.name}`} aria-pressed={selected?.id===layer.id} onClick={()=>select(layer.id)} onKeyDown={event=>{if(event.key==="Enter" || event.key===" ") {event.preventDefault();select(layer.id);}}}>
       <Button type="text" size="small" aria-label={`${layer.visible?"隐藏":"显示"}图层 ${layer.name}`} icon={layer.visible?<EyeOutlined/>:<EyeInvisibleOutlined/>} onClick={event=>{event.stopPropagation();commit(current=>patchLayer(current,layer.id,{visible:!layer.visible}));}}/>
       <div className="image-tools-layer-name"><Typography.Text ellipsis title={layer.name}>{layer.name}</Typography.Text><span>{Math.round(layer.frame.width)} × {Math.round(layer.frame.height)}</span></div>
       <div className="image-tools-layer-actions">
        <Button type="text" size="small" aria-label={`上移图层 ${layer.name}`} disabled={frontIndex===0} icon={<ArrowUpOutlined/>} onClick={event=>{event.stopPropagation();commit(current=>moveLayer(current,layer.id,1));}}/>
        <Button type="text" size="small" aria-label={`下移图层 ${layer.name}`} disabled={frontIndex===doc.layers.length-1} icon={<ArrowDownOutlined/>} onClick={event=>{event.stopPropagation();commit(current=>moveLayer(current,layer.id,-1));}}/>
        <Button type="text" size="small" danger aria-label={`删除图层 ${layer.name}`} icon={<DeleteOutlined/>} onClick={event=>{event.stopPropagation();commit(current=>removeLayer(current,layer.id));}}/>
       </div>
      </div>)}
      {!doc.layers.length && <Typography.Paragraph type="secondary" style={{marginTop:16}}>导入的每张图片都会成为独立图层，列表上方显示在画布前方。</Typography.Paragraph>}
     </div>
    </section></>},
     {key:"properties",label:"图层属性",children:<Flex vertical gap={16}>
    {selected ? <>
     <Typography.Text ellipsis title={selected.name}>{selected.name}</Typography.Text>
     {!selected.visible && <Alert type="info" title="当前图层已隐藏" showIcon/>}
     <section className="image-tools-panel-section">
      <Typography.Text strong>位置与尺寸</Typography.Text>
      <div className="image-tools-frame-grid">
       {([["x","X"],["y","Y"],["width","宽度"],["height","高度"]] as const).map(([key,label])=><label className="image-tools-field" key={`${selected.id}:${key}`}><span>{label}</span><ImageNumberInput label={`图片${label}`} min={key==="width" || key==="height"?1:undefined} max={key==="width" || key==="height"?MAX_IMAGE_EDGE:undefined} value={round(selected.frame[key])} onCommit={value=>setFrameNumber(key,value)}/></label>)}
      </div>
      <Checkbox checked={lockAspect} onChange={event=>setLockAspect(event.target.checked)}>锁定宽高比例</Checkbox>
      <Flex gap={8} style={{marginTop:10}}>
       <Button size="small" onClick={()=>commit(current=>patchLayer(current,selected.id,{frame:{...selected.frame,x:Math.round((current.canvas.width-selected.frame.width)/2)}}))}>水平居中</Button>
       <Button size="small" onClick={()=>commit(current=>patchLayer(current,selected.id,{frame:{...selected.frame,y:Math.round((current.canvas.height-selected.frame.height)/2)}}))}>垂直居中</Button>
      </Flex>
     </section>
     <section className="image-tools-panel-section">
      <Button block icon={<ScissorOutlined/>} disabled={!apply} onClick={()=>setCropLayer(selected)}>裁剪图片…</Button>
      <Flex gap={8} style={{marginTop:10}}>
       <Button size="small" onClick={()=>commit(current=>{
        const layer=current.layers.find(item=>item.id===selected.id)!;
        const ops={...layer.ops,rotateQuarterTurns:((layer.ops.rotateQuarterTurns+1)%4) as ImageOps["rotateQuarterTurns"]};
        // Swapping frame axes preserves the current image scale during a quarter-turn.
        return patchLayer(current,layer.id,{ops,frame:{...layer.frame,width:layer.frame.height,height:layer.frame.width}});
       })}>旋转 90°</Button>
       <Button size="small" onClick={()=>changeOps(ops=>({...ops,flipH:!ops.flipH}))}>水平翻转</Button>
      </Flex>
      <Button block size="small" style={{marginTop:8}} onClick={()=>changeOps(ops=>({...ops,flipV:!ops.flipV}))}>垂直翻转</Button>
     </section>
     <section className="image-tools-panel-section">
      <Typography.Text strong>调色</Typography.Text>
      <div style={{marginTop:10}}><Typography.Text type="secondary">亮度 {selected.ops.brightness}</Typography.Text><Slider aria-label="亮度" min={-100} max={100} value={selected.ops.brightness} onChange={value=>changeOps(ops=>({...ops,brightness:value}),`brightness:${selected.id}`)} onChangeComplete={finish}/></div>
      <div><Typography.Text type="secondary">对比度 {selected.ops.contrast}</Typography.Text><Slider aria-label="对比度" min={-100} max={100} value={selected.ops.contrast} onChange={value=>changeOps(ops=>({...ops,contrast:value}),`contrast:${selected.id}`)} onChangeComplete={finish}/></div>
      <Space><Checkbox checked={selected.ops.grayscale} onChange={event=>changeOps(ops=>({...ops,grayscale:event.target.checked}))}>灰度</Checkbox><Checkbox checked={selected.ops.invert} onChange={event=>changeOps(ops=>({...ops,invert:event.target.checked}))}>反相</Checkbox></Space>
     </section>
     <section className="image-tools-panel-section">
      <Button block disabled={!apply} onClick={()=>setColorLayer(selected)}>颜色替换…</Button>
      <Typography.Text type="secondary">{selected.ops.colorReplace?.rules.some(rule=>rule.from!==rule.to) ? '已设置颜色替换，可重新打开调整或清除。' : '分别替换单色、双色、三色图标中的颜色，保留透明度。'}</Typography.Text>
     </section>
     <Button onClick={()=>commit(current=>patchLayer(current,selected.id,{ops:createDefaultImageOps(selected.kind),frame:{...selected.frame,width:selected.source.width,height:selected.source.height}}))}>重置当前图层</Button>
    </> : <Typography.Paragraph type="secondary">点击画布中的图片或上方图层，编辑它的位置、大小和效果。</Typography.Paragraph>}</Flex>}
    ]}/>
   </Flex>
  </Flex>
  {exportOpen && <ImageExportModal settings={project} canvas={doc.canvas} saving={saving} error={exportError} onCancel={()=>setExportOpen(false)} onExport={handleSave}/> }
  {cropLayer && apply && <ImageCropModal key={cropLayer.id} layer={cropLayer} apply={apply} onCancel={()=>setCropLayer(null)} onApply={(ops,frame)=>{commit(current=>patchLayer(current,cropLayer.id,{ops,frame}));setCropLayer(null);}}/>}
  {colorLayer && apply && <ImageColorReplaceModal key={colorLayer.id} layer={colorLayer} apply={apply} onCancel={()=>setColorLayer(null)} onApply={settings=>{
   commit(current=>{const layer=current.layers.find(item=>item.id===colorLayer.id);return layer?patchLayer(current,layer.id,{ops:{...layer.ops,colorReplace:settings}}):current;});
   setColorLayer(null);
  }}/>}
 </Flex>;
}
