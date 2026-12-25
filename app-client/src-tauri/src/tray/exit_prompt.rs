use super::{hide, restore, EXITING};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{DynRuntime, Manager, Url, WebviewUrl, WebviewWindowBuilder};

type AppHandle = tauri::AppHandle<DynRuntime>;
const LABEL: &str = "confirm-exit";
static OPENING: AtomicBool = AtomicBool::new(false);

pub(super) fn show(app: &AppHandle) {
    // CEF needs the event loop both to create a window and to process capture
    // shortcuts while the user is deciding. Never enter a modal loop here.
    if OPENING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = present(&app) {
            eprintln!("Cannot show exit prompt: {error}");
            restore(&app);
        }
        OPENING.store(false, Ordering::Release);
    });
}

fn present(app: &AppHandle) -> tauri::Result<()> {
    let window = match app.get_webview_window(LABEL) {
        Some(window) => window,
        None => {
            #[cfg(target_os = "macos")]
            let hidden = objc2_app_kit::NSRunningApplication::currentApplication().isHidden();
            let window = create(app)?;
            #[cfg(target_os = "macos")]
            if hidden {
                // Cmd-H hides the entire application. Undo the temporary
                // unhide as well when the user dismisses this prompt.
                let host = app.clone();
                window.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed)
                        && !EXITING.load(Ordering::Acquire)
                    {
                        let _ = host.hide();
                    }
                });
            }
            window
        }
    };
    #[cfg(target_os = "macos")]
    app.show()?;
    window.show()?;
    window.set_focus()?;
    window.as_ref().set_focus()
}

fn create(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow<DynRuntime>> {
    let page = Url::parse("about:blank").expect("valid blank URL");
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(page.clone()));
    #[cfg(windows)]
    let builder = {
        use tauri_runtime_cef::{RuntimeStyle, WebviewWindowBuilderCefExt};
        builder.browser_runtime_style(RuntimeStyle::Alloy)
    };
    // No server, session or main window is needed. Only this instance's
    // exact action URLs are consumed, and none are allowed to load.
    let prefix = format!("https://exit.invalid/{}/", uuid::Uuid::new_v4());
    let script = include_str!("exit_prompt.js")
        .replace("__ACTION_PREFIX__", &prefix)
        .replace("Super Toolbox", crate::APP_NAME);
    let host = app.clone();
    let answered = AtomicBool::new(false);
    builder
        .title(crate::APP_NAME)
        .inner_size(420., 192.)
        .resizable(false)
        .minimizable(false)
        .center()
        .visible(false)
        .initialization_script(script)
        .on_navigation(move |url| {
            if url == &page {
                return true;
            }
            let Some(action @ ("background" | "cancel" | "quit")) =
                url.as_str().strip_prefix(&prefix)
            else {
                return false;
            };
            if answered.swap(true, Ordering::AcqRel) {
                return false;
            }
            if action == "quit" {
                EXITING.store(true, Ordering::Release);
                host.exit(0);
            } else {
                if let Some(window) = host.get_webview_window(LABEL) {
                    let _ = window.destroy();
                }
                if action == "background" {
                    hide(&host);
                }
            }
            false
        })
        .build()
}
