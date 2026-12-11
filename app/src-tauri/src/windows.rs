//! Several windows, and tabs that travel between them (docs/ipc.md, "Windows").
//!
//! A session outlives the window that opened it: its events go through a
//! [`Router`] route that can be pointed at another window's channel. While a
//! tab is in transit the route keeps the events and hands them over, in order,
//! to the window that takes the session.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sshpro_core::session::{Emit, SessionEvent};
use sshpro_core::CoreError;
use tauri::ipc::Channel;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window, WindowEvent,
};
use uuid::Uuid;

use crate::AppState;

/// Terminal output kept for a session in transit; beyond it the oldest goes.
const MAX_PENDING_BYTES: usize = 8 * 1024 * 1024;
/// A session nobody took within this time is closed.
const ADOPT_TIMEOUT: Duration = Duration::from_secs(30);
/// A window is shown anyway if its page has not said it is painted by then.
const SHOW_TIMEOUT: Duration = Duration::from_millis(1500);
/// Same as the page background, so that a window never flashes white.
const BACKGROUND: tauri::window::Color = tauri::window::Color(0x11, 0x13, 0x18, 0xff);
/// Height, below the top of the web content, of the area where a dropped tab
/// joins the window: the tab bar and some slack.
const STRIP_HEIGHT: f64 = 56.0;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// What travels through a session channel: the core's events, plus the mark
/// that ends the stream for a window that let the session go.
#[derive(Clone, Serialize)]
#[serde(untagged)]
pub enum Wire {
    Session(SessionEvent),
    Control(Control),
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Control {
    Detached,
}

struct Route {
    /// `None` while the session is in transit between windows.
    channel: Option<Channel<Wire>>,
    /// Label of the window that holds the session.
    owner: Option<String>,
    pending: VecDeque<SessionEvent>,
    pending_bytes: usize,
    /// Goes up with every detach, so that an old timeout can tell it is stale.
    generation: u64,
    closed: bool,
}

impl Route {
    fn deliver(&mut self, event: SessionEvent) {
        if let Some(channel) = &self.channel {
            // Fails only if the webview is gone, in which case nobody is listening.
            let _ = channel.send(Wire::Session(event));
            return;
        }
        self.pending_bytes += weight(&event);
        self.pending.push_back(event);
        while self.pending_bytes > MAX_PENDING_BYTES {
            let Some(oldest) = self
                .pending
                .iter()
                .position(|e| matches!(e, SessionEvent::Data { .. }))
            else {
                break;
            };
            if let Some(dropped) = self.pending.remove(oldest) {
                self.pending_bytes -= weight(&dropped);
            }
        }
    }
}

fn weight(event: &SessionEvent) -> usize {
    match event {
        SessionEvent::Data { data } => data.len(),
        _ => 0,
    }
}

/// Routes every session's events to the window that currently shows it.
#[derive(Default)]
pub struct Router {
    routes: Mutex<HashMap<Uuid, Arc<Mutex<Route>>>>,
}

impl Router {
    /// Opens a session with `open`, sending its events to `channel`.
    pub fn open(
        self: &Arc<Self>,
        owner: &str,
        channel: Channel<Wire>,
        open: impl FnOnce(Emit) -> Result<Uuid, CoreError>,
    ) -> Result<Uuid, CoreError> {
        let route = Arc::new(Mutex::new(Route {
            channel: Some(channel),
            owner: Some(owner.to_string()),
            pending: VecDeque::new(),
            pending_bytes: 0,
            generation: 0,
            closed: false,
        }));
        // Events may start before `open` returns the id.
        let id_cell = Arc::new(OnceLock::<Uuid>::new());
        let emit: Emit = {
            let route = route.clone();
            let router = Arc::downgrade(self);
            let id_cell = id_cell.clone();
            Arc::new(move |event: SessionEvent| {
                let closed = matches!(event, SessionEvent::Closed { .. });
                let delivered = {
                    let mut route = lock(&route);
                    route.closed |= closed;
                    let attached = route.channel.is_some();
                    route.deliver(event);
                    attached
                };
                // A route in transit stays, so that whoever takes it learns it closed.
                if closed && delivered {
                    if let (Some(router), Some(id)) = (router.upgrade(), id_cell.get()) {
                        lock(&router.routes).remove(id);
                    }
                }
            })
        };
        let id = open(emit)?;
        let _ = id_cell.set(id);
        lock(&self.routes).insert(id, route.clone());
        if lock(&route).closed {
            lock(&self.routes).remove(&id);
        }
        Ok(id)
    }

