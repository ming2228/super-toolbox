//! Ordinary captures remember their own origin. Long-lived pins share the
//! latest external foreground window, including while another pin is edited.
use super::{focus_window, foreground, restore_focus, FocusObserver, FocusTarget};
use std::{cell::RefCell, collections::HashMap, sync::Mutex};
use tauri::{DynRuntime, Manager, WebviewWindow};

#[derive(Default)]
struct Pins {
    windows: HashMap<String, isize>,
    latest: Option<FocusTarget>,
    observer: Option<FocusObserver>,
}

// Native events and Tauri's window destruction both run on the UI thread.
// Windows requires unhooking the observer on the thread that installed it.
thread_local! {
    static PINS: RefCell<Pins> = RefCell::default();
}

pub(super) fn activated(target: FocusTarget) {
    PINS.with_borrow_mut(|pins| {
        if !pins.windows.is_empty() {
            pins.latest = Some(target);
        }
    });
}

pub struct CaptureFocus(Mutex<Option<FocusTarget>>);

impl CaptureFocus {
    pub fn remember() -> Self {
        Self(Mutex::new(foreground()))
    }

    pub fn pin(&self, window: &WebviewWindow<DynRuntime>) -> Result<(), String> {
        let host = window.clone();
        let previous = self.0.lock().unwrap().clone();
        window
            .run_on_main_thread_blocking(move || {
                let id = focus_window(&host)?;
                let current = foreground();
                PINS.with_borrow_mut(|pins| {
                    if pins.windows.is_empty() {
                        pins.latest = previous;
                        pins.observer = FocusObserver::start();
                    }
                    if current.is_some() {
                        pins.latest = current;
                    }
                    pins.windows.insert(host.label().to_owned(), id);
                });
                Ok::<_, String>(())
            })
            .map_err(|e| e.to_string())??;
        self.0.lock().unwrap().take();
        Ok(())
    }

    pub fn restore(&self, window: &WebviewWindow<DynRuntime>) {
        let previous = self.0.lock().unwrap().clone();
        if let Some(previous) = previous {
            let host = window.clone();
            let _ = window.run_on_main_thread_blocking(move || {
                if let Ok(id) = focus_window(&host) {
                    restore_focus(id, previous);
                }
            });
        }
    }
}

// The CEF runtime emits Destroyed before releasing the native host, including
// for OS close commands. Yield only if this pin is still the active window.
pub fn pin_closed(label: &str) {
    let target = PINS.with_borrow_mut(|pins| {
        let id = pins.windows.remove(label)?;
        let latest = pins.latest.clone();
        if pins.windows.is_empty() {
            *pins = Pins::default();
        }
        Some((id, latest?))
    });
    if let Some((id, previous)) = target {
        restore_focus(id, previous);
    }
}
