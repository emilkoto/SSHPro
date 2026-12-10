//! iOS-only tweaks to the native web view.

use objc2::msg_send;
use objc2::runtime::AnyObject;
use tauri::Manager;

/// Lays the page out over the whole screen.
///
/// By default the WKWebView's scroll view insets its content by the safe area, so the
/// page measures the screen minus the notch and the home indicator (and `position:
/// fixed` boxes stop short of the bottom), and it scrolls the page by itself when the
/// keyboard shows, leaving touches offset. The UI handles the safe area with
/// `env(safe-area-inset-*)` and the keyboard with `visualViewport`, so turn both off.
///
/// Tauri exposes none of this, hence the Objective-C calls: the one `unsafe` block of
/// the app. The selectors are plain UIScrollView setters on a view we know is alive.
#[allow(unsafe_code)]
pub fn full_screen_webview(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(|webview| unsafe {
        let webview = webview.inner() as *mut AnyObject;
        if webview.is_null() {
            return;
        }
        let scroll: *mut AnyObject = msg_send![webview, scrollView];
        if scroll.is_null() {
            return;
        }
        // UIScrollViewContentInsetAdjustmentNever
        let _: () = msg_send![scroll, setContentInsetAdjustmentBehavior: 2isize];
        let _: () = msg_send![scroll, setScrollEnabled: false];
        let _: () = msg_send![scroll, setBounces: false];
    });
}
