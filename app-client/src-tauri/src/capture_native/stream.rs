use super::{
    CGDisplayBounds, CGGetDisplaysWithPoint, CGPreflightScreenCaptureAccess, CaptureError, Point,
    Ref,
};
use std::{ffi::c_void, ptr::NonNull};

extern "C" {
    fn STStreamOpen(display: u32, overlay: u32, scale: f64, region: *const u32) -> Ref;
    fn STStreamRead(stream: Ref, rgba: *mut u8, length: usize) -> i32;
    fn STStreamBackground(stream: Ref, rgba: *mut u8, width: usize, height: usize) -> i32;
    fn STStreamClose(stream: Ref);
}

pub(super) struct Stream {
    handle: NonNull<c_void>,
    length: usize,
}

// The retained handle is immutable. Its output queue synchronizes all readers,
// and the system callbacks only retain Objective-C objects, never Rust memory.
unsafe impl Send for Stream {}
unsafe impl Sync for Stream {}

impl Stream {
    // Called on the capture worker. Both ScreenCaptureKit setup steps are timed.
    pub(super) fn start(
        window_id: u32,
        origin: (i32, i32),
        scale: f64,
        region: [u32; 4],
    ) -> Result<Self, CaptureError> {
        if !objc2::available!(macos = 14.0) {
            return Err("连续滚动截图需要 macOS 14 或更高版本".into());
        }
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err(CaptureError::ScreenRecording);
        }
        let point = Point {
            x: origin.0 as f64 + 0.5,
            y: origin.1 as f64 + 0.5,
        };
        let (mut display, mut count) = (0, 0);
        if unsafe { CGGetDisplaysWithPoint(point, 1, &mut display, &mut count) } != 0 || count == 0
        {
            return Err(CaptureError::Display("截图显示器已断开"));
        }
        let bounds = unsafe { CGDisplayBounds(display) };
        let [x, y, width, height] = region;
        if origin != (bounds.origin.x as i32, bounds.origin.y as i32)
            || !scale.is_finite()
            || scale <= 0.0
            || width == 0
            || height == 0
            || x as f64 + width as f64 > (bounds.width * scale).round()
            || y as f64 + height as f64 > (bounds.height * scale).round()
        {
            return Err(CaptureError::Display("显示器布局已变化或选区超出屏幕"));
        }
        let length = (width as usize)
            .checked_mul(height as usize)
            .and_then(|size| size.checked_mul(4))
            .filter(|size| *size <= isize::MAX as usize)
            .ok_or("选区过大")?;
        let handle =
            NonNull::new(unsafe { STStreamOpen(display, window_id, scale, region.as_ptr()) })
                .ok_or(CaptureError::Desktop("无法启动滚动截图采集"))?;
        Ok(Self { handle, length })
    }

    pub(super) fn background(&self, w: u32, h: u32) -> Result<Option<Vec<u8>>, CaptureError> {
        let length = (w as usize)
            .checked_mul(h as usize)
            .and_then(|n| n.checked_mul(4))
            .filter(|n| *n <= isize::MAX as usize)
            .ok_or("屏幕尺寸过大")?;
        let mut data = Vec::with_capacity(length);
        match unsafe {
            STStreamBackground(
                self.handle.as_ptr(),
                data.as_mut_ptr(),
                w as usize,
                h as usize,
            )
        } {
            1 => {
                // STStreamBackground verifies native dimensions and fills all rows on success.
                unsafe { data.set_len(length) };
                Ok(Some(data))
            }
            0 => Ok(None),
            _ => Err("无法刷新桌面预览".into()),
        }
    }

    pub(super) fn next(&self) -> Result<Option<Vec<u8>>, CaptureError> {
        let mut rgba = Vec::with_capacity(self.length);
        match unsafe { STStreamRead(self.handle.as_ptr(), rgba.as_mut_ptr(), self.length) } {
            0 => Ok(None),
            1 => {
                // Success means all rows have been copied into packed RGBA.
                unsafe { rgba.set_len(self.length) };
                Ok(Some(rgba))
            }
            _ => Err(CaptureError::Desktop("滚动截图采集已中断")),
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        unsafe { STStreamClose(self.handle.as_ptr()) }
    }
}
