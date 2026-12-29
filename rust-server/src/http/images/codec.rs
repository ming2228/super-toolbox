use image::{imageops, ImageDecoder, ImageFormat, Rgba, RgbaImage};
use serde_json::Value;
use std::io::Cursor;
type Res<T> = Result<T, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}
pub(super) const EDGE: u32 = 16384;
pub(super) const PIXELS: u32 = 32_000_000;
pub(super) fn decode(data: &[u8]) -> Res<(RgbaImage, &'static str)> {
    let mut reader = image::ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(err)?;
    let format = match reader.format() {
        Some(ImageFormat::Jpeg) => "jpeg",
        Some(ImageFormat::WebP) => "webp",
        _ => "png",
    };
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(EDGE);
    limits.max_image_height = Some(EDGE);
    limits.max_alloc = Some(384 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(err)?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || w.saturating_mul(h) > PIXELS {
        return Err("图片尺寸超限".into());
    }
    let orientation = decoder.orientation().map_err(err)?;
    let mut img = image::DynamicImage::from_decoder(decoder).map_err(err)?;
    img.apply_orientation(orientation);
    Ok((img.into_rgba8(), format))
}
pub(super) fn color(c: &Value) -> Rgba<u8> {
    if let Some(hex) = c
        .as_str()
        .and_then(|s| u32::from_str_radix(s.trim_start_matches('#'), 16).ok())
    {
        Rgba([(hex >> 16) as u8, (hex >> 8) as u8, hex as u8, 255])
    } else {
        Rgba([0; 4])
    }
}
pub(super) fn encode(
    img: RgbaImage,
    format: &str,
    quality: u8,
    matte: Rgba<u8>,
    lossless: bool,
) -> Res<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    #[cfg(target_arch = "wasm32")]
    let _ = lossless;
    match format {
        #[cfg(not(target_arch = "wasm32"))]
        "webp" => {
            let (w, h) = img.dimensions();
            let encoder = webp::Encoder::from_rgba(&img, w, h);
            return Ok(encoder
                .encode_simple(lossless, quality as f32)
                .map_err(|_| "WebP 编码失败")?
                .to_vec());
        }
        "jpeg" => {
            let (w, h) = img.dimensions();
            let mut bg = RgbaImage::from_pixel(w, h, matte);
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
pub(crate) fn convert(data: &[u8], config: &Value) -> Res<Vec<u8>> {
    let (img, _) = decode(data)?;
    let fmt = config["format"].as_str().unwrap_or("");
    encode(
        img,
        fmt,
        config[format!("{fmt}Quality")].as_u64().unwrap_or(100) as u8,
        color(&config["matteColor"]),
        config["webpLossless"] == true,
    )
}
