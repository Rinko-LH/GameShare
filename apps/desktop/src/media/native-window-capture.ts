import { native } from '../tauri-native';

export interface NativeCaptureWindow {
  handle: string;
  pid: number;
  title: string;
  icon: string | null;
}

interface NativeCaptureMonitor {
  handle: string;
  title: string;
  detail: string;
  pid?: undefined;
  icon?: undefined;
}

export type NativeCaptureSource = NativeCaptureWindow | NativeCaptureMonitor;

interface SharedBufferEvent extends Event {
  additionalData?: { windowCaptureId?: string };
  getBuffer(): ArrayBuffer;
}

type CaptureWebView = EventTarget & { releaseBuffer: (buffer: ArrayBuffer) => void };
type FrameInfo = { status: 'ready'; width: number; height: number; timestamp: number }
  | { status: 'waiting' | 'ended' };

interface CaptureStart {
  title: string;
  backend: 'WGC' | 'DXGI';
}

export interface NativeWindowCapture {
  stream: MediaStream;
  title: string;
  backend: CaptureStart['backend'];
  settings: MediaTrackSettings;
  deliveredFrames: number;
  setFrameRate(fps: number): void;
  stop(): void;
}

export function listNativeCaptureSources(surface: 'window' | 'monitor'): Promise<NativeCaptureSource[]> {
  return native(surface === 'window' ? 'list_capture_windows' : 'list_capture_monitors');
}

export function nativeCaptureSourceId({ handle, pid }: NativeCaptureSource): string {
  return pid === undefined ? `wgc:monitor:${handle}` : `wgc:${handle}:${pid}`;
}

export async function previewNativeCaptureSource(source: NativeCaptureSource, activeTrack?: MediaStreamTrack): Promise<string> {
  if (!activeTrack) return native('preview_capture_source', { handle: source.handle, pid: source.pid });

  // DXGI permits one capture session per process and display. Read the already-shared track instead.
  const capture = new ImageCapture(activeTrack) as ImageCapture & { grabFrame(): Promise<ImageBitmap> };
  const bitmap = await capture.grabFrame();
  try {
    const result = document.createElement('canvas');
    const scale = Math.min(480 / bitmap.width, 300 / bitmap.height, 1);
    result.width = Math.max(1, Math.round(bitmap.width * scale));
    result.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = result.getContext('2d');
    if (!context) throw new Error('无法生成采集预览');
    context.drawImage(bitmap, 0, 0, result.width, result.height);
    return result.toDataURL('image/png');
  } finally {
    bitmap.close();
  }
}

export async function startNativeWindowCapture(handle: string, pid: number | undefined, fps: number): Promise<NativeWindowCapture> {
  const Generator = (globalThis as typeof globalThis & {
    MediaStreamTrackGenerator?: new (options: { kind: 'video' }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
  }).MediaStreamTrackGenerator;
  const webview = (window as Window & { chrome?: { webview?: CaptureWebView } }).chrome?.webview;
  if (!Generator || !webview?.releaseBuffer || typeof VideoFrame !== 'function') {
    throw new Error('当前 WebView2 不支持原生采集所需的视频轨道。');
  }

  const id = crypto.randomUUID();
  const track = new Generator({ kind: 'video' });
  const writer = track.writable.getWriter();
  const stream = new MediaStream([track]);
  const settings: MediaTrackSettings = { displaySurface: pid === undefined ? 'monitor' : 'window', frameRate: fps };
  let deliveredFrames = 0;
  let stopped = false;
  let buffer: ArrayBuffer | undefined;
  const listen = new AbortController();
  const bufferReady = new Promise<void>((resolve, reject) => {
    listen.signal.addEventListener('abort', () => reject(listen.signal.reason), { once: true });
    webview.addEventListener('sharedbufferreceived', (event) => {
      const shared = event as SharedBufferEvent;
      if (shared.additionalData?.windowCaptureId !== id) return;
      buffer = shared.getBuffer();
      resolve();
    }, { signal: listen.signal });
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    listen.abort();
    track.stop();
    void writer.abort().catch(() => undefined);
    void native('stop_window_capture', { id }).catch(() => undefined);
    try {
      if (buffer) webview!.releaseBuffer(buffer);
    } catch (error) {
      console.warn('无法释放原生采集的 WebView2 缓冲区', error);
    }
    buffer = undefined;
  }

  const read = () => native<FrameInfo>('read_window_capture', { id, fps: settings.frameRate });
  async function write(info: Extract<FrameInfo, { status: 'ready' }>) {
    if (!buffer || stopped) return;
    const { width, height, timestamp } = info;
    const frame = new VideoFrame(new Uint8Array(buffer, 0, width * height * 4), {
      format: 'BGRX', codedWidth: width, codedHeight: height, timestamp,
    });
    try {
      await writer.write(frame);
      settings.width = width;
      settings.height = height;
      deliveredFrames++;
    } finally {
      frame.close();
    }
  }

  async function pump() {
    try {
      while (!stopped) {
        const info = await read();
        if (info.status === 'ended') break;
        if (info.status === 'ready') await write(info);
      }
    } catch (error) {
      if (!stopped) console.error('原生采集失败', error);
    } finally {
      if (!stopped) {
        stop();
        track.dispatchEvent(new Event('ended'));
      }
    }
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const started = native<CaptureStart>('start_window_capture', { id, handle, pid }).then((start) => {
      if (stopped) void native('stop_window_capture', { id }).catch(() => undefined);
      // Native startup can wait for the Windows border consent prompt.
      timeout = setTimeout(() => listen.abort(new Error('等待原生采集缓冲区超时。')), 5000);
      return start;
    });
    const [{ title, backend }] = await Promise.all([started, bufferReady]);
    clearTimeout(timeout);
    listen.abort();
    const deadline = performance.now() + 5000;
    for (;;) {
      const info = await read();
      if (info.status === 'ready') {
        await write(info);
        break;
      }
      if (info.status === 'ended' || performance.now() >= deadline) throw new Error('没有收到所选来源的画面。');
    }
    void pump();
    return {
      stream, title, backend, settings,
      get deliveredFrames() { return deliveredFrames; },
      setFrameRate(value) { settings.frameRate = value; }, stop,
    };
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
