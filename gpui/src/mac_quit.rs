//! GPUI 0.3 notifies observers in applicationWillTerminate, too late to
//! cancel. Install the missing, cancellable delegate method before AppKit
//! caches its delegate capabilities. Never replace an upstream implementation.
use async_channel::{Receiver, Sender};
use std::{
    ffi::{c_char, c_void},
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

static REQUESTS: OnceLock<(Sender<()>, Receiver<()>)> = OnceLock::new();
static APPROVED: AtomicBool = AtomicBool::new(false);

type Object = *mut c_void;
type ShouldTerminate = extern "C" fn(Object, Object, Object) -> usize;

#[link(name = "objc")]
unsafe extern "C" {
    fn objc_getClass(name: *const c_char) -> Object;
    fn sel_registerName(name: *const c_char) -> Object;
    fn class_addMethod(
        class: Object,
        selector: Object,
        method: ShouldTerminate,
        types: *const c_char,
    ) -> bool;
}

extern "C" fn should_terminate(_: Object, _: Object, _: Object) -> usize {
    if APPROVED.load(Ordering::Acquire) {
        return 1; // NSTerminateNow
    }
    if let Some((send, _)) = REQUESTS.get() {
        let _ = send.try_send(());
    }
    0 // NSTerminateCancel; initiate a fresh termination only after a safe drain.
}

pub(crate) fn install() -> anyhow::Result<()> {
    REQUESTS.get_or_init(|| async_channel::bounded(1));
    // The 64-bit AppKit NSApplicationTerminateReply is an NSUInteger.
    let added = unsafe {
        let class = objc_getClass(c"GPUIApplicationDelegate".as_ptr());
        let selector = sel_registerName(c"applicationShouldTerminate:".as_ptr());
        !class.is_null() && class_addMethod(class, selector, should_terminate, c"Q@:@".as_ptr())
    };
    anyhow::ensure!(added, "Could not install the macOS quit handler.");
    Ok(())
}

pub(crate) fn observe(window: &mut gpui_kit::Window, cx: &mut gpui_kit::Context<crate::Tau>) {
    let requests = REQUESTS
        .get()
        .expect("installed before opening the window")
        .1
        .clone();
    cx.spawn_in(window, async move |this, cx| {
        while requests.recv().await.is_ok() {
            if this
                .update_in(cx, |this, window, cx| {
                    if !matches!(
                        this.host_phase,
                        crate::HostPhase::Quitting | crate::HostPhase::Stopping
                    ) {
                        cx.activate(true);
                        window.activate_window();
                        this.request_quit(window, cx);
                    }
                })
                .is_err()
            {
                break;
            }
        }
    })
    .detach();
}

pub(crate) fn approve() {
    APPROVED.store(true, Ordering::Release);
}
