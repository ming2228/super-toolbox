//! Desktop-only OCR. No temporary image files, network or shared web-server routes.
use super::{AppHandle, Result};
use axum::body::Bytes;
use image::{DynamicImage, ImageFormat, ImageReader};
use ocr_rs::{DetOptions, OcrEngine, OcrEngineConfig, RecOptions};
use serde_json::{json, Value};
use std::{
    io::Cursor,
    ops::Range,
    path::{Path, PathBuf},
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::Manager;
use tokio::sync::oneshot;

struct Job {
    png: Bytes,
    reply: oneshot::Sender<Result<Value>>,
}

// One model per application, at most one pending image. Let the thread and
// native tensors go when idle. A later request replaces the disconnected queue.
#[derive(Default)]
pub(super) struct Worker(Mutex<Option<mpsc::SyncSender<Job>>>);

impl Worker {
    pub async fn recognize(&self, app: &AppHandle, png: Bytes) -> Result<Value> {
        if png.len() > 72 * 1024 * 1024 {
            return Err("图片过大，请缩小识别范围".into());
        }
        let (reply, result) = oneshot::channel();
        self.submit(app, Job { png, reply })?;
        result.await.map_err(|_| "文字识别已中断，请重试")?
    }

    fn submit(&self, app: &AppHandle, mut job: Job) -> Result<()> {
        let mut queue = self.0.lock().unwrap();
        if let Some(sender) = queue.as_ref() {
            match sender.try_send(job) {
                Ok(()) => return Ok(()),
                Err(mpsc::TrySendError::Full(_)) => {
                    return Err("正在识别其他截图，请稍后重试".into())
                }
                Err(mpsc::TrySendError::Disconnected(pending)) => job = pending,
            }
        }
        let models = app.path().resource_dir().map_err(super::err)?.join("ocr");
        let (sender, jobs) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("capture-ocr".into())
            .spawn(move || run(models, job, jobs))
            .map_err(|_| "无法启动文字识别")?;
        *queue = Some(sender);
        Ok(())
    }
}

fn run(models: PathBuf, mut job: Job, jobs: mpsc::Receiver<Job>) {
    let mut engine = None;
    loop {
        if !job.reply.is_closed() {
            let result = decode(&job.png).and_then(|image| {
                if engine.is_none() {
                    engine = Some(load(&models)?);
                }
                recognize(engine.as_ref().unwrap(), image, || job.reply.is_closed())
            });
            let _ = job.reply.send(result);
        }
        drop(job.png);
        match jobs.recv_timeout(Duration::from_secs(90)) {
            Ok(next) => job = next,
            Err(_) => return,
        }
    }
}

fn load(dir: &Path) -> Result<OcrEngine> {
    let config = OcrEngineConfig::new()
        .with_threads(4)
        .with_parallel(false)
        .with_det_options(DetOptions::new().with_max_side_len(1440))
        .with_rec_options(RecOptions::new().with_batch_size(2));
    OcrEngine::new(
        dir.join("PP-OCRv6_medium_det.mnn"),
        dir.join("PP-OCRv6_medium_rec.mnn"),
        dir.join("ppocr_keys_v6_medium.txt"),
        Some(config),
    )
    .map_err(|e| {
        eprintln!("Cannot load bundled OCR models: {e}");
        "无法加载内置文字识别模型，请检查安装是否完整".into()
    })
}

fn decode(bytes: &[u8]) -> Result<DynamicImage> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(32768);
    limits.max_image_height = Some(32768);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|_| "无法读取截图")?;
    let (w, h) = image::ImageDecoder::dimensions(&decoder);
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 16_000_000 {
        return Err("图片尺寸超出文字识别范围".into());
    }
    DynamicImage::from_decoder(decoder).map_err(|_| "截图解码失败".into())
}

// Only detection is tiled. Read each line once from the original screenshot,
// even when its words run across the horizontal or vertical overlap.
const PAD: u32 = 80;
fn tiles(length: u32, max: u32) -> impl Iterator<Item = (Range<u32>, Range<u32>)> {
    let n = length.div_ceil(max);
    (0..n).map(move |i| {
        let core = i * length / n..(i + 1) * length / n;
        let padded = core.start.saturating_sub(PAD)..(core.end + PAD).min(length);
        (core, padded)
    })
}

#[derive(Debug, Clone, Copy)]
struct Region {
    x: u32,
    y: u32,
    right: u32,
    bottom: u32,
}

impl Region {
    fn width(self) -> u32 {
        self.right - self.x
    }
    fn height(self) -> u32 {
        self.bottom - self.y
    }
    fn center_y(self) -> u32 {
        self.y + self.height() / 2
    }

    fn overlaps(self, other: Self) -> bool {
        let dx = self
            .right
            .min(other.right)
            .saturating_sub(self.x.max(other.x));
        let dy = self
            .bottom
            .min(other.bottom)
            .saturating_sub(self.y.max(other.y));
        dx * 2 > self.width().min(other.width()).min(2 * PAD)
            && dy * 5 > self.height().min(other.height()) * 3
    }

    fn extend(&mut self, other: Self) {
        self.x = self.x.min(other.x);
        self.y = self.y.min(other.y);
        self.right = self.right.max(other.right);
        self.bottom = self.bottom.max(other.bottom);
    }
}

