// Only the compiled-in adapter is evaluated. User code and input are passed
// as JS strings, never interpolated into executable JavaScript.
use std::{ffi::c_void, ptr::null_mut};

type Handle = *mut c_void;
#[link(name = "JavaScriptCore", kind = "framework")]
extern "C" {
    fn JSGlobalContextCreate(class: Handle) -> Handle;
    fn JSGlobalContextRelease(ctx: Handle);
    fn JSContextGetGlobalObject(ctx: Handle) -> Handle;
    fn JSStringCreateWithCharacters(data: *const u16, length: usize) -> Handle;
    fn JSStringRelease(string: Handle);
    fn JSStringGetCharactersPtr(string: Handle) -> *const u16;
    fn JSStringGetLength(string: Handle) -> usize;
    fn JSValueMakeString(ctx: Handle, string: Handle) -> Handle;
    fn JSValueToStringCopy(ctx: Handle, value: Handle, exception: *mut Handle) -> Handle;
    fn JSEvaluateScript(
        ctx: Handle,
        source: Handle,
        this: Handle,
        url: Handle,
        line: i32,
        exception: *mut Handle,
    ) -> Handle;
    fn JSObjectMakeArrayBufferWithBytesNoCopy(
        ctx: Handle,
        data: Handle,
        len: usize,
        release: extern "C" fn(Handle, Handle),
        arg: Handle,
        exception: *mut Handle,
    ) -> Handle;
    fn JSObjectSetProperty(
        ctx: Handle,
        object: Handle,
        key: Handle,
        value: Handle,
        attributes: u32,
        exception: *mut Handle,
    );
}

const ERROR: &str = "JavaScriptCore 执行失败";
struct Text(Handle);
impl Text {
    fn new(s: &str) -> Result<Self, String> {
        let units = s.encode_utf16().collect::<Vec<_>>();
        // JSStringCreateWithCharacters copies all UTF-16 code units, including embedded NULs.
        let string = unsafe { JSStringCreateWithCharacters(units.as_ptr(), units.len()) };
        if string.is_null() {
            return Err(ERROR.into());
        }
        Ok(Self(string))
    }
    fn read(&self) -> Result<String, String> {
        let len = unsafe { JSStringGetLength(self.0) };
        if len == 0 {
            return Ok(String::new());
        }
        if len > 64 * 1024 * 1024 {
            return Err("脚本结果超过 64 MiB".into());
        }
        let data = unsafe { JSStringGetCharactersPtr(self.0) };
        if data.is_null() {
            return Err(ERROR.into());
        }
        // The JSString is retained by self until this copy completes.
        Ok(String::from_utf16_lossy(unsafe {
            std::slice::from_raw_parts(data, len)
        }))
    }
}
impl Drop for Text {
    fn drop(&mut self) {
        unsafe { JSStringRelease(self.0) }
    }
}

pub(super) struct Context(Handle);
impl Drop for Context {
    fn drop(&mut self) {
        unsafe { JSGlobalContextRelease(self.0) }
    }
}

// The engine takes exclusive ownership, including on an exception. Its
// finalizer may run on another thread after the context has been released.
extern "C" fn release(_: Handle, owner: Handle) {
    unsafe { drop(Box::from_raw(owner.cast::<Vec<u8>>())) }
}
impl Context {
    pub(super) fn new() -> Result<Self, String> {
        let raw = unsafe { JSGlobalContextCreate(null_mut()) };
        if raw.is_null() {
            return Err(ERROR.into());
        }
        Ok(Self(raw))
    }
    fn string(&self, value: Handle) -> Result<String, String> {
        if value.is_null() {
            return Err(ERROR.into());
        }
        let string = unsafe { JSValueToStringCopy(self.0, value, null_mut()) };
        if string.is_null() {
            return Err(ERROR.into());
        }
        Text(string).read()
    }
    pub(super) fn eval(&self, script: &str) -> Result<String, String> {
        let source = Text::new(script)?;
        let mut exception = null_mut();
        let value = unsafe {
            JSEvaluateScript(self.0, source.0, null_mut(), null_mut(), 1, &mut exception)
        };
        if !exception.is_null() {
            return Err(self.string(exception)?.chars().take(3000).collect());
        }
        self.string(value)
    }
    fn set(&self, key: &Text, value: Handle) -> Result<(), String> {
        if value.is_null() {
            return Err(ERROR.into());
        }
        let mut exception = null_mut();
        unsafe {
            JSObjectSetProperty(
                self.0,
                JSContextGetGlobalObject(self.0),
                key.0,
                value,
                0,
                &mut exception,
            )
        };
        if !exception.is_null() {
            return Err(ERROR.into());
        }
        Ok(())
    }
    pub(super) fn text(&self, name: &str, s: &str) -> Result<(), String> {
        let key = Text::new(name)?;
        let text = Text::new(s)?;
        self.set(&key, unsafe { JSValueMakeString(self.0, text.0) })
    }
    pub(super) fn bytes(&self, name: &str, mut bytes: Vec<u8>) -> Result<(), String> {
        let key = Text::new(name)?;
        let mut exception = null_mut();
        let raw = unsafe {
            JSObjectMakeArrayBufferWithBytesNoCopy(
                self.0,
                bytes.as_mut_ptr().cast(),
                bytes.len(),
                release,
                Box::into_raw(Box::new(bytes)).cast(),
                &mut exception,
            )
        };
        if !exception.is_null() {
            return Err(ERROR.into());
        }
        self.set(&key, raw)
    }
}