    fn route(&self, id: Uuid) -> Option<Arc<Mutex<Route>>> {
        lock(&self.routes).get(&id).cloned()
    }

    /// Stops sending to the current window, after a last `detached` mark, and
    /// keeps what arrives from now on. `None` if there is no such live session
    /// attached to a window; otherwise the generation to pass to [`Self::expire`].
    pub fn detach(&self, id: Uuid) -> Option<u64> {
        let route = self.route(id)?;
        let mut route = lock(&route);
        if route.closed {
            return None;
        }
        let channel = route.channel.take()?;
        let _ = channel.send(Wire::Control(Control::Detached));
        route.owner = None;
        route.generation += 1;
        Some(route.generation)
    }

    /// Points the session at `channel` and delivers what was kept meanwhile.
    pub fn attach(&self, id: Uuid, owner: &str, channel: Channel<Wire>) -> Result<(), String> {
        let route = self
            .route(id)
            .ok_or("La sesión terminó mientras se movía la pestaña.")?;
        let mut route = lock(&route);
        if route.channel.is_some() {
            return Err("La sesión ya está abierta en otra ventana.".into());
        }
        while let Some(event) = route.pending.pop_front() {
            let _ = channel.send(Wire::Session(event));
        }
        route.pending_bytes = 0;
        if route.closed {
            lock(&self.routes).remove(&id);
            return Ok(());
        }
        route.channel = Some(channel);
        route.owner = Some(owner.to_string());
        Ok(())
    }

    /// Forgets a session still in transit since detach number `generation`.
    /// `true` if it was: the caller must close it.
    pub fn expire(&self, id: Uuid, generation: u64) -> bool {
        let Some(route) = self.route(id) else {
            return false;
        };
        let stale = {
            let route = lock(&route);
            route.channel.is_none() && route.generation == generation
        };
        if stale {
            lock(&self.routes).remove(&id);
        }
        stale
    }

    /// Sessions shown in the window `label`.
    pub fn owned_by(&self, label: &str) -> Vec<Uuid> {
        lock(&self.routes)
            .iter()
            .filter(|(_, route)| lock(route).owner.as_deref() == Some(label))
            .map(|(id, _)| *id)
            .collect()
    }
}

/// What the shell knows about its windows.
#[derive(Default)]
pub struct Windows {
    /// Tab for a window that is still loading, by label.
    pending: Mutex<HashMap<String, serde_json::Value>>,
    /// Labels, most recently focused first: the best guess at stacking order.
    order: Mutex<Vec<String>>,
    /// Window currently told that a dragged tab is over its tab bar.
    drag_target: Mutex<Option<String>>,
    next: AtomicU32,
}

impl Windows {
    fn focused(&self, label: &str) {
        let mut order = lock(&self.order);
        order.retain(|l| l != label);
        order.insert(0, label.to_string());
    }

    fn forget(&self, label: &str) {
        lock(&self.order).retain(|l| l != label);
        lock(&self.pending).remove(label);
    }

    /// Every open window, front to back as far as it is known.
    fn ordered(&self, app: &AppHandle) -> Vec<WebviewWindow> {
        let mut windows = app.webview_windows();
        let mut out = Vec::with_capacity(windows.len());
        for label in lock(&self.order).iter() {
            if let Some(window) = windows.remove(label) {
                out.push(window);
            }
        }
        let mut rest: Vec<_> = windows.into_iter().collect();
        rest.sort_by(|a, b| a.0.cmp(&b.0));
        out.extend(rest.into_iter().map(|(_, window)| window));
        out
    }

