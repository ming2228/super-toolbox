import {useEffect} from 'react';
import {ColorPicker,Flex,Select,Slider,Typography} from 'antd';
import type {Color} from 'antd/es/color-picker';
import {createBatchCrop,type BatchAlignment,type BatchResize,type BatchSettings} from '../../../../shared/imageBatch.ts';
import ImageBatchCropSettings from './ImageBatchCropSettings.tsx';
import NumberField from './ImageBatchNumberField.tsx';
import ImageBatchColorReplaceSettings,{type ColorReferenceFile} from './ImageBatchColorReplaceSettings.tsx';

type Props={value:BatchSettings;onChange:(value:BatchSettings)=>void;disabled:boolean;colorFiles:ColorReferenceFile[]};
export default function ImageBatchSettings({value,onChange,disabled,colorFiles}:Props) {
 const crop=value.crop,resize=value.resize;
 const operation=value.operation ?? 'crop';
 useEffect(()=>{
  if(value.resize.axisCrop?.mode!=='free') return;
  onChange({...value,resize:{...value.resize,axisCrop:{...createBatchCrop(),...value.resize.axisCrop,mode:'none'}}});
 },[value,onChange]);
 const changeResize=(patch:Partial<BatchResize>)=>onChange({...value,resize:{...resize,...patch}});
 const paddedX=resize.mode==='padWidth'||resize.mode==='padBoth',paddedY=resize.mode==='padHeight'||resize.mode==='padBoth';
 const alignment=(axis:'X'|'Y')=>{
  const horizontal=axis==='X',align=horizontal?resize.alignX:resize.alignY;
  return <Flex vertical gap={8}>
   <label className="image-tools-field"><span>{horizontal?'水平位置':'垂直位置'}</span><Select aria-label={horizontal?'批量水平位置':'批量垂直位置'} value={align} disabled={disabled}
    options={[{value:'start',label:horizontal?'左对齐':'顶部对齐'},{value:'center',label:'居中'},{value:'end',label:horizontal?'右对齐':'底部对齐'},{value:'offset',label:`固定 ${axis}`}]} onChange={(next:BatchAlignment)=>changeResize(horizontal?{alignX:next}:{alignY:next})}/></label>
   {align==='offset' && <NumberField label={`批量固定${axis}`} value={horizontal?resize.x:resize.y} disabled={disabled} onChange={next=>changeResize(horizontal?{x:next}:{y:next})}/>}
  </Flex>;
 };
 return <Flex vertical gap={20} className="image-batch-settings">
  <section><Flex align="center" gap={12}>
   <Typography.Title level={5} style={{margin:0,whiteSpace:'nowrap'}}>处理功能</Typography.Title>
   <Select aria-label="批量处理功能" style={{flex:1,minWidth:0}} disabled={disabled} value={operation}
    options={[{value:'crop',label:'裁切图片'},{value:'resize',label:'统一尺寸'},{value:'colorReplace',label:'颜色替换'}]}
    onChange={(operation:BatchSettings['operation'])=>onChange({...value,operation})}/>
  </Flex></section>
  {operation==='crop' && <section><Typography.Title level={5}>裁切设置</Typography.Title>
   <ImageBatchCropSettings value={crop} onChange={next=>onChange({...value,crop:next})} disabled={disabled}/>
  </section>}
  {operation==='resize' && <section><Typography.Title level={5}>尺寸设置</Typography.Title>
   <label className="image-tools-field"><span>尺寸方式</span><Select aria-label="批量尺寸方式" value={resize.mode} disabled={disabled} options={[{value:'none',label:'不调整尺寸'},{value:'width',label:'固定宽度'},{value:'height',label:'固定高度'},{value:'padWidth',label:'补齐宽度'},{value:'padHeight',label:'补齐高度'},{value:'padBoth',label:'补齐宽高'}]} onChange={(mode:BatchResize['mode'])=>changeResize({mode})}/></label>
   {resize.mode!=='none' && <Flex vertical gap={12} style={{marginTop:12}}><div className="image-batch-number-grid">
    {resize.mode!=='height' && resize.mode!=='padHeight' && <NumberField label="批量目标宽度" value={resize.width} min={1} disabled={disabled} onChange={width=>changeResize({width})}/>}
    {resize.mode!=='width' && resize.mode!=='padWidth' && <NumberField label="批量目标高度" value={resize.height} min={1} disabled={disabled} onChange={height=>changeResize({height})}/>}
   </div>
   {paddedX && alignment('X')}{paddedY && alignment('Y')}
   {(resize.mode==='padWidth'||resize.mode==='padHeight') && <Flex vertical gap={10} className="image-batch-axis-crop">
    <Typography.Text strong>{resize.mode==='padWidth'?'Y轴裁切（可选）':'X轴裁切（可选）'}</Typography.Text>
    <Typography.Text type="secondary">{resize.mode==='padWidth'?'按原图坐标裁切上下方向，再缩放或补齐宽度。':'按原图坐标裁切左右方向，再缩放或补齐高度。'}</Typography.Text>
    <ImageBatchCropSettings labelPrefix="单向" axis={resize.mode==='padWidth'?'y':'x'} value={resize.axisCrop ?? createBatchCrop()} disabled={disabled} onChange={axisCrop=>changeResize({axisCrop})}/>
   </Flex>}
   <Typography.Text type="secondary">{paddedX||paddedY?'补齐模式仅缩小超大图片，小图保持原尺寸；固定偏移自动限制到可放置范围。':'按指定尺寸等比缩放，另一边自适应，可放大或缩小。'}</Typography.Text>
   </Flex>}
  </section>}
  {operation==='colorReplace' && <section><Typography.Title level={5}>颜色替换</Typography.Title>
   <ImageBatchColorReplaceSettings value={value.colorReplace} onChange={colorReplace=>onChange({...value,colorReplace})} files={colorFiles} disabled={disabled}/>
  </section>}
  <section><Typography.Title level={5}>输出设置</Typography.Title><Flex vertical gap={12}>
   <Flex justify="space-between" align="center"><Typography.Text>画布背景</Typography.Text><ColorPicker aria-label="批量画布背景" value={value.background ?? ''} disabledAlpha={value.background!==null} allowClear showText={value.background!==null} disabled={disabled} onChange={(color:Color)=>onChange({...value,background:color.cleared?null:color.toHexString()})} onClear={()=>onChange({...value,background:null})}/></Flex>
   {value.background===null && <Typography.Text type="secondary">透明区域保持透明。</Typography.Text>}
   <label className="image-tools-field"><span>输出格式</span><Select aria-label="批量输出格式" value={value.format} disabled={disabled} options={[{value:'original',label:'保留原格式（JPEG / PNG / WebP）'},{value:'png',label:'PNG'},{value:'jpeg',label:'JPEG'},{value:'webp',label:'WebP'}]} onChange={(format:BatchSettings['format'])=>onChange({...value,format})}/></label>
   {value.format!=='png' && <div><Typography.Text type="secondary">JPEG / WebP 质量 {value.quality}%</Typography.Text><Slider aria-label="批量输出质量" min={1} max={100} value={value.quality} disabled={disabled} onChange={(quality:number)=>onChange({...value,quality})}/></div>}
   {(value.format==='jpeg'||value.format==='original') && <Flex justify="space-between" align="center"><Typography.Text>JPEG 透明区域填充</Typography.Text><ColorPicker aria-label="批量JPEG填充色" value={value.jpegMatte} disabledAlpha showText disabled={disabled} onChange={(color:Color)=>onChange({...value,jpegMatte:color.toHexString()})}/></Flex>}
   <Typography.Text type="secondary">默认保留文件名，重名自动编号，不覆盖原文件。GIF / TIFF 转为 PNG，动图仅处理首帧。</Typography.Text>
  </Flex></section>
 </Flex>;
}
