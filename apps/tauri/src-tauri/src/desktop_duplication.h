#pragma once

#include <d3d11.h>
#include <dxgi1_2.h>
#include <winrt/base.h>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <thread>
#include <utility>
#include <vector>

class DesktopDuplication {
public:
    DesktopDuplication(HMONITOR monitor, bool preview) : monitor_(monitor), preview_(preview) { open(); }

    int read(std::uint8_t* output, std::size_t capacity, std::uint32_t fps,
        std::int32_t& width, std::int32_t& height, std::int64_t& timestamp) {
        std::this_thread::sleep_until(next_frame_);
        if (!capture_) {
            MONITORINFO info{};
            info.cbSize = sizeof(info);
            if (!GetMonitorInfoW(monitor_, &info)) return 2;
            try {
                open();
            } catch (const winrt::hresult_error& error) {
                if (error.code() == DXGI_ERROR_ACCESS_LOST || error.code() == E_ACCESSDENIED ||
                    error.code() == DXGI_ERROR_SESSION_DISCONNECTED || error.code() == DXGI_ERROR_UNSUPPORTED) {
                    next_frame_ = Clock::now() + std::chrono::milliseconds(250);
                    return 0;
                }
                throw;
            }
        }

        winrt::com_ptr<IDXGIResource> resource;
        DXGI_OUTDUPL_FRAME_INFO frame{};
        const auto result = capture_->AcquireNextFrame(100, &frame, resource.put());
        if (result == DXGI_ERROR_WAIT_TIMEOUT) return 0;
        if (result == DXGI_ERROR_ACCESS_LOST) {
            capture_ = nullptr;
            staging_ = nullptr;
            context_ = nullptr;
            device_ = nullptr;
            pointer_ = {};
            pointer_shape_ = {};
            pointer_pixels_.clear();
            return 0;
        }
        winrt::check_hresult(result);
        const FrameRelease release{capture_.get()};
        update_pointer(frame);
        // A one-shot thumbnail needs a desktop update, even if the pointer moves first.
        if (preview_ && frame.LastPresentTime.QuadPart == 0) return 0;
        const auto now = Clock::now();
        const auto period = std::chrono::nanoseconds(1'000'000'000 / fps);
        next_frame_ = next_frame_ + period > now ? next_frame_ + period : now + period;

        const auto texture = resource.as<ID3D11Texture2D>();
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.Width == 0 || desc.Height == 0) {
            winrt::throw_hresult(E_UNEXPECTED);
        }
        if (std::size_t(desc.Width) * desc.Height * 4 > capacity) return 3;
        if (!staging_) {
            auto readable = desc;
            readable.Usage = D3D11_USAGE_STAGING;
            readable.BindFlags = 0;
            readable.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            readable.MiscFlags = 0;
            winrt::check_hresult(device_->CreateTexture2D(&readable, nullptr, staging_.put()));
        }
        context_->CopyResource(staging_.get(), texture.get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        winrt::check_hresult(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped));
        const bool sideways = rotation_ == DXGI_MODE_ROTATION_ROTATE90 || rotation_ == DXGI_MODE_ROTATION_ROTATE270;
        width = static_cast<int>(sideways ? desc.Height : desc.Width);
        height = static_cast<int>(sideways ? desc.Width : desc.Height);
        copy_pixels(output, mapped, static_cast<int>(desc.Width), static_cast<int>(desc.Height), width);
        context_->Unmap(staging_.get(), 0);
        draw_pointer(output, width, height);
        timestamp = std::chrono::duration_cast<std::chrono::microseconds>(now.time_since_epoch()).count();
        return 1;
    }

private:
    using Clock = std::chrono::steady_clock;

    struct FrameRelease {
        IDXGIOutputDuplication* capture;
        ~FrameRelease() { capture->ReleaseFrame(); }
    };

