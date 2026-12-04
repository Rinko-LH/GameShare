import type { LinkStats, RouteInfo, VideoInbound, VideoOutbound } from './types';

/**
 * RTCPeerConnection 统计读取。
 *
 * 码率必须靠两次采样求差，getStats() 只给累计字节数。
 * 因此这里做成有状态的读取器，每次 read() 保留本次样本供下次做差。
 *
 * M1 用它来断言「画面真的通了」；M7 会在此基础上扩展 UI 展示。
 */

interface Sample {
  at: number;
  bytes: number;
  frames: number;
  bitrateBps: number | null;
  fps: number | null;
}

export class PeerStats {
  #prev = new Map<string, Sample>();

  /** 清掉历史样本，链路重建后必须调用，否则码率会算出负数或爆表 */
  reset(): void {
    this.#prev.clear();
  }

  async read(pc: RTCPeerConnection, options: { routeOnly?: boolean } = {}): Promise<LinkStats> {
    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch {
      return { inbound: null, outbound: null, route: null };
    }

    const codecs = new Map<string, string>();
    const byId = new Map<string, Record<string, unknown>>();
    report.forEach((entry) => {
      const s = entry as unknown as Record<string, unknown>;
      byId.set(String(s.id), s);
      if (s.type === 'codec') {
        const mime = typeof s.mimeType === 'string' ? s.mimeType : '';
        const clock = typeof s.clockRate === 'number' ? ` ${s.clockRate / 1000}kHz` : '';
        codecs.set(String(s.id), `${mime}${clock}`);
      }
    });

    let inbound: VideoInbound | null = null;
    let outbound: VideoOutbound | null = null;

    // IP 路径守卫只检查候选对，不消耗界面的码率采样区间。
    if (options.routeOnly) return { inbound, outbound, route: this.#readRoute(byId) };

    for (const s of byId.values()) {
      if (s.type === 'inbound-rtp' && s.kind === 'video' && s.isRemote !== true) {
        inbound = this.#readInbound(s, codecs);
      } else if (s.type === 'outbound-rtp' && s.kind === 'video') {
        const sourceId = str(s.mediaSourceId);
        outbound = this.#readOutbound(s, codecs, sourceId ? byId.get(sourceId) : undefined);
      }
    }

    return { inbound, outbound, route: this.#readRoute(byId) };
  }

  #diff(key: string, bytes: number, frames: number, timestamp: unknown): Pick<Sample, 'bitrateBps' | 'fps'> {
    const now = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now();
    const prev = this.#prev.get(key);
    // getStats 可能复用同一份报告；重复或乱序读取不能把有效速率抹为零。
    if (prev && now <= prev.at) return { bitrateBps: prev.bitrateBps, fps: prev.fps };
    if (!prev || bytes < prev.bytes || frames < prev.frames) {
      this.#prev.set(key, { at: now, bytes, frames, bitrateBps: null, fps: null });
      return { bitrateBps: null, fps: null };
    }

    const dt = (now - prev.at) / 1000;
    const measurement = {
      bitrateBps: Math.max(0, Math.round(((bytes - prev.bytes) * 8) / dt)),
      fps: Math.max(0, Math.round((frames - prev.frames) / dt)),
    };
    this.#prev.set(key, { at: now, bytes, frames, ...measurement });
    return measurement;
  }

  #readInbound(s: Record<string, unknown>, codecs: Map<string, string>): VideoInbound {
    const bytes = num(s.bytesReceived);
    const frames = num(s.framesDecoded);
    // 每条 RTP 统计分别采样，避免切源后同一 track 的不同 SSRC 相互覆盖。
    const diff = this.#diff(`in:${String(s.id)}`, bytes, frames, s.timestamp);

    return {
      framesDecoded: frames,
      framesDropped: num(s.framesDropped),
      // 浏览器给的 framesPerSecond 在部分版本上缺失，用差分值兜底
      framesPerSecond: num(s.framesPerSecond) || (diff.fps ?? 0),
      keyFramesDecoded: num(s.keyFramesDecoded),
      bytesReceived: bytes,
      bitrateBps: diff.bitrateBps,
      packetsLost: num(s.packetsLost),
      jitter: round2(num(s.jitter)),
      frameWidth: num(s.frameWidth),
      frameHeight: num(s.frameHeight),
      codec: codecs.get(String(s.codecId)) ?? null,
    };
  }

