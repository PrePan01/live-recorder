// Publish only invalidations. All filesystem work stays out of the UI event loop.
#[cfg(target_os = "macos")]
pub fn observe(app: &tauri::AppHandle) {
    use block2::RcBlock;
    use objc2::{class, msg_send, runtime::AnyObject};
    #[link(name = "AppKit", kind = "framework")]
    extern "C" {
        static NSWorkspaceDidMountNotification: *mut AnyObject;
        static NSWorkspaceDidUnmountNotification: *mut AnyObject;
        static NSWorkspaceDidRenameVolumeNotification: *mut AnyObject;
    }
    use tauri::Emitter;

    // Called in setup on the main thread. NSWorkspace's notification center
    // retains the observer and copies its block for the application lifetime.
    unsafe {
        let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        let center: *mut AnyObject = msg_send![workspace, notificationCenter];
        for name in [
            NSWorkspaceDidMountNotification,
            NSWorkspaceDidUnmountNotification,
            NSWorkspaceDidRenameVolumeNotification,
        ] {
            let handle = app.clone();
            let block = RcBlock::new(move |_: *mut AnyObject| {
                let _ = handle.emit("storage:changed", ());
            });
            let nil = std::ptr::null_mut::<AnyObject>();
            let _: *mut AnyObject = msg_send![center,
                addObserverForName: name,
                object: nil,
                queue: nil,
                usingBlock: &*block
            ];
        }
    }
}

#[cfg(windows)]
pub fn observe(app: &tauri::AppHandle) {
    use std::{ffi::c_void, sync::OnceLock};
    use tauri::{Emitter, Manager};

    type Hwnd = *mut c_void;
    type Subclass = unsafe extern "system" fn(Hwnd, u32, usize, isize, usize, usize) -> isize;
    #[link(name = "comctl32")]
    extern "system" {
        fn SetWindowSubclass(hwnd: Hwnd, callback: Subclass, id: usize, data: usize) -> i32;
        fn DefSubclassProc(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> isize;
    }
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    unsafe extern "system" fn callback(
        hwnd: Hwnd,
        msg: u32,
        w: usize,
        l: isize,
        _: usize,
        _: usize,
    ) -> isize {
        // WM_DEVICECHANGE: arrival, removal, or a change to the device tree.
        if msg == 0x0219 && matches!(w, 0x8000 | 0x8004 | 0x0007) {
            if let Some(handle) = APP.get() {
                let _ = handle.emit("storage:changed", ());
            }
        }
        DefSubclassProc(hwnd, msg, w, l)
    }
    if let Some(hwnd) = app.get_webview_window("main").and_then(|w| w.hwnd().ok()) {
        let _ = APP.set(app.clone());
        if unsafe { SetWindowSubclass(hwnd.0 as Hwnd, callback, 1, 0) } == 0 {
            log::warn!("无法监听存储设备变更");
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn observe(_: &tauri::AppHandle) {}
