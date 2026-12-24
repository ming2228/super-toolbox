//! AppKit tracks menus in a nested loop that can defer Carbon hotkeys and
//! CEF window creation. Check only the configured chord during our own menu,
//! take the frame on the usual worker and let AppKit dismiss the menu.
use super::{Shortcut, ACTIVE};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2_app_kit::{
    NSEventTrackingRunLoopMode, NSMenu, NSMenuDidBeginTrackingNotification,
    NSMenuDidEndTrackingNotification,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSRunLoop, NSTimer};
use std::{
    cell::{Cell, RefCell},
    ptr::NonNull,
    sync::{
        atomic::{AtomicBool, Ordering},
        Once,
    },
};

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceFlagsState(state: i32) -> u64;
    fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
}

thread_local! {
    static MENU: RefCell<Option<Retained<NSMenu>>> = const { RefCell::new(None) };
    static HELD: Cell<bool> = const { Cell::new(false) };
}
static DISMISS: AtomicBool = AtomicBool::new(false);

pub fn dismiss_after_frame() {
    DISMISS.store(true, Ordering::Release);
}

fn pressed(shortcut: Shortcut) -> bool {
    let flags = (shortcut.shift as u64) << 17
        | (shortcut.ctrl as u64) << 18
        | (shortcut.alt as u64) << 19
        | (shortcut.meta as u64) << 20;
    unsafe {
        CGEventSourceFlagsState(0) & (15 << 17) == flags
            && CGEventSourceKeyState(0, shortcut.virtual_key() as u16)
    }
}

fn tick() {
    let Some(menu) = MENU.with(|m| m.borrow().clone()) else {
        return;
    };
    if DISMISS.swap(false, Ordering::AcqRel) {
        menu.cancelTrackingWithoutAnimation();
        return;
    }
    let callback = ACTIVE
        .lock()
        .unwrap()
        .as_ref()
        .filter(|l| pressed(l.shortcut))
        .map(|l| l.callback.clone());
    let held = HELD.with(|pressed| pressed.replace(callback.is_some()));
    if !held {
        if let Some(start) = callback {
            start();
        }
    }
}

pub(super) fn install() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| unsafe {
        // The center keeps these process-lifetime observers. Menu tracking
        // notifications and the timer are delivered on the main thread.
        let center = NSNotificationCenter::defaultCenter();
        for (name, begin) in [
            (NSMenuDidBeginTrackingNotification, true),
            (NSMenuDidEndTrackingNotification, false),
        ] {
            let observe = RcBlock::new(move |note: NonNull<NSNotification>| {
                let Some(menu) = note
                    .as_ref()
                    .object()
                    .and_then(|o| o.downcast::<NSMenu>().ok())
                else {
                    return;
                };
                MENU.with(|tracked| {
                    if begin {
                        HELD.with(|pressed| pressed.set(false));
                        DISMISS.store(false, Ordering::Release);
                        tracked.replace(Some(menu));
                    } else if tracked.borrow().as_ref() == Some(&menu) {
                        tracked.replace(None);
                    }
                });
            });
            let _ =
                center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &observe);
        }
        let poll = RcBlock::new(|_: NonNull<NSTimer>| tick());
        let timer = NSTimer::timerWithTimeInterval_repeats_block(0.015, true, &poll);
        NSRunLoop::mainRunLoop().addTimer_forMode(&timer, NSEventTrackingRunLoopMode);
    });
}
