#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod diagnostic_clipboard;
mod float_tile_position;
mod float_tile_size;
mod process_audio;
mod signaling;
mod tunnel;
mod voice;
mod webview_permission;
mod window_capture;

use serde_json::{json, Value};
use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;

pub(crate) fn local_page(url: &Url) -> bool {
    url.scheme() == "http"
        && (matches!((url.host_str(), url.port()), (Some("tauri.localhost"), None))
            || (tauri::is_dev() && url.host_str() == Some("127.0.0.1") && url.port() == Some(1420)))
}

fn open_link(url: Url) {
    if matches!(url.scheme(), "http" | "https") && !local_page(&url) {
        let target: Vec<u16> = url.as_str().encode_utf16().chain([0]).collect();
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            );
        }
    }
}

fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("只能由主窗口调用".into())
    }
}

fn tile_label(label: &str) -> bool {
    label
        .strip_prefix("tile-")
        .and_then(|id| id.parse::<u32>().ok())
        .is_some()
}

fn open_viewer_window(
    app: &AppHandle,
    url: Url,
    features: NewWindowFeatures,
) -> NewWindowResponse<tauri::Wry> {
    if !local_page(&url) {
        open_link(url);
        return NewWindowResponse::Deny;
    }
    let Some((label, title, slot)) = tile_request(&url) else {
        return NewWindowResponse::Deny;
    };
    let tile = WebviewWindowBuilder::new(app, label, WebviewUrl::External("about:blank".parse().unwrap()))
        .window_features(features)
        .on_navigation(local_page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .title(format!(
            "GameShare · {}",
            title.chars().take(48).collect::<String>()
        ))
        .inner_size(360.0, 225.0)
        .min_inner_size(float_tile_size::MIN_WIDTH, float_tile_size::MIN_HEIGHT)
        .decorations(false)
        .shadow(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .position(
            50.0 + 375.0 * (slot % 3) as f64,
            92.0 + 255.0 * (slot / 3) as f64,
        )
        .always_on_top(true)
        .focused(false)
        .minimizable(false)
        .skip_taskbar(true)
        .build();
    match tile {
        Ok(window) => {
            let tracked_window = window.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = float_tile_position::restore_and_track(&tracked_window, slot).await {
                    eprintln!("无法恢复或记录浮窗位置：{error}");
                }
            });
            NewWindowResponse::Create { window }
        }
        Err(error) => {
            eprintln!("无法创建浮窗：{error}");
            NewWindowResponse::Deny
        }
    }
}

fn tile_request(url: &Url) -> Option<(String, String, usize)> {
    if url.path() != "/index.html" || url.fragment().is_some() {
        return None;
    }
    let mut params = url.query_pairs();
    let (label_key, label) = params.next()?;
    let (title_key, title) = params.next()?;
    let (slot_key, slot) = params.next()?;
    let slot = slot.parse::<usize>().ok()?;
    (label_key == "floatTile" && title_key == "title" && slot_key == "slot"
        && tile_label(&label) && slot < 7 && params.next().is_none())
        .then(|| (label.into_owned(), title.into_owned(), slot))
}

#[tauri::command]
fn close_tile(window: WebviewWindow, label: String) -> Result<(), String> {
    require_main(&window)?;
    if !tile_label(&label) {
        return Err("无效的浮窗".into());
    }
    if let Some(tile) = window.app_handle().get_webview_window(&label) {
        tile.destroy().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn tile_signal(window: WebviewWindow, label: String, message: Value) -> Result<(), String> {
    if !tile_label(&label) {
        return Err("无效的浮窗".into());
    }
    let kind = message["kind"].as_str().unwrap_or("");
    let destination = match (window.label(), kind) {
        ("main", "peer" | "speaking") => label.as_str(),
        (sender, "ready" | "mute" | "mute-voice" | "toggle-picture" | "volume" | "playback-quality")
            if sender == label =>
        {
            "main"
        }
        _ => return Err("无效的浮窗消息方向".into()),
    };
    window
        .app_handle()
        .emit_to(
            destination,
            "tile-signal",
            json!({"label": label, "message": message}),
        )
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn control_window(window: WebviewWindow, action: &str) -> Result<(), String> {
    require_main(&window)?;
    match action {
        "minimize" => window.minimize(),
        "toggle-maximize" => {
            if window.is_maximized().map_err(|error| error.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "drag" => window.start_dragging(),
        "close" => window.close(),
        _ => return Err("无效的窗口操作".into()),
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn is_maximized(window: WebviewWindow) -> bool {
    window.label() == "main" && window.is_maximized().unwrap_or(false)
}

#[tauri::command]
fn app_info(window: WebviewWindow) -> Result<Value, String> {
    require_main(&window)?;
    let app = window.app_handle();
    let user_path = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "appVersion": app.package_info().version.to_string(),
        "platform": "win32", "arch": "x64", "userDataPath": user_path, "isDev": cfg!(debug_assertions)
    }))
}

fn main() {
    tauri::Builder::default()
        .manage(process_audio::ProcessAudio::default())
        .manage(window_capture::WindowCapture::default())
        .manage(signaling::Signaling::default())
        .manage(tunnel::Tunnel::default())
        .manage(voice::VoiceHotkey::default())
        .manage(float_tile_size::EnlargedTile::default())
        .setup(|app| {
            let window = &app.config().app.windows[0];
            let handle = app.handle().clone();
            WebviewWindowBuilder::from_config(app, window)?
                .on_navigation(local_page)
                .on_new_window(move |url, features| open_viewer_window(&handle, url, features))
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            close_tile,
            float_tile_size::set_tile_aspect_ratio,
            float_tile_size::toggle_tile_enlargement,
            tile_signal,
            control_window,
            is_maximized,
            app_info,
            diagnostic_clipboard::copy_diagnostic_file,
            webview_permission::set_microphone_permission,
            signaling::set_signaling,
            signaling::signaling_status,
            tunnel::tunnel_status,
            tunnel::set_tunnel,
            voice::configure_voice_hotkey,
            process_audio::list_audio_applications,
            process_audio::start_application_audio,
            process_audio::read_application_audio,
            process_audio::stop_application_audio,
            window_capture::list_capture_windows,
            window_capture::list_capture_monitors,
            window_capture::preview_capture_source,
            window_capture::start_window_capture,
            window_capture::read_window_capture,
            window_capture::stop_window_capture
        ])
        .on_page_load(|view, payload| {
            if view.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                view.state::<voice::VoiceHotkey>().reset();
                view.state::<process_audio::ProcessAudio>().reset();
                view.state::<window_capture::WindowCapture>().reset();
            }
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Destroyed if window.label() == "main" => {
                window.app_handle().exit(0)
            }
            tauri::WindowEvent::Destroyed if tile_label(window.label()) => {
                window.state::<float_tile_size::EnlargedTile>().forget(window.label());
                let _ = window
                    .app_handle()
                    .emit_to("main", "tile-closed", window.label());
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("无法启动 GameShare Tauri");
}
