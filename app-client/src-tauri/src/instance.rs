// The CEF entry macro routes helper processes away before acquire() runs.
use std::collections::hash_map::DefaultHasher;
use std::ffi::{CStr, CString};
use std::hash::{Hash, Hasher};
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::PathBuf;

#[link(name = "kernel32")]
extern "system" {
    fn CreateEventA(
        attributes: *const std::ffi::c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const std::ffi::c_char,
    ) -> RawHandle;
    fn SetEvent(event: RawHandle) -> i32;
    fn WaitForSingleObject(event: RawHandle, milliseconds: u32) -> u32;
}

const ERROR_ALREADY_EXISTS: i32 = 183;
const WAIT_OBJECT_0: u32 = 0;
const INFINITE: u32 = u32::MAX;

pub struct Instance(OwnedHandle);

pub fn acquire(background: bool) -> io::Result<Option<Instance>> {
    let mut profile = DefaultHasher::new();
    // Preserve the original event name for existing Release installations.
    if crate::DEBUG_CHANNEL {
        crate::APP_NAME.hash(&mut profile);
    }
    for key in ["DATA", "CEF_CACHE"] {
        let path = super_toolbox_server::config_env::var_os(key)
            .map(PathBuf::from)
            .filter(|path| key == "DATA" || path.is_absolute())
            .map(|path| std::path::absolute(&path).unwrap_or(path));
        path.hash(&mut profile);
    }
    let name = CString::new(format!(r"Local\NodeTools.Show.{:016x}", profile.finish())).unwrap();
    open(&name, background)
}

fn open(name: &CStr, background: bool) -> io::Result<Option<Instance>> {
    // Creation elects one owner atomically. An auto-reset event also remembers
    // a manual launch that arrives while the first window is still loading.
    let raw = unsafe { CreateEventA(std::ptr::null(), 0, 0, name.as_ptr()) };
    let status = io::Error::last_os_error();
    if raw.is_null() {
        return Err(status);
    }
    // CreateEvent returns a new handle even when the named event already exists.
    let event = unsafe { OwnedHandle::from_raw_handle(raw) };
    if status.raw_os_error() != Some(ERROR_ALREADY_EXISTS) {
        return Ok(Some(Instance(event)));
    }
    if !background && unsafe { SetEvent(event.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(None)
}

impl Instance {
    pub fn listen(self, show: impl Fn() + Send + 'static) -> io::Result<()> {
        // Keep the event alive for the process lifetime without polling.
        std::thread::Builder::new()
            .name("instance".into())
            .spawn(move || {
                while unsafe { WaitForSingleObject(self.0.as_raw_handle(), INFINITE) }
                    == WAIT_OBJECT_0
                {
                    show();
                }
                eprintln!(
                    "Super Toolbox instance wait failed: {}",
                    io::Error::last_os_error()
                );
            })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_manual_relaunch_signals_the_owner() -> io::Result<()> {
        let name = CString::new(format!(r"Local\NodeTools.Test.{}", std::process::id())).unwrap();
        let owner = open(&name, true)?.unwrap();
        let poll = || unsafe { WaitForSingleObject(owner.0.as_raw_handle(), 0) };
        const WAIT_TIMEOUT: u32 = 258;
        assert!(open(&name, true)?.is_none());
        assert_eq!(poll(), WAIT_TIMEOUT);
        assert!(open(&name, false)?.is_none());
        assert_eq!(poll(), WAIT_OBJECT_0);
        assert_eq!(poll(), WAIT_TIMEOUT);
        drop(owner);
        assert!(open(&name, false)?.is_some());
        Ok(())
    }
}
