use std::mem::size_of;
use std::ptr::null_mut;
use std::sync::Mutex;
use tauri::{Emitter, Manager, WebviewWindow};
use tokio::sync::oneshot;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTONULL,
    },
    UI::{
        HiDpi::GetDpiForWindow,
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetClientRect, GetWindowRect, IsIconic, IsZoomed, SetWindowPos, SWP_NOACTIVATE,
            SWP_NOZORDER, WMSZ_BOTTOM, WMSZ_BOTTOMLEFT, WMSZ_LEFT, WMSZ_RIGHT, WMSZ_TOP,
            WMSZ_TOPLEFT, WMSZ_TOPRIGHT, WM_NCDESTROY, WM_SIZING,
        },
    },
};

pub const MIN_WIDTH: f64 = 220.0;
pub const MIN_HEIGHT: f64 = 145.0;
const SUBCLASS_ID: usize = 1;

#[derive(Default)]
pub struct EnlargedTile(Mutex<Option<(String, RECT)>>);

impl EnlargedTile {
    pub fn forget(&self, label: &str) {
        let mut active = self.0.lock().unwrap();
        if active.as_ref().is_some_and(|(current, _)| current == label) {
            *active = None;
        }
    }
}

#[tauri::command]
pub async fn toggle_tile_enlargement(
    window: WebviewWindow,
    ratio: Option<f32>,
) -> Result<(), String> {
    if !super::tile_label(window.label()) || ratio.is_some_and(|r| !r.is_finite() || r <= 0.0) {
        return Err("无效的浮窗或画面比例".into());
    }
    let (done, result) = oneshot::channel();
    let tile = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = done.send(toggle_enlargement(&tile, ratio.map(f64::from)));
        })
        .map_err(|error| error.to_string())?;
    result.await.map_err(|error| error.to_string())?
}

fn toggle_enlargement(tile: &WebviewWindow, ratio: Option<f64>) -> Result<(), String> {
    let app = tile.app_handle();
    let state = app.state::<EnlargedTile>();
    let previous = state.0.lock().unwrap().take();
    if let Some((label, original)) = previous {
        if let Some(previous_tile) = app.get_webview_window(&label) {
            let restored = previous_tile
                .hwnd()
                .map_err(|error| error.to_string())
                .and_then(|hwnd| {
                    let original_point = POINT {
                        x: original.left,
                        y: original.top,
                    };
                    let result =
                        if unsafe { MonitorFromPoint(original_point, MONITOR_DEFAULTTONULL) }
                            .is_null()
                        {
                            let geometry = Geometry::read(hwnd.0).ok_or("无法读取浮窗尺寸")?;
                            set_window_bounds(hwnd.0, original, geometry.work)
                        } else {
                            move_resize_window(hwnd.0, original)
                        };
                    if result.is_ok() {
                        super::float_tile_position::set_temporarily_enlarged(hwnd.0, false);
                    }
                    result
                });
            if let Err(error) = restored {
                *state.0.lock().unwrap() = Some((label, original));
                return Err(error);
            }
            let _ = app.emit_to(&label, "tile-enlarged", false);
        }
        if label == tile.label() {
            return Ok(());
        }
    }

    let hwnd = tile.hwnd().map_err(|error| error.to_string())?.0;
    let geometry = Geometry::read(hwnd).ok_or("无法读取浮窗尺寸")?;
    let original = geometry.window;
    let work = geometry.work;
    let width = f64::from(work.right - work.left - geometry.frame_width).max(1.0);
    let height = f64::from(work.bottom - work.top - geometry.frame_height).max(1.0);
    let ratio = ratio.unwrap_or(16.0 / 9.0);
    // Use nearly the full work area and preserve the picture's shape, including portrait sources.
    let client_width = (width.min(height * ratio) * 0.9).round() as i32;
    let client_height = (height.min(width / ratio) * 0.9).round() as i32;
    let width = (client_width + geometry.frame_width).max(original.right - original.left);
    let height = (client_height + geometry.frame_height).max(original.bottom - original.top);
    let left = work.left + (work.right - work.left - width) / 2;
    let top = work.top + (work.bottom - work.top - height) / 2;
    set_window_bounds(
        hwnd,
        RECT {
            left,
            top,
            right: left + width,
            bottom: top + height,
        },
        work,
    )?;
    super::float_tile_position::set_temporarily_enlarged(hwnd, true);
    *state.0.lock().unwrap() = Some((tile.label().to_owned(), original));
    let _ = app.emit_to(tile.label(), "tile-enlarged", true);
    Ok(())
}

fn set_window_bounds(hwnd: HWND, rect: RECT, work: RECT) -> Result<(), String> {
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    let x = rect
        .left
        .clamp(work.left, (work.right - width).max(work.left));
    let y = rect
        .top
        .clamp(work.top, (work.bottom - height).max(work.top));
    move_resize_window(
        hwnd,
        RECT {
            left: x,
            top: y,
            right: x + width,
            bottom: y + height,
        },
    )
}

