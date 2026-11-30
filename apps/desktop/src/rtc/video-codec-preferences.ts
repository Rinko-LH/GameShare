let hardwareVideoCodecs: Promise<RTCRtpCodec[]> | undefined;

async function probeHardwareVideoCodecs(): Promise<RTCRtpCodec[]> {
  const media = navigator.mediaCapabilities;
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
  if (!media?.encodingInfo || !codecs?.length) return [];

  const hardware = await Promise.all(codecs.map(async (codec) => {
    if (codec.mimeType.toLowerCase() !== 'video/h264') return false;
    try {
      const { supported, powerEfficient } = await media.encodingInfo({
        type: 'webrtc',
        video: {
          contentType: [codec.mimeType, codec.sdpFmtpLine].filter(Boolean).join(';'),
          width: 1280, height: 720, bitrate: 2_000_000, framerate: 30,
        },
      });
      return supported && powerEfficient;
    } catch {
      return false;
    }
  }));
  const preferred = codecs.filter((_, index) => hardware[index]);
  if (!preferred.length) return [];

  // The receiver list keeps the other codecs and RTP repair formats available.
  // Merging sender formats can duplicate payload types when H.264 levels differ.
  return [...preferred, ...codecs.filter((_, index) => !hardware[index])];
}

export function getHardwareVideoCodecPreferences(): Promise<RTCRtpCodec[]> | undefined {
  if (typeof window === 'undefined' || window.gameShare?.runtime !== 'tauri') return undefined;
  // Bound the wait so a stalled GPU capability query cannot block a room connection.
  hardwareVideoCodecs ??= new Promise((resolve) => {
    const timeout = setTimeout(() => resolve([]), 1500);
    void probeHardwareVideoCodecs().then(resolve, () => resolve([])).finally(() => clearTimeout(timeout));
  });
  return hardwareVideoCodecs;
}
