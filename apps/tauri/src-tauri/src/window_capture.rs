use std::{
    collections::HashMap,
    ffi::c_void,
    mem::size_of,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use tauri::{Manager, State, WebviewWindow};
use tokio::sync::oneshot;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment12, ICoreWebView2_17, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
};
use windows_core::{Interface, PCWSTR};
use windows_sys::Win32::{
    Devices::Display::{
        DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
        DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
        DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO,
        DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TARGET_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
    },
    Foundation::{ERROR_INSUFFICIENT_BUFFER, HWND, LPARAM, RECT},
    Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW},
    System::Memory::{MapViewOfFile, UnmapViewOfFile, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS},
    UI::WindowsAndMessaging::{
        EnumWindows, GetAncestor, GetWindow, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, GA_ROOT, GW_OWNER,
    },
};

const FRAME_CAPACITY: usize = 3840 * 2160 * 4;

extern "C" {
    fn gs_wgc_open(
        target: *mut c_void,
        capture_monitor: i32,
        preview: i32,
        capacity: usize,
        handle: *mut *mut c_void,
        uses_dxgi: *mut i32,
    ) -> i32;
    fn gs_wgc_read(
        handle: *mut c_void,
        output: *mut u8,
        capacity: usize,
        fps: u32,
        width: *mut i32,
        height: *mut i32,
        timestamp: *mut i64,
    ) -> i32;
    fn gs_wgc_cancel(handle: *mut c_void);
    fn gs_wgc_close(handle: *mut c_void);
    fn gs_capture_window_icon(window: HWND, rgba: *mut u8) -> i32;
}

#[derive(Serialize)]
pub struct CaptureWindow {
    handle: String,
    pid: u32,
    title: String,
    icon: Option<String>,
}

fn window_info(window: HWND) -> Option<CaptureWindow> {
    unsafe {
        if window.is_null()
            || IsWindowVisible(window) == 0
            || IsIconic(window) != 0
            || GetAncestor(window, GA_ROOT) != window
            || !GetWindow(window, GW_OWNER).is_null()
        {
            return None;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(window, &mut pid);
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        let mut title = [0u16; 512];
        let len = GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32);
        let title = String::from_utf16_lossy(&title[..len as usize]);
        if title.trim().is_empty() {
            return None;
        }
        Some(CaptureWindow {
            handle: (window as usize).to_string(),
            pid,
            title,
            icon: None,
        })
    }
}

fn png_data_url(
    pixels: &[u8],
    width: u32,
    height: u32,
    color: png::ColorType,
) -> Result<String, String> {
    let mut encoded = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut encoded, width, height);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(pixels))
            .map_err(|error| error.to_string())?;
    }
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(encoded)
    ))
}

#[tauri::command]
pub async fn list_capture_windows(window: WebviewWindow) -> Result<Vec<CaptureWindow>, String> {
    super::require_main(&window)?;
    unsafe extern "system" fn collect(window: HWND, data: LPARAM) -> i32 {
        if let Some(info) = window_info(window) {
            (&mut *(data as *mut Vec<CaptureWindow>)).push(info);
        }
        1
    }
    tauri::async_runtime::spawn_blocking(|| {
        let mut windows = Vec::<CaptureWindow>::new();
        unsafe {
            EnumWindows(
                Some(collect),
                &mut windows as *mut Vec<CaptureWindow> as LPARAM,
            )
        };
        windows.sort_by(|a, b| a.title.cmp(&b.title));
        for window in &mut windows {
            if let Ok(handle) = window.handle.parse::<usize>() {
                let mut pixels = [0u8; 32 * 32 * 4];
                if unsafe { gs_capture_window_icon(handle as HWND, pixels.as_mut_ptr()) } != 0 {
                    window.icon = png_data_url(&pixels, 32, 32, png::ColorType::Rgba).ok();
                }
            }
        }
        windows
    })
    .await
    .map_err(|error| error.to_string())
}

#[derive(Serialize)]
pub struct CaptureMonitor {
    handle: String,
    title: String,
    detail: String,
}