fn move_resize_window(hwnd: HWND, rect: RECT) -> Result<(), String> {
    if unsafe {
        SetWindowPos(
            hwnd,
            null_mut(),
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            SWP_NOACTIVATE | SWP_NOZORDER,
        )
    } == 0
    {
        return Err("无法调整浮窗尺寸".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn set_tile_aspect_ratio(
    window: WebviewWindow,
    ratio: Option<f32>,
) -> Result<(), String> {
    if !super::tile_label(window.label()) || ratio.is_some_and(|r| !r.is_finite() || r <= 0.0) {
        return Err("无效的浮窗或画面比例".into());
    }
    let (done, result) = oneshot::channel();
    let tile = window.clone();
    window
        .run_on_main_thread(move || {
            let result = tile
                .hwnd()
                .map_err(|error| error.to_string())
                .and_then(|hwnd| apply_ratio(hwnd.0, ratio));
            let _ = done.send(result);
        })
        .map_err(|error| error.to_string())?;
    result.await.map_err(|error| error.to_string())?
}

fn apply_ratio(hwnd: HWND, ratio: Option<f32>) -> Result<(), String> {
    // The ratio lives in the subclass's per-window reference data. Zero enables free resize.
    let ratio_bits = ratio.unwrap_or(0.0).to_bits() as usize;
    if unsafe { SetWindowSubclass(hwnd, Some(on_window_message), SUBCLASS_ID, ratio_bits) } == 0 {
        return Err("无法设置浮窗比例".into());
    }
    if let Some(ratio) = ratio {
        if unsafe { IsIconic(hwnd) != 0 || IsZoomed(hwnd) != 0 } {
            return Ok(());
        }
        let geometry = Geometry::read(hwnd).ok_or("无法读取浮窗尺寸")?;
        let (width, height) = geometry.fit(f64::from(ratio), geometry.window, WMSZ_RIGHT);
        let mut rect = geometry.window;
        rect.right = rect.left + width;
        rect.bottom = rect.top + height;
        set_window_bounds(hwnd, rect, geometry.work)?;
    }
    Ok(())
}

struct Geometry {
    window: RECT,
    work: RECT,
    frame_width: i32,
    frame_height: i32,
    scale: f64,
}

impl Geometry {
    fn read(hwnd: HWND) -> Option<Self> {
        let mut window = RECT::default();
        let mut client = RECT::default();
        let mut monitor = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        unsafe {
            if GetWindowRect(hwnd, &mut window) == 0
                || GetClientRect(hwnd, &mut client) == 0
                || GetMonitorInfoW(
                    MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
                    &mut monitor,
                ) == 0
            {
                return None;
            }
            Some(Self {
                window,
                work: monitor.rcWork,
                frame_width: window.right - window.left - client.right,
                frame_height: window.bottom - window.top - client.bottom,
                scale: f64::from(GetDpiForWindow(hwnd)) / 96.0,
            })
        }
    }

    fn fit(&self, ratio: f64, rect: RECT, edge: u32) -> (i32, i32) {
        let max_width = f64::from(self.work.right - self.work.left - self.frame_width).max(1.0);
        let max_height = f64::from(self.work.bottom - self.work.top - self.frame_height).max(1.0);
        let min_width = (MIN_WIDTH * self.scale).round().clamp(1.0, max_width);
        let min_height = (MIN_HEIGHT * self.scale).round().clamp(1.0, max_height);
        // Extreme source ratios may be wider or taller than the available work area at minimum size.
        let ratio = ratio.clamp(min_width / max_height, max_width / min_height);
        let width = f64::from(rect.right - rect.left - self.frame_width);
        let height = f64::from(rect.bottom - rect.top - self.frame_height);
        let width = match edge {
            WMSZ_TOP | WMSZ_BOTTOM => height * ratio,
            WMSZ_LEFT | WMSZ_RIGHT => width,
            _ => (width + height / ratio) / (1.0 + 1.0 / (ratio * ratio)),
        };
        let smallest = min_width.max(min_height * ratio);
        let largest = max_width.min(max_height * ratio);
        let width = width.max(smallest).min(largest);
        (
            width.round() as i32 + self.frame_width,
            (width / ratio).round() as i32 + self.frame_height,
        )
    }
}

unsafe extern "system" fn on_window_message(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    ratio_bits: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        unsafe { RemoveWindowSubclass(hwnd, Some(on_window_message), id) };
    }
    if message == WM_SIZING && ratio_bits != 0 && lparam != 0 {
        if let Some(geometry) = Geometry::read(hwnd) {
            // WM_SIZING supplies a writable screen-space rectangle. Keep the opposite edges fixed.
            let rect = unsafe { &mut *(lparam as *mut RECT) };
            let edge = wparam as u32;
            let ratio = f64::from(f32::from_bits(ratio_bits as u32));
            let (width, height) = geometry.fit(ratio, *rect, edge);
            if matches!(edge, WMSZ_LEFT | WMSZ_TOPLEFT | WMSZ_BOTTOMLEFT) {
                rect.left = rect.right - width;
            } else {
                rect.right = rect.left + width;
            }
            if matches!(edge, WMSZ_TOP | WMSZ_TOPLEFT | WMSZ_TOPRIGHT) {
                rect.top = rect.bottom - height;
            } else {
                rect.bottom = rect.top + height;
            }
            return 1;
        }
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}
