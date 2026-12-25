//! Only the desktop client touches the screen, global keyboard and clipboard.
use std::sync::Arc;

mod focus;
pub use focus::{pin_closed, CaptureFocus};
mod live;
mod stitch;
pub use live::Live;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;

/// Native desktop origin (pixels on Windows, points on macOS). The buffer is
/// always top-down RGBA in physical pixels, independent of the overlay's zoom.
pub struct Frame {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub rgba: Vec<u8>,
}

// Keep the recovery action independent of localized API error text.
#[derive(Debug)]
pub enum CaptureError {
    Display(&'static str),
    Desktop(&'static str),
    Other(String),
    #[cfg(target_os = "macos")]
    ScreenRecording,
    #[cfg(target_os = "macos")]
    Accessibility,
}

impl CaptureError {
    pub fn message(&self) -> &str {
        match self {
            Self::Display(reason) | Self::Desktop(reason) => reason,
            Self::Other(reason) => reason,
            #[cfg(target_os = "macos")]
            Self::ScreenRecording => "Super Toolbox 需要录屏权限才能截图",
            #[cfg(target_os = "macos")]
            Self::Accessibility => "自动滚动需要辅助功能权限",
        }
    }
}

impl From<String> for CaptureError {
    fn from(reason: String) -> Self {
        Self::Other(reason)
    }
}

impl From<&str> for CaptureError {
    fn from(reason: &str) -> Self {
        Self::Other(reason.into())
    }
}

type Callback = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Shortcut {
    ctrl: bool,
    alt: bool,
    shift: bool,
    meta: bool,
    // ASCII letter/digit, or the function key number (1 to 12).
    key: u8,
}

fn parse(shortcut: &str) -> Result<Shortcut, String> {
    let mut parts = shortcut.split('+').map(str::trim);
    let last = parts.next_back().unwrap_or_default().to_ascii_uppercase();
    let key = match last.as_bytes() {
        [key] if key.is_ascii_alphanumeric() => *key,
        [b'F', ..] => last[1..]
            .parse::<u8>()
            .ok()
            .filter(|n| (1..=12).contains(n) && !last.starts_with("F0"))
            .ok_or("功能键仅支持 F1 至 F12")?,
        _ => return Err("请使用字母、数字或 F1 至 F12 作为截图快捷键".into()),
    };
    let mut result = Shortcut {
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
        key,
    };
    for part in parts {
        let modifier = match part.to_ascii_lowercase().as_str() {
            "ctrl" => &mut result.ctrl,
            "alt" => &mut result.alt,
            "shift" => &mut result.shift,
            "meta" => &mut result.meta,
            _ => return Err("无法识别截图快捷键修饰键".into()),
        };
        if *modifier {
            return Err("快捷键修饰键重复".into());
        }
        *modifier = true;
    }
    if key > 12 && !(result.ctrl || result.alt || result.meta) {
        return Err("字母或数字快捷键请搭配 Ctrl、Alt 或 Meta".into());
    }
    Ok(result)
}

fn sorted(mut rects: Vec<[i32; 4]>) -> Vec<[i32; 4]> {
    rects.sort_unstable_by_key(|r| (i64::from(r[2]) * i64::from(r[3]), *r));
    rects.dedup();
    rects
}

fn filename(format: &str) -> String {
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let ext = if format == "png" { "png" } else { "jpg" };
    format!("Screenshot-{timestamp}.{ext}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shortcut_validation() {
        assert_eq!(parse("Alt+A").unwrap().key, b'A');
        assert_eq!(parse("Ctrl+Meta+Shift+Alt+F12").unwrap().key, 12);
        assert_eq!(parse("Ctrl+Alt+7"), parse("alt+ctrl+7"));
        for s in [
            "Alt+",
            "A",
            "Ctrl+ctrl+A",
            "F0",
            "F13",
            "Alt+F01",
            "Alt+Space",
        ] {
            assert!(parse(s).is_err(), "{s}");
        }
    }

    #[test]
    fn nested_targets() {
        let small = [-500, 30, 40, 40];
        let window = [-900, 0, 700, 600];
        assert_eq!(sorted(vec![window, small, window]), [small, window]);
    }
}
