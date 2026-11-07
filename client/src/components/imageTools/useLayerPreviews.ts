import {useEffect, useRef, useState} from "react";
import type {ImageLayer} from "../../utils/imageToolsDocument.ts";
import type {ApplyImageOpsFn} from "../../utils/imageToolsCompute.ts";
import {createImageJobQueue} from "../../utils/imageToolsCompute.ts";
import {cachedDownscaleForPreview, scaleOpsForPreview, type PreviewDownscaleCache} from "../../utils/imageToolsList.ts";

type Entry = {source: ImageLayer["source"]; key: string; bitmap: ImageBitmap};
export function layerPixelKey(layer: ImageLayer): string {
	const {export: _export, ...ops} = layer.ops;
	return JSON.stringify(ops);
}

export function useLayerPreviews(layers: ImageLayer[], apply: ApplyImageOpsFn | null) {
	const cache = useRef(new Map<string, Entry>());
	const downscale = useRef<PreviewDownscaleCache>(new Map());
	const queue = useRef(createImageJobQueue());
	const [version, setVersion] = useState(0);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const key = layers.map(layer => `${layer.id}:${layerPixelKey(layer)}`).join("|");
	useEffect(() => {
		if (!apply) return;
		let cancelled = false;
		const ids = new Set(layers.map(layer => layer.id));
		for (const [id, entry] of cache.current) {
			if (!ids.has(id)) {entry.bitmap.close(); cache.current.delete(id);}
		}
		for (const id of downscale.current.keys()) if (!ids.has(id)) downscale.current.delete(id);
		setErrors({});
		const timer = setTimeout(() => {
		void queue.current.enqueue(async () => {
		for (const layer of layers) {
			if (cancelled) return;
			const pixelKey = layerPixelKey(layer);
			const old = cache.current.get(layer.id);
			if (old?.key === pixelKey && old.source === layer.source) continue;
			await (async () => {
				try {
					const prepared = cachedDownscaleForPreview(downscale.current, layer.id, layer.source, 1600);
					const result = await apply(prepared.buffer, scaleOpsForPreview(layer.ops, prepared.scale));
					if (cancelled) return;
					if (!result.width || !result.height) throw new Error("裁剪结果为空，请调整裁剪范围");
					const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(result.data), result.width, result.height));
					if (cancelled) {bitmap.close(); return;}
					cache.current.get(layer.id)?.bitmap.close();
					cache.current.set(layer.id, {key: pixelKey, source: layer.source, bitmap});
					setVersion(value => value + 1);
				} catch (error) {
					if (!cancelled) setErrors(prev => ({...prev, [layer.id]: error instanceof Error ? error.message : "图片处理失败"}));
				}
			})();
		}
		}, () => !cancelled);
		}, 120);
		return () => {cancelled = true; clearTimeout(timer);};
	// Frame and visibility changes do not change source pixels.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, apply]);
	useEffect(() => () => {
		for (const entry of cache.current.values()) entry.bitmap.close();
		cache.current.clear();
		downscale.current.clear();
	}, []);
	const imageForLayer = (layer: ImageLayer) => {
		const entry = cache.current.get(layer.id);
		return entry?.source === layer.source ? entry.bitmap : undefined;
	};
	const isReady = (layer: ImageLayer) => {
		const entry=cache.current.get(layer.id);
		return entry?.key===layerPixelKey(layer) && entry.source===layer.source;
	};
	return {imageForLayer, isReady, version, errors};
}
