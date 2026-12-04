#include <windows.h>
#include <d3d11_4.h>
#include <roapi.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Security.Authorization.AppCapabilityAccess.h>

#include "desktop_duplication.h"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>

namespace {
using namespace std::chrono_literals;
using namespace winrt::Windows::Graphics::Capture;
using winrt::Windows::Graphics::SizeInt32;
using winrt::Windows::Graphics::DirectX::DirectXPixelFormat;
using winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
using Clock = std::chrono::steady_clock;

struct Apartment {
    Apartment() { winrt::init_apartment(); }
    ~Apartment() { winrt::uninit_apartment(); }
};

struct Frames {
    std::mutex mutex;
    std::condition_variable changed;
    Direct3D11CaptureFrame latest{nullptr};
    bool ended = false;

    void stop() noexcept {
        {
            std::scoped_lock lock(mutex);
            ended = true;
        }
        changed.notify_all();
    }
};

struct Capture {
    HWND window{};
    HMONITOR monitor{};
    DWORD pid{};
    std::unique_ptr<DesktopDuplication> dxgi;
    std::shared_ptr<Frames> frames = std::make_shared<Frames>();
    winrt::com_ptr<ID3D11Device> d3d;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<ID3D11Texture2D> staging;
    IDirect3DDevice device{nullptr};
    SizeInt32 size{};
    GraphicsCaptureItem item{nullptr};
    Direct3D11CaptureFramePool pool{nullptr};
    GraphicsCaptureSession session{nullptr};
    GraphicsCaptureItem::Closed_revoker closed;
    Direct3D11CaptureFramePool::FrameArrived_revoker arrived;
    Clock::time_point next_frame{};

    ~Capture() {
        frames->stop();
        arrived.revoke();
        closed.revoke();
        try {
            if (session) session.Close();
            if (pool) pool.Close();
        } catch (...) {
        }
    }

