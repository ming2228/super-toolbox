// The service and the optional browser modules compile the same source.
// One synchronous caller per worker. Reacquire views after memory growth.
// No host imports, filesystem, eval, or network access.
#[cfg(feature = "mysql")]
#[path = "../../../rust-server/src/storage/native/diagnostics.rs"]
mod diagnostics;
#[cfg(feature = "java")]
#[path = "../../../rust-server/src/storage/native/java.rs"]
mod java;
#[cfg(not(feature = "doc"))]
use serde_json::Value;
use std::cell::RefCell;

thread_local! {static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };}

#[no_mangle]
pub extern "C" fn input(len: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|buffer| {
        buffer.resize(len, 0);
        buffer.as_mut_ptr()
    })
}

#[cfg(any(feature = "java", feature = "mysql", feature = "iconfont"))]
#[no_mangle]
pub extern "C" fn parse() -> usize {
    BUFFER.with_borrow_mut(|buffer| {
        let result = serde_json::from_slice::<Value>(buffer)
            .ok()
            .and_then(|body| {
                #[cfg(feature = "java")]
                return java::convert(&body);
                #[cfg(feature = "mysql")]
                return diagnostics::diagnostics(&body);
                #[cfg(feature = "iconfont")]
                return Some(preview_icons(body));
            });
        buffer.clear();
        serde_json::to_writer(&mut *buffer, &result).unwrap();
        buffer.len()
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    BUFFER.with_borrow(|buffer| buffer.as_ptr())
}

#[cfg(feature = "cos")]
#[path = "../../../rust-server/src/http/images/codec.rs"]
mod codec;

#[cfg(feature = "cos")]
#[no_mangle]
pub extern "C" fn convert(header: usize) -> usize {
    BUFFER.with_borrow_mut(|buffer| {
        let (options, bytes) = buffer.split_at(header);
        *buffer = serde_json::from_slice::<Value>(options)
            .ok()
            .and_then(|config| codec::convert(bytes, &config).ok())
            .unwrap_or_default();
        buffer.len()
    })
}

#[cfg(feature = "iconfont")]
#[path = "../../../rust-server/src/http/iconfont.rs"]
mod iconfont;
#[cfg(feature = "iconfont")]
fn preview_icons(body: Value) -> Value {
    let input = serde_json::from_value::<(
        std::collections::HashMap<String, String>,
        Vec<(String, String)>,
    )>(body);
    let Ok((params, files)) = input else {
        return serde_json::json!({"message":"无效图标数据"});
    };
    let files = files
        .into_iter()
        .map(|(name, data)| (name, data.into_bytes()))
        .collect();
    match iconfont::prepare(params, files, true) {
        Ok(font) => serde_json::json!({"code":200, "success":true, "result":font.preview()}),
        Err(message) => serde_json::json!({"code":400, "success":false, "message":message}),
    }
}

#[cfg(feature = "doc")]
#[path = "../../../rust-server/src/http/word.rs"]
mod word;

#[cfg(feature = "doc")]
#[no_mangle]
pub extern "C" fn convert(_header: usize) -> usize {
    BUFFER.with_borrow_mut(|buffer| {
        let result = match word::convert(buffer) {
            Ok(html) => serde_json::json!({"html":html}),
            Err(error) => serde_json::json!({"error":error}),
        };
        buffer.clear();
        serde_json::to_writer(&mut *buffer, &result).unwrap();
        buffer.len()
    })
}