fn display_name(value: &[u16]) -> String {
    let end = value.iter().position(|&ch| ch == 0).unwrap_or(value.len());
    String::from_utf16_lossy(&value[..end])
}

fn active_monitor_names() -> HashMap<String, String> {
    // Display changes can invalidate the buffer sizes between the two calls.
    for _ in 0..3 {
        let (mut path_count, mut mode_count) = (0, 0);
        if unsafe {
            GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
        } != 0
        {
            break;
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
        let status = unsafe {
            QueryDisplayConfig(
                QDC_ONLY_ACTIVE_PATHS,
                &mut path_count,
                paths.as_mut_ptr(),
                &mut mode_count,
                modes.as_mut_ptr(),
                std::ptr::null_mut(),
            )
        };
        if status as u32 == ERROR_INSUFFICIENT_BUFFER {
            continue;
        }
        if status != 0 {
            break;
        }
        paths.truncate(path_count as usize);
        let mut names = HashMap::new();
        for path in paths {
            let mut source = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                    size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                    adapterId: path.sourceInfo.adapterId,
                    id: path.sourceInfo.id,
                },
                ..Default::default()
            };
            let mut target = DISPLAYCONFIG_TARGET_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
                    size: size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32,
                    adapterId: path.targetInfo.adapterId,
                    id: path.targetInfo.id,
                },
                ..Default::default()
            };
            if unsafe { DisplayConfigGetDeviceInfo(std::ptr::addr_of_mut!(source).cast()) } != 0
                || unsafe { DisplayConfigGetDeviceInfo(std::ptr::addr_of_mut!(target).cast()) } != 0
            {
                continue;
            }
            let friendly_name = display_name(&target.monitorFriendlyDeviceName);
            if !friendly_name.trim().is_empty() {
                let device = display_name(&source.viewGdiDeviceName);
                names
                    .entry(device.trim_start_matches(r"\\.\").to_ascii_uppercase())
                    .or_insert_with(|| friendly_name.trim().to_owned());
            }
        }
        return names;
    }
    HashMap::new()
}

fn monitor_info(monitor: HMONITOR) -> Option<CaptureMonitor> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if monitor.is_null() || unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) } == 0 {
        return None;
    }
    let rect = info.monitorInfo.rcMonitor;
    let name = display_name(&info.szDevice);
    Some(CaptureMonitor {
        handle: (monitor as usize).to_string(),
        title: name.trim_start_matches(r"\\.\").to_owned(),
        detail: format!("{}×{}", rect.right - rect.left, rect.bottom - rect.top),
    })
}

#[tauri::command]
pub fn list_capture_monitors(window: WebviewWindow) -> Result<Vec<CaptureMonitor>, String> {
    super::require_main(&window)?;
    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _dc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> i32 {
        if let Some(info) = monitor_info(monitor) {
            (&mut *(data as *mut Vec<CaptureMonitor>)).push(info);
        }
        1
    }
    let mut monitors = Vec::<CaptureMonitor>::new();
    if unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(collect),
            &mut monitors as *mut Vec<CaptureMonitor> as LPARAM,
        )
    } == 0
    {
        return Err("无法枚举系统显示器".into());
    }
    monitors.sort_by(|a, b| a.title.cmp(&b.title));
    if !monitors.is_empty() {
        let names = active_monitor_names();
        for monitor in &mut monitors {
            if let Some(name) = names.get(&monitor.title.to_ascii_uppercase()) {
                monitor.detail = format!("{} · {}", monitor.title, monitor.detail);
                monitor.title.clone_from(name);
            }
        }
    }
    Ok(monitors)
}

struct SharedMapping(usize);

impl Drop for SharedMapping {
    fn drop(&mut self) {
        unsafe {
            UnmapViewOfFile(MEMORY_MAPPED_VIEW_ADDRESS {
                Value: self.0 as *mut c_void,
            })
        };
    }
}

struct Wgc(usize);

impl Drop for Wgc {
    fn drop(&mut self) {
        unsafe { gs_wgc_close(self.0 as *mut c_void) };
    }
}

struct Capture {
    wgc: Wgc,
    mapping: SharedMapping,
    reading: Mutex<()>,
}

