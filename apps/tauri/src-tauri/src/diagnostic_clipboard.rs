use std::fs;
use std::io::{self, Write};
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr;
use std::thread;
use std::time::Duration;

use tauri::{Manager, WebviewWindow};
use windows_sys::Win32::{
    Foundation::{GlobalFree, HWND},
    System::{
        DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
        Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        Ole::CF_HDROP,
    },
    UI::Shell::DROPFILES,
};

const FILE_PREFIX: &str = "GameShare-diagnostics-";
const RETENTION: Duration = Duration::from_secs(24 * 60 * 60);

#[tauri::command]
pub async fn copy_diagnostic_file(
    window: WebviewWindow,
    report: String,
    timestamp: String,
) -> Result<(), String> {
    super::require_main(&window)?;
    let pattern = b"0000-00-00_00-00-00";
    if timestamp.len() != pattern.len()
        || !timestamp.bytes().zip(pattern).all(|(actual, &expected)| {
            if expected == b'0' {
                actual.is_ascii_digit()
            } else {
                actual == expected
            }
        })
    {
        return Err("诊断报告时间格式无效".into());
    }
    let cache = window
        .app_handle()
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("clipboard-reports");
    tauri::async_runtime::spawn_blocking(move || {
        let hwnd = window.hwnd().map_err(|error| error.to_string())?.0;
        copy_report(&cache, hwnd, &report, &timestamp).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn copy_report(cache: &Path, hwnd: HWND, report: &str, timestamp: &str) -> io::Result<()> {
    fs::create_dir_all(cache)?;
    let stem = format!("{FILE_PREFIX}{timestamp}");
    let mut path = cache.join(format!("{stem}.txt"));
    let mut sequence = 2;
    let mut file = loop {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => break file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                path = cache.join(format!("{stem}-{sequence}.txt"));
                sequence += 1;
            }
            Err(error) => return Err(error),
        }
    };
    let written = file.write_all(report.as_bytes());
    drop(file);
    if let Err(error) = written.and_then(|()| write_file_drop(hwnd, &path)) {
        let _ = fs::remove_file(path);
        return Err(error);
    }

    if let Ok(entries) = fs::read_dir(cache) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(FILE_PREFIX)
                && name.ends_with(".txt")
                && entry
                    .metadata()
                    .and_then(|metadata| metadata.modified())
                    .ok()
                    .and_then(|modified| modified.elapsed().ok())
                    .is_some_and(|age| age >= RETENTION)
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

fn write_file_drop(hwnd: HWND, path: &Path) -> io::Result<()> {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0, 0]).collect();
    let header_size = size_of::<DROPFILES>();
    let header = DROPFILES {
        pFiles: header_size as u32,
        fWide: 1,
        ..Default::default()
    };

    unsafe {
        let memory = GlobalAlloc(
            GMEM_MOVEABLE,
            header_size + std::mem::size_of_val(path.as_slice()),
        );
        if memory.is_null() {
            return Err(io::Error::last_os_error());
        }
        let buffer = GlobalLock(memory).cast::<u8>();
        if buffer.is_null() {
            let error = io::Error::last_os_error();
            GlobalFree(memory);
            return Err(error);
        }
        buffer.cast::<DROPFILES>().write(header);
        ptr::copy_nonoverlapping(path.as_ptr(), buffer.add(header_size).cast(), path.len());
        GlobalUnlock(memory);

        // Clipboard managers can hold the clipboard briefly while a copy is in progress.
        for attempt in 0..5 {
            if OpenClipboard(hwnd) != 0 {
                let result = if EmptyClipboard() == 0
                    || SetClipboardData(u32::from(CF_HDROP), memory).is_null()
                {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                };
                CloseClipboard();
                if result.is_err() {
                    GlobalFree(memory);
                }
                return result;
            }
            if attempt < 4 {
                thread::sleep(Duration::from_millis(20));
            }
        }
        let error = io::Error::last_os_error();
        GlobalFree(memory);
        Err(error)
    }
}