    void open() {
        winrt::com_ptr<IDXGIFactory1> factory;
        winrt::check_hresult(CreateDXGIFactory1(__uuidof(IDXGIFactory1), factory.put_void()));
        for (UINT adapter_index = 0;; ++adapter_index) {
            winrt::com_ptr<IDXGIAdapter1> adapter;
            const auto adapter_result = factory->EnumAdapters1(adapter_index, adapter.put());
            if (adapter_result == DXGI_ERROR_NOT_FOUND) break;
            winrt::check_hresult(adapter_result);
            for (UINT output_index = 0;; ++output_index) {
                winrt::com_ptr<IDXGIOutput> output;
                const auto output_result = adapter->EnumOutputs(output_index, output.put());
                if (output_result == DXGI_ERROR_NOT_FOUND) break;
                winrt::check_hresult(output_result);
                DXGI_OUTPUT_DESC desc{};
                winrt::check_hresult(output->GetDesc(&desc));
                if (!desc.AttachedToDesktop || desc.Monitor != monitor_) continue;

                winrt::com_ptr<ID3D11Device> device;
                winrt::com_ptr<ID3D11DeviceContext> context;
                winrt::check_hresult(D3D11CreateDevice(adapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
                winrt::check_hresult(output.as<IDXGIOutput1>()->DuplicateOutput(device.get(), capture_.put()));
                device_ = std::move(device);
                context_ = std::move(context);
                DXGI_OUTDUPL_DESC duplication{};
                capture_->GetDesc(&duplication);
                rotation_ = duplication.Rotation;
                return;
            }
        }
        winrt::throw_hresult(DXGI_ERROR_NOT_FOUND);
    }

    void update_pointer(const DXGI_OUTDUPL_FRAME_INFO& frame) {
        if (frame.LastMouseUpdateTime.QuadPart) pointer_ = frame.PointerPosition;
        if (!frame.PointerShapeBufferSize) return;

        pointer_pixels_.resize(frame.PointerShapeBufferSize);
        UINT used{};
        if (FAILED(capture_->GetFramePointerShape(frame.PointerShapeBufferSize, pointer_pixels_.data(), &used, &pointer_shape_))) {
            pointer_pixels_.clear();
        }
    }

    void copy_pixels(std::uint8_t* output, const D3D11_MAPPED_SUBRESOURCE& mapped, int source_width,
        int source_height, int output_width) const noexcept {
        const auto* pixels = static_cast<const std::uint8_t*>(mapped.pData);
        const auto stride = std::size_t(output_width) * 4;
        for (int y = 0; y < source_height; ++y) {
            const auto* row = pixels + y * std::size_t(mapped.RowPitch);
            if (rotation_ < DXGI_MODE_ROTATION_ROTATE90 || rotation_ > DXGI_MODE_ROTATION_ROTATE270) {
                std::memcpy(output + y * stride, row, stride);
                continue;
            }
            for (int x = 0; x < source_width; ++x) {
                int output_x, output_y;
                switch (rotation_) {
                case DXGI_MODE_ROTATION_ROTATE90:
                    output_x = source_height - 1 - y; output_y = x; break;
                case DXGI_MODE_ROTATION_ROTATE180:
                    output_x = source_width - 1 - x; output_y = source_height - 1 - y; break;
                default: // 270 degrees
                    output_x = y; output_y = source_width - 1 - x; break;
                }
                std::memcpy(output + output_y * stride + output_x * std::size_t(4), row + x * std::size_t(4), 4);
            }
        }
    }

    void draw_pointer(std::uint8_t* output, int width, int height) const noexcept {
        const auto& shape = pointer_shape_;
        if (!pointer_.Visible || pointer_pixels_.empty()) return;
        const bool mono = shape.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME;
        const auto pitch = std::size_t(shape.Pitch);
        const auto row_bytes = mono ? (std::size_t(shape.Width) + 7) / 8 : std::size_t(shape.Width) * 4;
        if (pitch < row_bytes || pitch * shape.Height > pointer_pixels_.size()) return;
        const auto pointer_height = static_cast<int>(mono ? shape.Height / 2 : shape.Height);
        const int left = pointer_.Position.x;
        const int top = pointer_.Position.y;
        for (int y = std::max(0, -top); y < std::min(pointer_height, height - top); ++y) {
            for (int x = std::max(0, -left); x < std::min(static_cast<int>(shape.Width), width - left); ++x) {
                auto* dst = output + (std::size_t(top + y) * width + (left + x)) * 4;
                if (mono) {
                    const auto index = y * pitch + x / 8;
                    const auto mask = 0x80 >> (x % 8);
                    const auto keep = pointer_pixels_[index] & mask ? 255 : 0;
                    const auto flip = pointer_pixels_[index + pointer_height * pitch] & mask ? 255 : 0;
                    for (int channel = 0; channel < 3; ++channel) dst[channel] = static_cast<std::uint8_t>((dst[channel] & keep) ^ flip);
                    continue;
                }
                const auto* src = pointer_pixels_.data() + y * pitch + x * std::size_t(4);
                for (int channel = 0; channel < 3; ++channel) {
                    if (shape.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
                        dst[channel] = src[3] ? (dst[channel] ^ src[channel]) : src[channel];
                    } else {
                        dst[channel] = static_cast<std::uint8_t>((src[channel] * src[3] + dst[channel] * (255 - src[3])) / 255);
                    }
                }
            }
        }
    }

    HMONITOR monitor_;
    bool preview_;
    winrt::com_ptr<ID3D11Device> device_;
    winrt::com_ptr<ID3D11DeviceContext> context_;
    winrt::com_ptr<IDXGIOutputDuplication> capture_;
    winrt::com_ptr<ID3D11Texture2D> staging_;
    DXGI_MODE_ROTATION rotation_{};
    DXGI_OUTDUPL_POINTER_POSITION pointer_{};
    DXGI_OUTDUPL_POINTER_SHAPE_INFO pointer_shape_{};
    std::vector<std::uint8_t> pointer_pixels_;
    Clock::time_point next_frame_{};
};
