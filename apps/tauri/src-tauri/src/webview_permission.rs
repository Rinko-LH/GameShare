use tauri::WebviewWindow;
use tokio::sync::oneshot;
use webview2_com::{Microsoft::Web::WebView2::Win32::*, SetPermissionStateCompletedHandler};
use windows_core::{Interface, HSTRING};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_YESNO,
};

#[tauri::command]
pub async fn set_microphone_permission(
    window: WebviewWindow,
    allow: bool,
    english: bool,
    for_device_selection: Option<bool>,
) -> Result<bool, String> {
    super::require_main(&window)?;
    let url = window.url().map_err(|error| error.to_string())?;
    if !super::local_page(&url) {
        return Err("无效的 GameShare 页面".into());
    }
    let origin = HSTRING::from(url.origin().ascii_serialization());
    let owner = window.hwnd().map_err(|error| error.to_string())?.0 as usize;
    let (started, result) = oneshot::channel();
    window
        .with_webview(move |view| {
            let start = || -> windows_core::Result<_> {
                let webview = unsafe { view.controller().CoreWebView2()? };
                let profile = unsafe { webview.cast::<ICoreWebView2_13>()?.Profile()? }
                    .cast::<ICoreWebView2Profile4>()?;
                let state = if allow {
                    let (title, message) = match (english, for_device_selection.unwrap_or(false)) {
                        (true, true) => (
                            "GameShare microphone permission",
                            "Allow GameShare to list your audio devices? WebView2 requires microphone permission to show microphones and speakers. This leaves your microphone off if it is currently off.",
                        ),
                        (false, true) => (
                            "GameShare 麦克风权限",
                            "允许 GameShare 显示音频设备列表吗？WebView2 需要麦克风权限才能显示麦克风和扬声器。若麦克风目前关闭，授权后仍保持关闭。",
                        ),
                        (true, false) => (
                            "GameShare microphone permission",
                            "Allow GameShare to access your microphone? WebView2 needs this permission to look for the selected network interface. Granting permission leaves your microphone off.",
                        ),
                        (false, false) => (
                            "GameShare 麦克风权限",
                            "允许 GameShare 访问麦克风吗？WebView2 需要此权限来查找所选网卡。授权时麦克风保持关闭，不会采集或发送声音。",
                        ),
                    };
                    let title = HSTRING::from(title);
                    let message = HSTRING::from(message);
                    let choice = unsafe {
                        MessageBoxW(
                            owner as _,
                            message.as_ptr(),
                            title.as_ptr(),
                            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2,
                        )
                    };
                    if choice != IDYES {
                        return Ok(None);
                    }
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW
                } else {
                    COREWEBVIEW2_PERMISSION_STATE_DEFAULT
                };
                let (finished, completion) = oneshot::channel();
                let handler = SetPermissionStateCompletedHandler::create(Box::new(move |status| {
                    let _ = finished.send(status.map_err(|error| error.to_string()));
                    Ok(())
                }));
                unsafe {
                    profile.SetPermissionState(
                        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                        &origin,
                        state,
                        &handler,
                    )?;
                }
                Ok(Some(completion))
            };
            let _ = started.send(start().map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;

    let Some(completion) = result.await.map_err(|error| error.to_string())?? else {
        return Ok(false);
    };
    completion.await.map_err(|error| error.to_string())??;
    Ok(true)
}
