use std::{
    fs::{self, File},
    io,
    mem::size_of,
    path::{Path, PathBuf},
    ptr::null_mut,
};

use serde::{Deserialize, Serialize};
use tauri::{Manager, WebviewWindow};
use tempfile::NamedTempFile;
use tokio::sync::oneshot;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST},
    UI::{
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetWindowRect, IsIconic, IsZoomed, SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE,
            SWP_NOZORDER, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_NCDESTROY,
        },
    },
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Position {
    x: i32,
    y: i32,
}

struct Tracker {
    path: PathBuf,
    drag_start: Option<Position>,
    temporarily_enlarged: bool,
}

const SUBCLASS_ID: usize = 1;

// Called on the window's UI thread, alongside the position tracker.
pub fn set_temporarily_enlarged(hwnd: HWND, enlarged: bool) {
    let mut data = 0;
    if unsafe { GetWindowSubclass(hwnd, Some(on_window_message), SUBCLASS_ID, &mut data) } != 0 {
        let tracker = unsafe { &mut *(data as *mut Tracker) };
        tracker.temporarily_enlarged = enlarged;
        tracker.drag_start = None;
    }
}

pub async fn restore_and_track(tile: &WebviewWindow, slot: usize) -> Result<(), String> {
    let path = tile
        .app_handle()
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?
        .join("float-window-positions")
        .join(format!("{}.json", slot + 1));
    let saved = File::open(&path)
        .ok()
        .and_then(|file| serde_json::from_reader(file).ok());
    let window = tile.clone();
    let (done, result) = oneshot::channel();
    tile.run_on_main_thread(move || {
        let result = window
            .hwnd()
            .map_err(|error| error.to_string())
            .and_then(|hwnd| {
                let track = install_tracker(hwnd.0, path);
                let restore = saved.map_or(Ok(()), |position| restore_position(hwnd.0, position));
                track.and(restore).map_err(|error| error.to_string())
            });
        let _ = done.send(result);
    })
    .map_err(|error| error.to_string())?;
    result.await.map_err(|error| error.to_string())?
}

fn window_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    (unsafe { GetWindowRect(hwnd, &mut rect) } != 0).then_some(rect)
}

fn current_position(hwnd: HWND) -> Option<Position> {
    if unsafe { IsIconic(hwnd) != 0 || IsZoomed(hwnd) != 0 } {
        return None;
    }
    window_rect(hwnd).map(|rect| Position {
        x: rect.left,
        y: rect.top,
    })
}

fn restore_position(hwnd: HWND, position: Position) -> io::Result<()> {
    let rect = window_rect(hwnd).ok_or_else(io::Error::last_os_error)?;
    let point = POINT {
        x: position.x,
        y: position.y,
    };
    let mut monitor = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        let handle = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
        if GetMonitorInfoW(handle, &mut monitor) == 0 {
            return Err(io::Error::last_os_error());
        }
        let work = monitor.rcWork;
        let right = (work.right - (rect.right - rect.left)).max(work.left);
        let bottom = (work.bottom - (rect.bottom - rect.top)).max(work.top);
        if SetWindowPos(
            hwnd,
            null_mut(),
            point.x.clamp(work.left, right),
            point.y.clamp(work.top, bottom),
            0,
            0,
            SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn save_position(path: &Path, position: Position) -> io::Result<()> {
    let directory = path
        .parent()
        .expect("float position file has a parent directory");
    fs::create_dir_all(directory)?;
    let mut file = NamedTempFile::new_in(directory)?;
    serde_json::to_writer(file.as_file_mut(), &position)?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn install_tracker(hwnd: HWND, path: PathBuf) -> io::Result<()> {
    let state = Box::new(Tracker {
        path,
        drag_start: None,
        temporarily_enlarged: false,
    });
    let state = Box::into_raw(state);
    // The window's UI thread owns this pointer until WM_NCDESTROY.
    if unsafe { SetWindowSubclass(hwnd, Some(on_window_message), SUBCLASS_ID, state as usize) } == 0
    {
        unsafe { drop(Box::from_raw(state)) };
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

unsafe extern "system" fn on_window_message(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let state = data as *mut Tracker;
    match message {
        WM_ENTERSIZEMOVE if unsafe { !(*state).temporarily_enlarged } => {
            unsafe { (*state).drag_start = current_position(hwnd) };
        }
        WM_EXITSIZEMOVE => {
            let start = unsafe { (*state).drag_start.take() };
            if let (Some(start), Some(end)) = (start, current_position(hwnd)) {
                if start != end {
                    // Restoring a position or fitting a video never enters the user's drag loop.
                    if let Err(error) = save_position(unsafe { &(*state).path }, end) {
                        eprintln!("无法保存浮窗位置：{error}");
                    }
                }
            }
        }
        WM_NCDESTROY => unsafe {
            RemoveWindowSubclass(hwnd, Some(on_window_message), id);
            drop(Box::from_raw(state));
        },
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}
