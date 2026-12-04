use std::mem::size_of;
use std::ptr::null_mut;
use tauri::WebviewWindow;
use tokio::sync::oneshot;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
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
        let x = geometry.window.left.clamp(
            geometry.work.left,
            (geometry.work.right - width).max(geometry.work.left),
        );
        let y = geometry.window.top.clamp(
            geometry.work.top,
            (geometry.work.bottom - height).max(geometry.work.top),
        );
        if unsafe {
            SetWindowPos(
                hwnd,
                null_mut(),
                x,
                y,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
        } == 0
        {
            return Err("无法调整浮窗尺寸".into());
        }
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