    /// The window under a screen point (logical pixels) and whether the point
    /// is on its title or tab bar.
    fn hit(&self, app: &AppHandle, x: f64, y: f64) -> Option<(String, bool)> {
        for window in self.ordered(app) {
            if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
                continue;
            }
            let (Ok(scale), Ok(position), Ok(size), Ok(inner)) = (
                window.scale_factor(),
                window.outer_position(),
                window.outer_size(),
                window.inner_position(),
            ) else {
                continue;
            };
            let position: LogicalPosition<f64> = position.to_logical(scale);
            let size: LogicalSize<f64> = size.to_logical(scale);
            let inside = x >= position.x
                && x < position.x + size.width
                && y >= position.y
                && y < position.y + size.height;
            if inside {
                let inner: LogicalPosition<f64> = inner.to_logical(scale);
                return Some((window.label().to_string(), y < inner.y + STRIP_HEIGHT));
            }
        }
        None
    }
}

/// Wire this into the builder: focus order, and cleaning up after a window.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let Some(state) = window.try_state::<AppState>() else {
        return;
    };
    match event {
        WindowEvent::Focused(true) => state.windows.focused(window.label()),
        // On macOS closing the last window leaves the app running, as Mac
        // apps do: the window is only hidden, so its sessions stay open, and
        // clicking the Dock icon brings it back. ⌘Q quits.
        #[cfg(target_os = "macos")]
        WindowEvent::CloseRequested { api, .. } => {
            if window.app_handle().webview_windows().len() == 1 {
                api.prevent_close();
                // A full-screen window cannot be hidden cleanly.
                if window.is_fullscreen().unwrap_or(false) {
                    let _ = window.set_fullscreen(false);
                }
                let _ = window.hide();
            }
        }
        WindowEvent::Destroyed => {
            state.windows.forget(window.label());
            // Nobody is left to show these sessions (or to close them).
            for id in state.router.owned_by(window.label()) {
                state.sessions.close(id);
            }
        }
        _ => {}
    }
}

// ----- sessions between windows -----

#[tauri::command(rename_all = "snake_case")]
pub fn session_detach(app: AppHandle, state: State<'_, AppState>, session_id: Uuid) -> bool {
    let Some(generation) = state.router.detach(session_id) else {
        return false;
    };
    std::thread::spawn(move || {
        std::thread::sleep(ADOPT_TIMEOUT);
        let state = app.state::<AppState>();
        if state.router.expire(session_id, generation) {
            state.sessions.close(session_id);
        }
    });
    true
}

#[tauri::command(rename_all = "snake_case")]
pub fn session_attach(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: Uuid,
    on_event: Channel<Wire>,
) -> Result<(), String> {
    state.router.attach(session_id, window.label(), on_event)
}

// ----- windows -----

#[derive(Serialize)]
pub struct WindowInfo {
    label: String,
    title: String,
    current: bool,
}

#[derive(Deserialize)]
pub struct ScreenPoint {
    x: f64,
    y: f64,
}