  #readOutbound(
    s: Record<string, unknown>,
    codecs: Map<string, string>,
    source: Record<string, unknown> | undefined,
  ): VideoOutbound {
    const bytes = num(s.bytesSent);
    const frames = num(s.framesEncoded);
    const diff = this.#diff(`out:${String(s.id)}`, bytes, frames, s.timestamp);

    return {
      framesEncoded: frames,
      framesPerSecond: num(s.framesPerSecond) || (diff.fps ?? 0),
      sourceFramesPerSecond: this.#readSourceFrameRate(source),
      encoderImplementation: str(s.encoderImplementation),
      powerEfficientEncoder: typeof s.powerEfficientEncoder === 'boolean' ? s.powerEfficientEncoder : null,
      bytesSent: bytes,
      bitrateBps: diff.bitrateBps,
      qualityLimitationReason:
        typeof s.qualityLimitationReason === 'string' ? s.qualityLimitationReason : 'unknown',
      frameWidth: num(s.frameWidth),
      frameHeight: num(s.frameHeight),
      scaleResolutionDownBy: num(s.scaleResolutionDownBy) || 1,
      targetBitrate: typeof s.targetBitrate === 'number' ? s.targetBitrate : null,
      codec: codecs.get(String(s.codecId)) ?? null,
    };
  }

  #readSourceFrameRate(source: Record<string, unknown> | undefined): number | null {
    if (source?.type !== 'media-source' || source.kind !== 'video') return null;

    const reportedFps = nonNegativeNumber(source.framesPerSecond);
    const frames = nonNegativeNumber(source.frames);
    if (frames === null) return reportedFps;

    // 换共享源时 SSRC 可能保持不变。按媒体源 ID 维护帧计数的差分基线。
    const diff = this.#diff(`source:${String(source.id)}`, 0, frames, source.timestamp);
    return reportedFps ?? diff.fps;
  }

  /**
   * 优先使用传输层选定的候选对，空闲链路也能提供 RTT。
   *
   * 多路传输时优先展示流量最多的选中路径。旧统计报告则用流量或已提名的 RTT 判断。
   */
  #readRoute(byId: Map<string, Record<string, unknown>>): RouteInfo | null {
    const selectedIds = new Set<string>();
    for (const s of byId.values()) {
      const id = s.type === 'transport' ? str(s.selectedCandidatePairId) : null;
      if (id) selectedIds.add(id);
    }
    let best: Record<string, unknown> | null = null;
    let bestBytes = -1;

    for (const s of byId.values()) {
      if (s.type !== 'candidate-pair') continue;
      if (s.state !== 'succeeded' && s.nominated !== true) continue;
      const sent = num(s.bytesSent);
      const received = num(s.bytesReceived);
      const total = sent + received;
      const selected = selectedIds.has(String(s.id));
      if (selectedIds.size > 0 && !selected) continue;
      const idleFallback = s.nominated === true && s.state === 'succeeded' &&
        nonNegativeNumber(s.currentRoundTripTime) !== null;
      if (!selected && total === 0 && !idleFallback) continue;
      if (total > bestBytes) {
        bestBytes = total;
        best = s;
      }
    }

    if (!best) return null;

    const local = byId.get(String(best.localCandidateId));
    const remote = byId.get(String(best.remoteCandidateId));
    const localType = str(local?.candidateType) ?? 'unknown';
    const remoteType = str(remote?.candidateType) ?? 'unknown';
    const roundTripTime = nonNegativeNumber(best.currentRoundTripTime);

    return {
      localType,
      remoteType,
      protocol: str(local?.protocol) ?? str(remote?.protocol) ?? 'unknown',
      // 任一端是 relay，这条链路就走了 TURN
      relay: localType === 'relay' || remoteType === 'relay',
      currentRoundTripTime:
        roundTripTime === null ? null : round2(roundTripTime * 1000),
      availableOutgoingBitrate:
        typeof best.availableOutgoingBitrate === 'number'
          ? Math.round(best.availableOutgoingBitrate)
          : null,
      localAddress: str(local?.address),
      remoteAddress: str(remote?.address),
    };
  }
}

export function formatBitrate(bps: number | null): string {
  if (bps === null || !Number.isFinite(bps) || bps < 0) return '—';
  if (bps < 1_000_000) return `${Math.round(bps / 1000)} Kbps`;
  return `${(bps / 1_000_000).toFixed(2)} Mbps`;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
