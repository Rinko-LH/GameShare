fn main() {
    println!("cargo:rerun-if-changed=src/process_audio.cpp");
    cc::Build::new()
        .cpp(true)
        .file("src/process_audio.cpp")
        .compile("process_audio");
    println!("cargo:rustc-link-lib=mmdevapi");
    println!("cargo:rustc-link-lib=ole32");
    println!("cargo:rerun-if-changed=src/window_capture.cpp");
    println!("cargo:rerun-if-changed=src/desktop_duplication.h");
    cc::Build::new()
        .cpp(true)
        .flag_if_supported("/std:c++20")
        .flag_if_supported("/EHsc")
        .define("NOMINMAX", None)
        .define("WIN32_LEAN_AND_MEAN", None)
        .file("src/window_capture.cpp")
        .compile("window_capture");
    println!("cargo:rustc-link-lib=d3d11");
    println!("cargo:rustc-link-lib=dxgi");
    println!("cargo:rustc-link-lib=gdi32");
    println!("cargo:rustc-link-lib=windowsapp");
    tauri_build::build();
}
