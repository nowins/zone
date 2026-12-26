//! SMTC needs a stable HWND, not a WebView. Only create and destroy this
//! unowned tool window on the Windows message-loop thread.
use windows::core::w;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
};

pub(super) fn create() -> Result<HWND, String> {
    // SAFETY: STATIC is a system class. No owner, menu, instance data,
    // activation or visibility. The application loop pumps this window.
    unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            w!("STATIC"),
            w!("Zone"),
            WS_POPUP,
            0, 0, 0, 0, None, None, None, None,
        )
    }.map_err(|error| error.to_string())
}

pub(super) fn destroy(hwnd: HWND) {
    // SAFETY: only called on initialization failure or final shutdown,
    // after releasing the controls created for this exact window.
    let _ = unsafe { DestroyWindow(hwnd) };
}
