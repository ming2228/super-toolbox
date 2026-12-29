use std::io;
use super_toolbox_server::{
    config_env,
    desktop_migration::{self, migrate},
};

fn idle() -> bool {
    #[cfg(target_os = "macos")]
    {
        let id = objc2_foundation::NSString::from_str(desktop_migration::legacy_id(
            crate::DEBUG_CHANNEL,
        ));
        if !objc2_app_kit::NSRunningApplication::runningApplicationsWithBundleIdentifier(&id)
            .is_empty()
        {
            return false;
        }
    }
    // Windows also holds the same single-instance event as 1.0.0.
    std::net::TcpListener::bind((
        std::net::Ipv4Addr::LOCALHOST,
        crate::listener::PREFERRED_PORT,
    ))
    .is_ok()
}

pub fn prepare() -> io::Result<()> {
    let debug = crate::DEBUG_CHANNEL;
    if config_env::var_os("DATA").is_none() {
        let base = dirs::data_dir().ok_or_else(|| io::Error::other("无法定位应用数据目录"))?;
        migrate(&base, debug, false, idle)?;
    }
    if !config_env::var_os("CEF_CACHE").is_some_and(|s| std::path::Path::new(&s).is_absolute()) {
        let base = dirs::cache_dir().ok_or_else(|| io::Error::other("无法定位浏览器缓存目录"))?;
        migrate(&base, debug, true, idle)?;
    }
    Ok(())
}

pub fn report(error: &io::Error) {
    let message = format!(
        "{} 数据迁移未完成。旧数据已保留。请退出同渠道旧版，检查空间和访问权限后重试。\n{error}",
        crate::APP_NAME
    );
    eprintln!("{message}");
    #[cfg(target_os = "macos")]
    if let Some(main) = objc2::MainThreadMarker::new() {
        let alert = objc2_app_kit::NSAlert::new(main);
        alert.setMessageText(&objc2_foundation::NSString::from_str(&message));
        alert.runModal();
    }
    #[cfg(windows)]
    {
        let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                std::ptr::null(),
                0x10,
            );
        }
    }
}
