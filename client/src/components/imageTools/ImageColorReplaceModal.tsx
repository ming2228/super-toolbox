import {useEffect, useState} from 'react';
import {Alert, Button, Flex, Modal, Space, Spin, Typography} from 'antd';
import {createColorReplaceSettings, MAX_COLOR_REPLACE_RULES, rulesFromPalette, validateColorReplaceSettings, type ColorReplaceSettings, type ImagePalette} from '../../../../shared/imageColorReplace.ts';
import type {ImageLayer} from '../../utils/imageToolsDocument.ts';
import type {ApplyImageOpsFn} from '../../utils/imageToolsCompute.ts';
import type {PixelBuffer} from '../../utils/imageToolsTypes.ts';
import {prepareColorReplacementPreview} from '../../utils/imageToolsColorPreview.ts';
import {ImageColorReplaceEditor, ImageColorReplacePreview} from './ImageColorReplaceEditor.tsx';

export default function ImageColorReplaceModal({layer, apply, onCancel, onApply}: {
 layer: ImageLayer; apply: ApplyImageOpsFn; onCancel: () => void; onApply: (settings: ColorReplaceSettings) => void;
}) {
 const [settings, setSettings] = useState(() => layer.ops.colorReplace ?? createColorReplaceSettings());
 const [source, setSource] = useState<PixelBuffer | null>(null);
 const [palette, setPalette] = useState<ImagePalette | undefined>();
 const [loading, setLoading] = useState(true), [error, setError] = useState('');
 useEffect(() => {
  let disposed = false;
  void prepareColorReplacementPreview(layer.source, layer.ops, apply)
   .then(result => {
    if (disposed) return;
    if (!result.preview.width || !result.preview.height) throw new Error('当前图层没有可预览的内容');
    setSource(result.preview); setPalette(result.palette);
    if (!layer.ops.colorReplace?.rules.length) setSettings(current => ({...current, rules: rulesFromPalette(result.palette)}));
   }).catch(reason => {if (!disposed) setError(reason instanceof Error ? reason.message : '预览失败');})
   .finally(() => {if (!disposed) setLoading(false);});
  return () => {disposed = true;};
 }, [layer.source, layer.ops, apply]);
 return <Modal open title={'颜色替换 · ' + layer.name} width={1040} mask={{closable: false}} onCancel={onCancel}
  footer={<Space><Button onClick={onCancel}>取消</Button><Button type="primary" disabled={loading || !source} onClick={() => {
   try {onApply(validateColorReplaceSettings(settings));} catch (reason) {setError(reason instanceof Error ? reason.message : '颜色规则无效');}
  }}>应用替换</Button></Space>}>
  <Typography.Paragraph type="secondary">仅替换当前图层。分别设置每种颜色的目标色，保留透明度；应用后可撤销，取消不保存。</Typography.Paragraph>
  <Spin spinning={loading}><div className="image-color-modal-body">
   <ImageColorReplaceEditor value={settings} onChange={value => {setSettings(value); setError('');}} source={source} palette={palette} disabled={loading}/>
   <Flex vertical gap={12}>
    <ImageColorReplacePreview source={source} settings={settings} onSample={color => {
     if (settings.rules.some(rule => rule.from === color)) return;
     if (settings.rules.length >= MAX_COLOR_REPLACE_RULES) {setError('最多支持 24 组颜色，请先删除不需要的规则'); return;}
     setSettings(current => ({...current, rules: [...current.rules, {from: color, to: color}]}));
    }}/>
    <Typography.Text type="secondary">可点击“替换前”预览中的颜色添加规则。预览包含当前裁剪、变换与调色效果；导出使用原始分辨率。</Typography.Text>
   </Flex>
  </div></Spin>
  {error && <Alert type="error" showIcon title={error} style={{marginTop:16}}/>}
 </Modal>;
}