fn inference_error(e: impl std::fmt::Display) -> String {
    eprintln!("OCR inference failed: {e}");
    "本机文字识别失败，请重试".into()
}

fn recognize(
    engine: &OcrEngine,
    image: DynamicImage,
    cancelled: impl Fn() -> bool,
) -> Result<Value> {
    let mut regions: Vec<Region> = Vec::new();
    for (rows, y) in tiles(image.height(), 1024) {
        for (cols, x) in tiles(image.width(), 1920) {
            if cancelled() {
                return Err("已取消文字识别".into());
            }
            let tile = image.crop_imm(x.start, y.start, x.end - x.start, y.end - y.start);
            let previous = regions.len();
            for detection in engine.detect(&tile).map_err(inference_error)? {
                let rect = detection.expand(2, tile.width(), tile.height()).rect;
                let left = x.start + rect.left().max(0) as u32;
                let top = y.start + rect.top().max(0) as u32;
                let region = Region {
                    x: left,
                    y: top,
                    right: left + rect.width(),
                    bottom: top + rect.height(),
                };
                // Never combine distinct boxes from a single detection pass.
                if left < cols.start + PAD || top < rows.start + PAD {
                    if let Some(found) = regions[..previous]
                        .iter_mut()
                        .rev()
                        .find(|r| r.overlaps(region))
                    {
                        found.extend(region);
                        continue;
                    }
                }
                regions.push(region);
            }
        }
    }
    // Small variations in the tops of Chinese and Latin glyphs must not
    // reverse the order of fragments on the same baseline.
    regions.sort_by_key(|r| r.center_y());
    let mut rest = &mut regions[..];
    while let Some(first) = rest.first() {
        let bottom = first.center_y() + first.height() / 3;
        let count = rest.partition_point(|r| r.center_y() <= bottom);
        let (row, tail) = rest.split_at_mut(count);
        row.sort_by_key(|r| r.x);
        rest = tail;
    }
    let mut lines = Vec::new();
    for batch in regions.chunks(4) {
        if cancelled() {
            return Err("已取消文字识别".into());
        }
        let crops: Vec<_> = batch
            .iter()
            .map(|r| {
                let crop = image.crop_imm(r.x, r.y, r.width(), r.height());
                // The recognizer allocates tensors proportional to the aspect ratio.
                if r.width() > r.height() * 80 {
                    crop.resize_exact(
                        r.height() * 80,
                        r.height(),
                        image::imageops::FilterType::Triangle,
                    )
                } else {
                    crop
                }
            })
            .collect();
        let results = engine.recognize_batch(&crops).map_err(inference_error)?;
        for (r, rec) in batch.iter().zip(results) {
            if rec.confidence >= 0.5 && !rec.text.trim().is_empty() {
                lines.push(
                    json!({ "x":r.x, "y":r.y, "width":r.width(), "height":r.height(),
                    "text":rec.text, "confidence":rec.confidence }),
                );
            }
        }
    }
    let mut result = json!({});
    result["lines"] = Value::Array(lines);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_centres_have_one_owner_and_context_on_both_sides() {
        for height in [1, 1024, 1025, 2077, 32768] {
            let mut end = 0;
            for (core, full) in tiles(height, 1024) {
                assert_eq!(core.start, end);
                assert_eq!(full.start, core.start.saturating_sub(80));
                assert_eq!(full.end, (core.end + 80).min(height));
                assert!(full.end - full.start <= 1184);
                end = core.end;
            }
            assert_eq!(end, height);
        }
    }

    #[test]
    fn rejects_non_png_and_oversized_images() {
        assert!(decode(b"not a png").is_err());
        let mut png = Cursor::new(Vec::new());
        DynamicImage::new_luma8(32769, 1)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        assert!(decode(png.get_ref()).is_err());
    }

    #[test]
    #[ignore = "run node app-client/scripts/ocr-models.mjs first"]
    fn recognizes_local_sample() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("gen/ocr");
        let png = include_bytes!("../tests/ocr-sample.png");
        let engine = load(&root).unwrap();
        let sample = decode(png).unwrap();
        let value = recognize(&engine, sample.clone(), || false).unwrap();
        let lines = value["lines"].as_array().unwrap();
        let text: String = lines.iter().map(|l| l["text"].as_str().unwrap()).collect();
        assert!(
            text.contains("文字识别") && text.contains("12345"),
            "{text}"
        );
        assert!(recognize(&engine, sample.clone(), || true).is_err());
        // Cross both seams, with the exact same text in two different rows.
        let mut large = image::RgbImage::from_pixel(2560, 1800, image::Rgb([255, 255, 255]));
        for y in [30, 850] {
            image::imageops::replace(&mut large, &sample.to_rgb8(), 1080, y);
        }
        let value = recognize(&engine, large.into(), || false).unwrap();
        let lines = value["lines"].as_array().unwrap();
        assert_eq!(lines.len(), 4, "{value}");
        for pair in lines.chunks(2) {
            assert!(
                pair[0]["text"].as_str().unwrap().contains("文字识别"),
                "{value}"
            );
            assert!(
                pair[1]["text"].as_str().unwrap().contains("12345"),
                "{value}"
            );
        }
        assert!(lines[2]["y"].as_u64().unwrap() > 800);
    }
}
