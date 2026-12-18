use axum::{
    extract::{FromRequest, Multipart, Request},
    response::{IntoResponse, Response},
    Json,
};
use image::{imageops, ImageDecoder, ImageFormat, Rgba, RgbaImage};
use rquickjs::{ArrayBuffer, Context, Function, Runtime};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};
use tempfile::NamedTempFile;
use tokio::sync::Semaphore;
use uuid::Uuid;

type Res<T> = Result<T, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}
fn plan(action: &str, settings: &Value, w: u32, h: u32, pixels: &mut [u8]) -> Res<Value> {
    let rt = Runtime::new().map_err(err)?;
    rt.set_memory_limit(400 * 1024 * 1024);
    let start = Instant::now();
    rt.set_interrupt_handler(Some(Box::new(move || start.elapsed().as_secs() > 60)));
    Context::full(&rt).map_err(err)?.with(|ctx| {
        ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/images.js")))
            .map_err(err)?;
        let f: Function = ctx.globals().get("imagePlan").map_err(err)?;
        let buf = ArrayBuffer::new_copy(ctx, pixels as &[u8]).map_err(err)?;
        let raw: String = f
            .call((
                json!({"action":action,"settings":settings}).to_string(),
                w,
                h,
                buf.clone(),
            ))
            .map_err(err)?;
        let v: Value = serde_json::from_str(&raw).map_err(err)?;
        if let Some(e) = v["error"].as_str() {
            return Err(e.to_string());
        }
        if settings["operation"] == "colorReplace" {
            pixels.copy_from_slice(buf.as_bytes().ok_or("像素读取失败")?)
        }
        Ok(v)
    })
}
fn decode(data: &[u8]) -> Res<(RgbaImage, &'static str)> {
    let mut reader = image::ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(err)?;
    let format = match reader.format() {
        Some(ImageFormat::Jpeg) => "jpeg",
        Some(ImageFormat::WebP) => "webp",
        _ => "png",
    };
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(384 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(err)?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || w.saturating_mul(h) > 32_000_000 {
        return Err("图片尺寸超限".into());
    }
    let orientation = decoder.orientation().map_err(err)?;
    let mut img = image::DynamicImage::from_decoder(decoder).map_err(err)?;
    img.apply_orientation(orientation);
    Ok((img.into_rgba8(), format))
}
fn color(c: &Value) -> Rgba<u8> {
    if let Some(hex) = c
        .as_str()
        .and_then(|s| u32::from_str_radix(s.trim_start_matches('#'), 16).ok())
    {
        Rgba([(hex >> 16) as u8, (hex >> 8) as u8, hex as u8, 255])
    } else {
        Rgba([0; 4])
    }
}
fn encode(
    img: RgbaImage,
    format: &str,
    quality: u8,
    matte: &Value,
    lossless: bool,
) -> Res<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    let (w, h) = img.dimensions();
    match format {
        "webp" => {
            let encoder = webp::Encoder::from_rgba(&img, w, h);
            return Ok(encoder
                .encode_simple(lossless, quality as f32)
                .map_err(|_| "WebP 编码失败")?
                .to_vec());
        }
        "jpeg" => {
            let mut bg = RgbaImage::from_pixel(w, h, color(matte));
            imageops::overlay(&mut bg, &img, 0, 0);
            let rgb = image::DynamicImage::ImageRgba8(bg).into_rgb8();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
                .encode_image(&rgb)
                .map_err(err)?;
        }
        "png" => img.write_to(&mut out, ImageFormat::Png).map_err(err)?,
        _ => return Err("请选择转换格式".into()),
    }
    Ok(out.into_inner())
}
pub(super) fn convert(data: &[u8], config: &Value) -> Res<Vec<u8>> {
    let (img, _) = decode(data)?;
    let fmt = config["format"].as_str().unwrap_or("");
    encode(
        img,
        fmt,
        config[format!("{fmt}Quality")].as_u64().unwrap_or(100) as u8,
        &config["matteColor"],
        config["webpLossless"] == true,
    )
}
fn num(v: &Value) -> u32 {
    v.as_u64().unwrap_or_default() as u32
}
fn process(
    data: &[u8],
    settings: &Value,
    dir: &Path,
    name: &str,
    exports: &crate::AppDownloads,
) -> Res<Value> {
    let (mut img, original) = decode(data)?;
    let p = plan("process", settings, img.width(), img.height(), &mut img)?;
    let r = &p["rect"];
    let l = &p["layout"];
    let part = imageops::crop_imm(
        &img,
        num(&r["x"]),
        num(&r["y"]),
        num(&r["width"]),
        num(&r["height"]),
    );
    let scaled = imageops::resize(
        &*part,
        num(&l["imageWidth"]),
        num(&l["imageHeight"]),
        imageops::FilterType::Lanczos3,
    );
    let (w, h) = (num(&l["width"]), num(&l["height"]));
    let mut output = RgbaImage::from_pixel(w, h, color(&settings["background"]));
    imageops::overlay(
        &mut output,
        &scaled,
        num(&l["x"]) as i64,
        num(&l["y"]) as i64,
    );
    let fmt = match settings["format"].as_str() {
        Some("original") | None => original,
        Some(f) => f,
    };
    let bytes = encode(
        output,
        fmt,
        num(&settings["quality"]) as u8,
        &settings["jpegMatte"],
        false,
    )?;
    let ext = if fmt == "jpeg" { "jpg" } else { fmt };
    let stem: String = Path::new(name)
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or("图片")
        .chars()
        .take(72)
        .map(|c| {
            if c.is_control() || "<>:/|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    if dir.canonicalize().map_err(err)? != dir {
        return Err("输出目录已变更".into());
    }
    let mut temp = NamedTempFile::new_in(dir).map_err(err)?;
    temp.write_all(&bytes).map_err(err)?;
    temp.flush().map_err(err)?;
    for i in 0..10000 {
        let name = if i == 0 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem}_{i}.{ext}")
        };
        match std::fs::hard_link(temp.path(), dir.join(&name)) {
            Ok(()) => {
                let mut output = json!({"outputName":name,"width":w,"height":h});
                if let Err(error) = exports.record(&dir.join(&name), "image") {
                    output["recordError"] = json!(error);
                }
                return Ok(output);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(err(e)),
        }
    }
    Err("同名文件过多".into())
}
struct Job {
    view: Value,
    dir: PathBuf,
    settings: Value,
    inputs: Vec<Option<NamedTempFile>>,
    touched: Instant,
}
type Shared = Arc<Mutex<Job>>;
#[derive(Clone)]
pub(super) struct Jobs {
    map: Arc<Mutex<HashMap<String, Shared>>>,
    slot: Arc<Semaphore>,
}
impl Default for Jobs {
    fn default() -> Self {
        Self {
            map: Default::default(),
            slot: Arc::new(Semaphore::new(1)),
        }
    }
}
async fn run(slot: Arc<Semaphore>, j: Shared, exports: crate::AppDownloads) {
    let Ok(_permit) = slot.acquire().await else {
        return;
    };
    let (dir, cfg, n) = {
        let mut a = j.lock().unwrap();
        if a.view["cancelRequested"] == true {
            return;
        }
        a.view["status"] = json!("running");
        (a.dir.clone(), a.settings.clone(), a.inputs.len())
    };
    for i in 0..n {
        let (file, name) = {
            let mut a = j.lock().unwrap();
            if a.view["cancelRequested"] == true {
                break;
            }
            a.view["files"][i]["status"] = json!("running");
            (
                a.inputs[i].take().unwrap(),
                a.view["files"][i]["name"].as_str().unwrap().to_string(),
            )
        };
        let cfg = cfg.clone();
        let dir = dir.clone();
        let exports = exports.clone();
        let result = tokio::task::spawn_blocking(move || {
            process(
                &std::fs::read(file.path()).map_err(err)?,
                &cfg,
                &dir,
                &name,
                &exports,
            )
        })
        .await
        .map_err(err)
        .and_then(|x| x);
        let mut a = j.lock().unwrap();
        let v = &mut a.view;
        let key = match result {
            Ok(mut output) => {
                if let Some(error) = output.as_object_mut().unwrap().remove("recordError") {
                    v["recordError"] = error;
                }
                v["files"][i]
                    .as_object_mut()
                    .unwrap()
                    .extend(output.as_object().unwrap().clone());
                v["files"][i]["status"] = json!("completed");
                "succeeded"
            }
            Err(e) => {
                v["files"][i]["status"] = json!("failed");
                v["files"][i]["error"] = json!(e);
                "failed"
            }
        };
        v[key] = json!(num(&v[key]) + 1);
        v["processed"] = json!(i + 1);
    }
    let mut a = j.lock().unwrap();
    a.touched = Instant::now();
    a.inputs.clear();
    a.view["status"] = if a.view["cancelRequested"] == true {
        json!("cancelled")
    } else {
        json!("completed")
    };
}
pub(super) async fn handle(
    jobs: Jobs,
    path: &str,
    req: Request,
    exports: &crate::AppDownloads,
) -> Res<Response> {
    let post = req.method() == "POST";
    let get = req.method() == "GET";
    let mut upload = None;
    if post && (path == "colors/preview" || path.ends_with("/files")) {
        let mut form = Multipart::from_request(req, &()).await.map_err(err)?;
        let field = form.next_field().await.map_err(err)?.ok_or("请选择文件")?;
        let name = field
            .file_name()
            .ok_or("请选择文件")?
            .rsplit(['/', char::from(92)])
            .next()
            .unwrap()
            .to_string();
        let bytes = field.bytes().await.map_err(err)?;
        if bytes.is_empty() || bytes.len() > 64 * 1024 * 1024 {
            return Err("文件为空或超过64 MiB".into());
        }
        if path == "colors/preview" {
            let _permit = jobs.slot.acquire().await.map_err(err)?;
            let result = tokio::task::spawn_blocking(move || {
                let (mut img, _) = decode(&bytes)?;
                plan("preview", &Value::Null, img.width(), img.height(), &mut img)
            })
            .await
            .map_err(err)??;
            return Ok(crate::ok(result).into_response());
        }
        let mut file = NamedTempFile::new().map_err(err)?;
        file.write_all(&bytes).map_err(err)?;
        upload = Some((file, name));
    } else if post && path == "batches" {
        let body = Json::<Value>::from_request(req, &()).await.map_err(err)?.0;
        let settings = plan("validate", &body["settings"], 0, 0, &mut [])?;
        let dir = super::downloads::output_directory(&body, exports)?;
        let id = Uuid::new_v4().to_string();
        let view = json!({"id":id,"status":"uploading","outputDirectory":dir,"files":[],"total":0,"processed":0,"succeeded":0,"failed":0,"cancelRequested":false,"createdAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()});
        let mut map = jobs.map.lock().unwrap();
        let full = map.len() >= 20;
        map.retain(|_, job| {
            let a = job.lock().unwrap();
            match a.view["status"].as_str() {
                Some("running" | "queued") => true,
                Some("uploading") => a.touched.elapsed().as_secs() < 3600,
                _ => !full && a.touched.elapsed().as_secs() < 3600,
            }
        });
        if map.len() >= 20 {
            return Err("任务过多".into());
        }
        map.insert(
            id,
            Arc::new(Mutex::new(Job {
                view: view.clone(),
                settings,
                dir,
                inputs: vec![],
                touched: Instant::now(),
            })),
        );
        return Ok(crate::ok(view).into_response());
    }
    let (id, action) = path
        .strip_prefix("batches/")
        .and_then(|p| p.split_once('/').or(Some((p, ""))))
        .ok_or("无效任务")?;
    let Some(j) = jobs.map.lock().unwrap().get(id).cloned() else {
        return Ok(crate::error(404, "任务不存在").into_response());
    };
    let mut a = j.lock().unwrap();
    a.touched = Instant::now();
    let pending = a.view["status"] == "uploading";
    match action {
        "" if get => {}
        "files" if post && pending && a.inputs.len() < 1000 => {
            let (file, name) = upload.ok_or("文件为空")?;
            a.inputs.push(Some(file));
            a.view["files"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name":name,"id":Uuid::new_v4().to_string(),"status":"pending"}));
            a.view["total"] = json!(a.inputs.len());
        }
        "start" if post && pending && !a.inputs.is_empty() => {
            a.view["status"] = json!("queued");
            tokio::spawn(run(jobs.slot, j.clone(), exports.clone()));
        }
        "cancel" if post && a.view["status"] != "completed" => {
            a.view["cancelRequested"] = json!(true);
            for file in a.view["files"].as_array_mut().unwrap() {
                if file["status"] == "pending" {
                    file["status"] = json!("cancelled")
                }
            }
            if a.view["status"] != "running" {
                a.inputs.clear();
                a.view["status"] = json!("cancelled")
            }
        }
        _ => return Err("无效任务状态".into()),
    }
    Ok(crate::ok(&a.view).into_response())
}