#[derive(Default)]
pub struct WindowCapture {
    captures: Mutex<HashMap<String, Arc<Capture>>>,
    preview: Mutex<()>,
    generation: AtomicU64,
}

impl WindowCapture {
    pub fn reset(&self) {
        let captures = {
            let mut captures = self.captures.lock().unwrap();
            self.generation.fetch_add(1, Ordering::Relaxed);
            std::mem::take(&mut *captures)
        };
        for capture in captures.into_values() {
            unsafe { gs_wgc_cancel(capture.wgc.0 as *mut c_void) };
            tauri::async_runtime::spawn_blocking(move || drop(capture));
        }
    }
}

#[derive(Serialize)]
pub struct CaptureStart {
    title: String,
    backend: &'static str,
}

fn open_capture(
    handle: &str,
    pid: Option<u32>,
    preview: bool,
) -> Result<(Wgc, CaptureStart), String> {
    let target = handle.parse::<usize>().map_err(|_| "无效的采集源")?;
    let title = match pid {
        Some(pid) => {
            window_info(target as HWND)
                .filter(|source| source.pid == pid)
                .ok_or("所选窗口已关闭或已最小化")?
                .title
        }
        None => {
            let monitor = monitor_info(target as HMONITOR).ok_or("所选显示器已断开")?;
            format!("{} · {}", monitor.title, monitor.detail)
        }
    };
    let mut capture = std::ptr::null_mut();
    let mut uses_dxgi = 0;
    let result = unsafe {
        gs_wgc_open(
            target as *mut c_void,
            i32::from(pid.is_none()),
            i32::from(preview),
            FRAME_CAPACITY,
            &mut capture,
            &mut uses_dxgi,
        )
    };
    if result != 0 {
        return Err(format!("无法原生采集所选画面 (0x{:08X})", result as u32));
    }
    let backend = if uses_dxgi != 0 { "DXGI" } else { "WGC" };
    Ok((Wgc(capture as usize), CaptureStart { title, backend }))
}

