import {useDeferredValue, useEffect, useMemo, useState, type PointerEvent} from 'react';
import {Alert, Button, ColorPicker, Flex, Slider, Typography} from 'antd';
import {ArrowRightOutlined, DeleteOutlined, PlusOutlined} from '@ant-design/icons';
import {MAX_COLOR_REPLACE_RULES, extractImagePalette, replaceImageColors, rgbHex, rulesFromPalette, validateColorReplaceSettings, type ColorReplaceSettings, type ImagePalette} from '../../../../shared/imageColorReplace.ts';
import type {PixelBuffer} from '../../utils/imageToolsTypes.ts';
import './imageColorReplace.css';

type Props = {value: ColorReplaceSettings; onChange: (value: ColorReplaceSettings) => void; source: PixelBuffer | null; palette?: ImagePalette; disabled?: boolean; prefix?: string};

export function ImageColorReplaceEditor({value, onChange, source, palette: sourcePalette, disabled=false, prefix=''}: Props) {
 const [notice, setNotice] = useState('');
 let error = '';
 try {validateColorReplaceSettings(value);} catch (reason) {error = reason instanceof Error ? reason.message : '规则无效';}
 const detect = () => {
  if (!source) return;
  const palette = sourcePalette ?? extractImagePalette(source);
  onChange({...value, rules: rulesFromPalette(palette, value.rules)});
  setNotice(!palette.colors.length ? '图片完全透明，未识别到可替换的颜色。' : palette.truncated ? '已提取占比最高的 24 种颜色；其余颜色保持不变，可手动调整规则。' : '已识别 ' + palette.colors.length + ' 种颜色。');
 };
 const changeRule = (index: number, key: 'from' | 'to', color: string) => {
  onChange({...value, rules: value.rules.map((rule, position) => position === index ? {...rule, [key]: color} : rule)});
 };
 return <Flex vertical gap={12} className="image-color-rule-editor">
  <Flex gap={8} wrap>
   <Button size="small" disabled={disabled || !source} onClick={detect}>提取图片颜色</Button>
   <Button size="small" icon={<PlusOutlined/>} disabled={disabled || value.rules.length >= MAX_COLOR_REPLACE_RULES} onClick={() => {
    let next = 0;
    while (value.rules.some(rule => rule.from.toLowerCase() === '#' + next.toString(16).padStart(6, '0'))) next++;
    const color = '#' + next.toString(16).padStart(6, '0');
    onChange({...value, rules: [...value.rules, {from: color, to: color}]});
   }}>添加规则</Button>
  </Flex>
  <div className="image-color-rule-head"><Typography.Text type="secondary">原色</Typography.Text><span/><Typography.Text type="secondary">目标色</Typography.Text><span/></div>
  {value.rules.map((rule, index) => <div className="image-color-rule" key={index}>
   <ColorPicker aria-label={prefix + '原色 ' + (index + 1)} value={rule.from} disabledAlpha showText disabled={disabled} onChange={color => changeRule(index, 'from', color.toHexString())}/>
   <ArrowRightOutlined/>
   <ColorPicker aria-label={prefix + '目标色 ' + (index + 1)} value={rule.to} disabledAlpha showText disabled={disabled} onChange={color => changeRule(index, 'to', color.toHexString())}/>
   <Button type="text" size="small" icon={<DeleteOutlined/>} aria-label={prefix + '删除颜色规则 ' + (index + 1)} disabled={disabled} onClick={() => onChange({...value, rules: value.rules.filter((_, position) => position !== index)})}/>
  </div>)}
  {!value.rules.length && <Typography.Text type="secondary">提取参考图片的颜色，或手动添加原色与目标色。</Typography.Text>}
  {notice && <Typography.Text type="secondary">{notice}</Typography.Text>}
  {error && <Alert type="error" title={error} showIcon/>}
  <div><Typography.Text>颜色容差 {value.tolerance}%</Typography.Text>
   <Slider aria-label={prefix + '替换颜色容差'} min={0} max={100} value={value.tolerance} disabled={disabled} onChange={tolerance => onChange({...value, tolerance})}/>
   <Typography.Text type="secondary">0 为精确匹配，调高可覆盖相近颜色。透明度保持不变。</Typography.Text>
  </div>
  <Button size="small" disabled={disabled || !value.rules.length} onClick={() => {onChange({...value, rules: []});setNotice('');}}>清除替换规则</Button>
 </Flex>;
}

function PixelCanvas({source, label, onSample}: {source: PixelBuffer; label: string; onSample?: (color: string) => void}) {
 const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
 useEffect(() => {
  if (!canvas) return;
  canvas.width = source.width; canvas.height = source.height;
  canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(source.data), source.width, source.height), 0, 0);
 }, [canvas, source]);
 const scale = Math.min(260 / source.width, 220 / source.height);
 const sample = (event: PointerEvent<HTMLCanvasElement>) => {
  if (!onSample || event.button !== 0) return;
  const rect = event.currentTarget.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.min(source.width - 1, Math.max(0, Math.floor((event.clientX - rect.left) / rect.width * source.width)));
  const y = Math.min(source.height - 1, Math.max(0, Math.floor((event.clientY - rect.top) / rect.height * source.height)));
  const offset = (y * source.width + x) * 4;
  if (source.data[offset + 3]) onSample(rgbHex(source.data[offset], source.data[offset + 1], source.data[offset + 2]));
 };
 return <div className="image-color-preview-tile"><Typography.Text type="secondary">{label}</Typography.Text>
  <div className="image-color-preview-checker">
   <canvas ref={setCanvas} role="img" aria-label={label + '预览'} onPointerDown={sample}
    style={{width: source.width * scale, maxWidth: '100%', height: 'auto', cursor: onSample ? 'crosshair' : 'default'}}/>
  </div>
 </div>;
}

export function ImageColorReplacePreview({source, settings, onSample}: {source: PixelBuffer | null; settings: ColorReplaceSettings; onSample?: (color: string) => void}) {
 const deferred = useDeferredValue(settings);
 const result = useMemo(() => {
  if (!source) return null;
  try {return replaceImageColors(source, deferred);} catch {return source;}
 }, [source, deferred]);
 if (!source || !result) return null;
 return <div className="image-color-preview-pair"><PixelCanvas source={source} label="替换前" onSample={onSample}/><PixelCanvas source={result} label="替换后"/></div>;
}