    void open(void* target, bool capture_monitor, bool preview, std::size_t capacity) {
        using winrt::Windows::Foundation::Metadata::ApiInformation;
        // Display thumbnails should not open a Windows border-permission prompt.
        if (capture_monitor && (preview || !ApiInformation::IsPropertyPresent(winrt::name_of<GraphicsCaptureSession>(), L"IsBorderRequired"))) {
            dxgi = std::make_unique<DesktopDuplication>(static_cast<HMONITOR>(target), preview);
            return;
        }
        if (!GraphicsCaptureSession::IsSupported()) winrt::throw_hresult(E_NOTIMPL);
        winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, d3d.put(), nullptr, context.put()));
        context.as<ID3D11Multithread>()->SetMultithreadProtected(TRUE);
        winrt::com_ptr<IInspectable> inspectable;
        winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(d3d.as<IDXGIDevice>().get(), inspectable.put()));
        device = inspectable.as<IDirect3DDevice>();
        const auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        if (capture_monitor) {
            monitor = static_cast<HMONITOR>(target);
            winrt::check_hresult(interop->CreateForMonitor(monitor, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item)));
        } else {
            window = static_cast<HWND>(target);
            if (!GetWindowThreadProcessId(window, &pid)) winrt::throw_hresult(E_INVALIDARG);
            winrt::check_hresult(interop->CreateForWindow(window, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item)));
        }
        size = item.Size();
        if (size.Width <= 0 || size.Height <= 0 || static_cast<std::size_t>(size.Width) * size.Height * 4 > capacity) {
            winrt::throw_hresult(E_INVALIDARG);
        }
        create_pool();
        closed = item.Closed(winrt::auto_revoke, [queue = frames](const auto&, const auto&) { queue->stop(); });
        session = pool.CreateCaptureSession(item);
        if (capture_monitor) {
            try {
                GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless).get();
                session.IsBorderRequired(false);
            } catch (const winrt::hresult_error&) {
                // The system border stays enabled when permission is unavailable.
            }
        }
        session.StartCapture();
    }

    void create_pool() {
        pool = Direct3D11CaptureFramePool::CreateFreeThreaded(device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 3, size);
        arrived = pool.FrameArrived(winrt::auto_revoke, [queue = frames](const auto& sender, const auto&) {
            try {
                std::scoped_lock lock(queue->mutex);
                if (queue->ended) return;
                while (auto frame = sender.TryGetNextFrame()) queue->latest = std::move(frame);
                queue->changed.notify_one();
            } catch (...) {
                queue->stop();
            }
        });
    }

    Direct3D11CaptureFrame next(std::uint32_t fps) {
        const auto deadline = Clock::now() + 500ms;
        const auto interval = std::chrono::nanoseconds(1'000'000'000 / fps);
        std::unique_lock lock(frames->mutex);
        while (!frames->ended) {
            const auto now = Clock::now();
            if (now >= next_frame && frames->latest) {
                next_frame = next_frame + interval > now ? next_frame + interval : now + interval;
                return std::exchange(frames->latest, nullptr);
            }
            if (now >= deadline) break;
            frames->changed.wait_until(lock, frames->latest ? std::min(deadline, next_frame) : deadline);
        }
        return nullptr;
    }

    int read(std::uint8_t* output, std::size_t capacity, std::uint32_t fps,
        std::int32_t& width, std::int32_t& height, std::int64_t& timestamp) {
        if (dxgi) {
            {
                std::scoped_lock lock(frames->mutex);
                if (frames->ended) return 2;
            }
            return dxgi->read(output, capacity, fps, width, height, timestamp);
        }
        if (window) {
            DWORD current_pid{};
            if (!GetWindowThreadProcessId(window, &current_pid) || current_pid != pid) return 2;
        }
        auto frame = next(fps);
        if (!frame) {
            if (monitor) {
                MONITORINFO info{};
                info.cbSize = sizeof(info);
                if (!GetMonitorInfoW(monitor, &info)) return 2;
            }
            std::scoped_lock lock(frames->mutex);
            return frames->ended ? 2 : 0;
        }
        const auto content = frame.ContentSize();
        if (content.Width <= 0 || content.Height <= 0) return 0;
        const auto row_bytes = static_cast<std::size_t>(content.Width) * 4;
        if (row_bytes * static_cast<std::size_t>(content.Height) > capacity) return 3;
        if (content.Width != size.Width || content.Height != size.Height) {
            frame.Close();
            {
                std::scoped_lock lock(frames->mutex);
                if (frames->latest) frames->latest.Close();
                frames->latest = nullptr;
            }
            size = content;
            pool.Recreate(device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 3, size);
            staging = nullptr;
            return 0;
        }
        const auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        winrt::com_ptr<ID3D11Texture2D> source;
        winrt::check_hresult(access->GetInterface(__uuidof(ID3D11Texture2D), source.put_void()));
        if (!staging) {
            D3D11_TEXTURE2D_DESC desc{};
            source->GetDesc(&desc);
            desc.Width = static_cast<UINT>(content.Width);
            desc.Height = static_cast<UINT>(content.Height);
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            desc.MiscFlags = 0;
            winrt::check_hresult(d3d->CreateTexture2D(&desc, nullptr, staging.put()));
        }
        const D3D11_BOX box{0, 0, 0, static_cast<UINT>(content.Width), static_cast<UINT>(content.Height), 1};
        context->CopySubresourceRegion(staging.get(), 0, 0, 0, 0, source.get(), 0, &box);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        winrt::check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
        const auto* data = static_cast<const std::uint8_t*>(mapped.pData);
        for (int row = 0; row < content.Height; ++row) {
            std::memcpy(output + row * row_bytes, data + row * static_cast<std::size_t>(mapped.RowPitch), row_bytes);
        }
        context->Unmap(staging.get(), 0);
        width = content.Width;
        height = content.Height;
        timestamp = frame.SystemRelativeTime().count() / 10;
        return 1;
    }
};
}