#[derive(Serialize)]
pub struct WindowHit {
    label: String,
    current: bool,
    /// The point is on the window's title or tab bar.
    strip: bool,
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_list(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Vec<WindowInfo> {
    state
        .windows
        .ordered(&app)
        .into_iter()
        .map(|w| WindowInfo {
            label: w.label().to_string(),
            title: w.title().unwrap_or_default(),
            current: w.label() == window.label(),
        })
        .collect()
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_set_title(window: WebviewWindow, title: String) {
    let _ = window.set_title(&title);
}

/// Opens another window; with `tab`, the new window starts showing it.
/// `at` is where the pointer let go of the tab, in logical screen pixels.
// Async: building a window from a synchronous command can deadlock.
#[tauri::command(rename_all = "snake_case")]
pub async fn window_open(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    tab: Option<serde_json::Value>,
    at: Option<ScreenPoint>,
) -> Result<(), String> {
    let failed = |e: tauri::Error| format!("No se pudo abrir la ventana: {e}");
    let scale = window.scale_factor().map_err(failed)?;
    let size: LogicalSize<f64> = window.inner_size().map_err(failed)?.to_logical(scale);
    let position = match at {
        // The tab lands under the pointer: past the title bar and, in a wide
        // window, past the sidebar.
        Some(point) => {
            let tab_x = if size.width > 760.0 { 450.0 } else { 220.0 };
            LogicalPosition::new(point.x - tab_x, (point.y - 46.0).max(0.0))
        }
        None => {
            let origin: LogicalPosition<f64> =
                window.outer_position().map_err(failed)?.to_logical(scale);
            LogicalPosition::new(origin.x + 28.0, origin.y + 28.0)
        }
    };

    let label = format!(
        "w{}",
        state.windows.next.fetch_add(1, Ordering::Relaxed) + 1
    );
    if let Some(tab) = tab {
        lock(&state.windows.pending).insert(label.clone(), tab);
    }
    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::default())
        .title("SSHPro")
        .inner_size(size.width, size.height)
        .position(position.x, position.y)
        .background_color(BACKGROUND)
        .visible(false)
        .build();
    if let Err(e) = built {
        lock(&state.windows.pending).remove(&label);
        return Err(failed(e));
    }
    show_when_ready(&app, &label);
    Ok(())
}

/// The tab this window was opened for, once.
#[tauri::command(rename_all = "snake_case")]
pub fn window_take_tab(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Option<serde_json::Value> {
    lock(&state.windows.pending).remove(window.label())
}

/// Hands a tab to another window, which receives it as `tab_incoming`.
#[tauri::command(rename_all = "snake_case")]
pub fn window_send_tab(
    app: AppHandle,
    label: String,
    tab: serde_json::Value,
) -> Result<(), String> {
    let target = app
        .get_webview_window(&label)
        .ok_or("Esa ventana ya no está abierta.")?;
    app.emit_to(label.as_str(), "tab_incoming", tab)
        .map_err(|e| format!("No se pudo mover la pestaña: {e}"))?;
    #[cfg(desktop)]
    let _ = target.unminimize();
    let _ = target.set_focus();
    Ok(())
}

/// Windows start hidden and appear once their page has painted
/// (`window_ready`), so that nobody sees an empty white window. This is the
/// safety net for a page that never gets that far.
pub fn show_when_ready(app: &AppHandle, label: &str) {
    let app = app.clone();
    let label = label.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(SHOW_TIMEOUT);
        if let Some(window) = app.get_webview_window(&label) {
            if !window.is_visible().unwrap_or(true) {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    });
}

/// Brings back the window hidden by closing it (macOS). Returns whether
/// there was one.
#[cfg(target_os = "macos")]
pub fn show_hidden(app: &AppHandle) -> bool {
    let mut shown = false;
    for window in app.webview_windows().into_values() {
        if !window.is_visible().unwrap_or(true) {
            let _ = window.show();
            let _ = window.set_focus();
            shown = true;
        }
    }
    shown
}

/// The page has painted: show its window.
#[tauri::command(rename_all = "snake_case")]
pub fn window_ready(window: WebviewWindow) {
    if !window.is_visible().unwrap_or(true) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn window_close(window: WebviewWindow) {
    let _ = window.close();
}

/// Follows a tab dragged out of its bar: says which window is under the
/// pointer and tells the windows (`tab_drag_target`) which one would take it.
/// `done` ends the drag.
#[tauri::command(rename_all = "snake_case")]
pub fn tab_drag(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    x: f64,
    y: f64,
    done: bool,
) -> Option<WindowHit> {
    let hit = state
        .windows
        .hit(&app, x, y)
        .map(|(label, strip)| WindowHit {
            current: label == window.label(),
            label,
            strip,
        });
    let target = match &hit {
        Some(hit) if !done && !hit.current && hit.strip => Some(hit.label.clone()),
        _ => None,
    };
    let mut last = lock(&state.windows.drag_target);
    if *last != target {
        *last = target.clone();
        let _ = app.emit("tab_drag_target", target);
    }
    hit
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::InvokeResponseBody;

    type Seen = Arc<Mutex<Vec<String>>>;

    /// A channel that records the `type` (and data) of what it is sent.
    fn recorder() -> (Channel<Wire>, Seen) {
        let seen = Seen::default();
        let sink = seen.clone();
        let channel = Channel::new(move |body| {
            let InvokeResponseBody::Json(json) = body else {
                panic!("session events are JSON");
            };
            let value: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");
            let kind = value["type"].as_str().unwrap_or_default();
            let data = value["data"].as_str().unwrap_or_default();
            lock(&sink).push(format!("{kind}{data}"));
            Ok(())
        });
        (channel, seen)
    }

    fn data(text: &str) -> SessionEvent {
        SessionEvent::Data { data: text.into() }
    }

    fn closed() -> SessionEvent {
        SessionEvent::Closed {
            reason: None,
            exit_status: None,
        }
    }

    fn open(router: &Arc<Router>, channel: Channel<Wire>) -> (Uuid, Emit) {
        let slot = Arc::new(Mutex::new(None));
        let id = router
            .open("main", channel, |emit| {
                *lock(&slot) = Some(emit);
                Ok(Uuid::now_v7())
            })
            .expect("opens");
        let emit = lock(&slot).take().expect("emit");
        (id, emit)
    }

    #[test]
    fn a_session_moves_to_another_window_without_losing_events() {
        let router = Arc::new(Router::default());
        let (first, first_seen) = recorder();
        let (id, emit) = open(&router, first);

        emit(data("1"));
        assert_eq!(router.owned_by("main"), vec![id]);
        let generation = router.detach(id).expect("live session");
        emit(data("2"));
        emit(data("3"));
        assert_eq!(*lock(&first_seen), ["data1", "detached"]);
        assert!(router.owned_by("main").is_empty());
        assert!(router.detach(id).is_none(), "already in transit");

        let (second, second_seen) = recorder();
        router.attach(id, "w1", second).expect("attaches");
        emit(data("4"));
        assert_eq!(*lock(&second_seen), ["data2", "data3", "data4"]);
        assert_eq!(router.owned_by("w1"), vec![id]);
        assert!(!router.expire(id, generation), "taken in time");

        emit(closed());
        assert_eq!(
            lock(&second_seen).last().map(String::as_str),
            Some("closed")
        );
        assert!(router.route(id).is_none(), "forgotten once closed");
    }

    #[test]
    fn a_session_that_ends_in_transit_tells_whoever_takes_it() {
        let router = Arc::new(Router::default());
        let (first, _) = recorder();
        let (id, emit) = open(&router, first);
        router.detach(id).expect("live session");
        emit(data("fin"));
        emit(closed());

        let (second, seen) = recorder();
        router.attach(id, "w1", second).expect("still known");
        assert_eq!(*lock(&seen), ["datafin", "closed"]);
        assert!(router.route(id).is_none());
        let (third, _) = recorder();
        assert!(router.attach(id, "w2", third).is_err());
    }

    #[test]
    fn a_session_nobody_takes_expires() {
        let router = Arc::new(Router::default());
        let (first, _) = recorder();
        let (id, _emit) = open(&router, first);
        let generation = router.detach(id).expect("live session");
        assert!(
            !router.expire(id, generation + 1),
            "another detach's timeout"
        );
        assert!(router.expire(id, generation));
        assert!(router.route(id).is_none());
    }
}