#[tauri::command]
pub async fn preview_capture_source(
    window: WebviewWindow,
    handle: String,
    pid: Option<u32>,
) -> Result<String, String> {
    super::require_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<WindowCapture>();
        let _preview = state
            .preview
            .try_lock()
            .map_err(|_| "正在生成另一个来源的预览")?;
        let (capture, _) = open_capture(&handle, pid, true)?;
        let mut source = vec![0; FRAME_CAPACITY];
        let (mut width, mut height, mut timestamp) = (0, 0, 0);
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let status = unsafe {
                gs_wgc_read(
                    capture.0 as *mut c_void,
                    source.as_mut_ptr(),
                    source.len(),
                    30,
                    &mut width,
                    &mut height,
                    &mut timestamp,
                )
            };
            match status {
                1 => break,
                0 if Instant::now() < deadline => continue,
                _ => return Err("无法生成所选来源的预览".into()),
            }
        }
        drop(capture);
        let (width, height) = (width as usize, height as usize);
        let scale = (480.0 / width as f64).min(300.0 / height as f64).min(1.0);
        let preview_width = ((width as f64 * scale).round() as usize).max(1);
        let preview_height = ((height as f64 * scale).round() as usize).max(1);
        let mut preview = Vec::with_capacity(preview_width * preview_height * 3);
        for y in 0..preview_height {
            let row = y * height / preview_height * width;
            for x in 0..preview_width {
                let index = (row + x * width / preview_width) * 4;
                preview.extend([source[index + 2], source[index + 1], source[index]]);
            }
        }
        png_data_url(
            &preview,
            preview_width as u32,
            preview_height as u32,
            png::ColorType::Rgb,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn start_window_capture(
    window: WebviewWindow,
    id: String,
    handle: String,
    pid: Option<u32>,
) -> Result<CaptureStart, String> {
    super::require_main(&window)?;
    let url = window.url().map_err(|error| error.to_string())?;
    if !super::local_page(&url) {
        return Err("无效的 GameShare 页面".into());
    }
    let generation = window
        .state::<WindowCapture>()
        .generation
        .load(Ordering::Relaxed);
    if id.len() != 36
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("无效的原生采集会话".into());
    }
    let (capture, start) =
        tauri::async_runtime::spawn_blocking(move || open_capture(&handle, pid, false))
            .await
            .map_err(|error| error.to_string())??;

    let (send, receive) = oneshot::channel();
    let view_window = window.clone();
    window
        .with_webview(move |view| {
            let register = || -> Result<(), String> {
                let state = view_window.state::<WindowCapture>();
                let mut sessions = state.captures.lock().unwrap();
                if state.generation.load(Ordering::Relaxed) != generation {
                    return Err("原生采集页面已切换".into());
                }
                if sessions.contains_key(&id) || sessions.len() >= 2 {
                    return Err("已有原生采集正在启动".into());
                }
                let mapping = (|| -> windows_core::Result<SharedMapping> {
                    let environment = view.environment().cast::<ICoreWebView2Environment12>()?;
                    let webview =
                        unsafe { view.controller().CoreWebView2()? }.cast::<ICoreWebView2_17>()?;
                    let buffer = unsafe { environment.CreateSharedBuffer(FRAME_CAPACITY as u64)? };
                    let mut file = Default::default();
                    unsafe { buffer.FileMappingHandle(&mut file)? };
                    let address =
                        unsafe { MapViewOfFile(file.0, FILE_MAP_WRITE, 0, 0, FRAME_CAPACITY) };
                    if address.Value.is_null() {
                        return Err(windows_core::Error::from_thread());
                    }
                    let mapping = SharedMapping(address.Value as usize);
                    let data: Vec<u16> = serde_json::json!({"windowCaptureId": id})
                        .to_string()
                        .encode_utf16()
                        .chain([0])
                        .collect();
                    unsafe {
                        webview.PostSharedBufferToScript(
                            &buffer,
                            COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
                            PCWSTR(data.as_ptr()),
                        )?
                    };
                    Ok(mapping)
                })()
                .map_err(|error| format!("创建原生采集缓冲区失败：{error}"))?;
                sessions.insert(
                    id,
                    Arc::new(Capture {
                        wgc: capture,
                        mapping,
                        reading: Mutex::new(()),
                    }),
                );
                Ok(())
            };
            let _ = send.send(register());
        })
        .map_err(|error| error.to_string())?;

    receive.await.map_err(|error| error.to_string())??;
    Ok(start)
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Frame {
    Ready {
        width: i32,
        height: i32,
        timestamp: i64,
    },
    Waiting,
    Ended,
}

#[tauri::command]
pub async fn read_window_capture(
    window: WebviewWindow,
    id: String,
    fps: u32,
    state: State<'_, WindowCapture>,
) -> Result<Frame, String> {
    super::require_main(&window)?;
    let capture = state.captures.lock().unwrap().get(&id).cloned();
    let Some(capture) = capture else {
        return Ok(Frame::Ended);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _reading = capture
            .reading
            .try_lock()
            .map_err(|_| "重复读取原生采集帧")?;
        let (mut width, mut height, mut timestamp) = (0, 0, 0);
        match unsafe {
            gs_wgc_read(
                capture.wgc.0 as *mut c_void,
                capture.mapping.0 as *mut u8,
                FRAME_CAPACITY,
                fps.clamp(1, 120),
                &mut width,
                &mut height,
                &mut timestamp,
            )
        } {
            0 => Ok(Frame::Waiting),
            1 => Ok(Frame::Ready {
                width,
                height,
                timestamp,
            }),
            2 => Ok(Frame::Ended),
            3 => Err("画面超过原生采集缓冲区上限".into()),
            code => Err(format!("原生采集失败 (0x{:08X})", code as u32)),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn stop_window_capture(
    window: WebviewWindow,
    id: String,
    state: State<'_, WindowCapture>,
) -> Result<(), String> {
    super::require_main(&window)?;
    let capture = state.captures.lock().unwrap().remove(&id);
    if let Some(capture) = capture {
        unsafe { gs_wgc_cancel(capture.wgc.0 as *mut c_void) };
        tauri::async_runtime::spawn_blocking(move || drop(capture));
    }
    Ok(())
}