extern "C" int gs_wgc_open(void* target, int capture_monitor, int preview, std::size_t capacity, void** result, int* uses_dxgi) noexcept {
    try {
        Apartment apartment;
        auto capture = std::make_unique<Capture>();
        capture->open(target, capture_monitor != 0, preview != 0, capacity);
        *uses_dxgi = capture->dxgi != nullptr;
        *result = capture.release();
        return S_OK;
    } catch (...) {
        return winrt::to_hresult();
    }
}

extern "C" int gs_wgc_read(void* handle, std::uint8_t* output, std::size_t capacity,
    std::uint32_t fps, std::int32_t* width, std::int32_t* height, std::int64_t* timestamp) noexcept {
    try {
        Apartment apartment;
        return static_cast<Capture*>(handle)->read(output, capacity, fps, *width, *height, *timestamp);
    } catch (...) {
        return winrt::to_hresult();
    }
}

extern "C" void gs_wgc_cancel(void* handle) noexcept {
    static_cast<Capture*>(handle)->frames->stop();
}

extern "C" void gs_wgc_close(void* handle) noexcept {
    const auto initialized = RoInitialize(RO_INIT_MULTITHREADED);
    delete static_cast<Capture*>(handle);
    if (SUCCEEDED(initialized)) RoUninitialize();
}

extern "C" int gs_capture_window_icon(HWND window, std::uint8_t* rgba) noexcept {
    constexpr int size = 32;
    DWORD_PTR icon_handle = 0;
    SendMessageTimeoutW(window, WM_GETICON, ICON_SMALL2, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 20, &icon_handle);
    auto icon = reinterpret_cast<HICON>(icon_handle);
    if (!icon) icon = reinterpret_cast<HICON>(GetClassLongPtrW(window, GCLP_HICONSM));
    if (!icon) icon = reinterpret_cast<HICON>(GetClassLongPtrW(window, GCLP_HICON));
    if (!icon) {
        SendMessageTimeoutW(window, WM_GETICON, ICON_BIG, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 20, &icon_handle);
        icon = reinterpret_cast<HICON>(icon_handle);
    }
    if (!icon) return 0;

    const auto dc = CreateCompatibleDC(nullptr);
    if (!dc) return 0;
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = size;
    info.bmiHeader.biHeight = -size;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    void* bits = nullptr;
    const auto bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!bitmap) {
        DeleteDC(dc);
        return 0;
    }
    const auto old = SelectObject(dc, bitmap);
    if (!old || old == HGDI_ERROR) {
        DeleteObject(bitmap);
        DeleteDC(dc);
        return 0;
    }
    // Draw on black and white to recover transparency from both modern and legacy HICONs.
    auto* pixels = static_cast<std::uint8_t*>(bits);
    std::uint8_t black[size * size * 4];
    std::memset(pixels, 0, sizeof(black));
    const auto drawn_black = DrawIconEx(dc, 0, 0, icon, size, size, 0, nullptr, DI_NORMAL);
    GdiFlush();
    std::memcpy(black, pixels, sizeof(black));
    std::memset(pixels, 255, sizeof(black));
    const auto drawn_white = DrawIconEx(dc, 0, 0, icon, size, size, 0, nullptr, DI_NORMAL);
    GdiFlush();
    if (drawn_black && drawn_white) {
        for (int offset = 0; offset < size * size * 4; offset += 4) {
            const int alpha = 255 - std::clamp(int(pixels[offset + 1]) - black[offset + 1], 0, 255);
            for (int channel = 0; channel < 3; ++channel) {
                rgba[offset + channel] = alpha ? static_cast<std::uint8_t>(
                    std::min(255, (black[offset + 2 - channel] * 255 + alpha / 2) / alpha)) : 0;
            }
            rgba[offset + 3] = static_cast<std::uint8_t>(alpha);
        }
    }
    SelectObject(dc, old);
    DeleteObject(bitmap);
    DeleteDC(dc);
    return drawn_black && drawn_white;
}
