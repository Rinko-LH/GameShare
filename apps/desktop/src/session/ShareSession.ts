import { normalizeVideoBitrateLimit } from '../video-bitrate';
import { readVoicePreferences, saveVoicePreferences, type VoiceMode } from '../voice-settings';
import { readAudioDevicePreferences } from '../audio-devices';
import { saveNicknamePreference } from '../nickname-preference';
import { DEFAULT_SHARE_PRIORITY, readSharePriority, saveSharePriority, type SharePriority } from '../share-priority';
import { DEFAULT_VIDEO_RESOLUTION, normalizeVideoResolution, qualityForResolution, type VideoResolution } from '../video-resolution';
import {
  isViewQualityPayload,
  ProtocolErrorCode,
  type PeerInfo,
  type RoomJoinedPayload,
  type QualityLevel,
  type TrackRole,
  type TurnRelayPayload,
  type ViewQualityPayload,
  type ViewQualityMode,
} from '@game-share/protocol';
import { DEFAULT_SIGNALING_URL, normalizeSignalingAddress, buildIceServers, mergeWithTransportError, type IceServerConfig, type ServerReachability } from '@game-share/shared';

import { CaptureError, CaptureManager, CaptureSelectionCancelled } from '../media/CaptureManager';
import { MicCapture, type MicSettings } from '../media/MicCapture';
import type { AudioApplication } from '../media/process-audio';
import { MeshManager } from '../rtc/MeshManager';
import type { LinkDiagnosis } from '../rtc/PeerLink';
import type { LinkState, RemoteTracks, ShareReceptionPause } from '../rtc/types';
import {
  SignalingClient,
  SignalingError,
  type ConnectionState,
} from '../signaling/SignalingClient';
import { probeSignalingAddress } from '../signaling/probe';
import type { AudioCaptureFailure, AudioCaptureMode } from '../types/global';

/* ------------------------------------------------------------------ *
 * 线格式 → 运行时配置
 * ------------------------------------------------------------------ */

/**
 * `TurnRelayPayload`（线格式）→ `IceServerConfig`（RTCPeerConnection 要的）。
 *
 * 之所以是显式转换而不是直接 `as IceServerConfig`：两边是**不同类型**
 * （见 protocol/events.ts 的说明），`expiresAt` 是协议专属字段、传进去
 * 只会让 Chromium 收到一个不认识的键。写一次转换，将来协议加了字段
 * 也会在这里被显式看见，而不是悄悄透传给 Chromium。
 */
function shareTurn(turn: TurnRelayPayload): IceServerConfig {
  return {
    urls: turn.urls,
    username: turn.username,
    credential: turn.credential,
    ...(turn.credentialType === undefined ? {} : { credentialType: turn.credentialType }),
  };
}

/* ------------------------------------------------------------------ *
 * 业务编排层：把信令、Mesh、采集三块拼成一个「会话」。
 *
 * UI 与自动化验收都只依赖这一层 —— 保证脚本跑的是真实代码路径，
 * 而不是另写一套只用来过测试的接线。
 *
 * 状态以不可变快照对外发布，React 侧用 useSyncExternalStore 订阅。
 *
 * --- 三条轨道的所有权分属两处，谁也别动谁的 ---
 *
 *   video / appAudio  →  `this.capture`（同一次桌面捕获的产物）
 *   voice             →  `this.mic`
 *
 * 所以「停止共享」只摘 video + appAudio，**绝不碰 voice** ——
 * 停止共享不等于挂电话，用户可能还在说话。反过来关麦也不该动画面。
 */

const MAX_LOG_LINES = 300;
const MEDIA_RECONNECT_GRACE_MS = 15_000;

/**
 * 诊断刷新间隔。
 *
 * 取 1s 是权衡：自愈最快一档退避是 10s，再密没有信息增益；
 * 而最慢那档 60s，1s 足以跟上进度。**别为了「看起来更实时」调到 100ms**
 * —— 那会让整棵组件树每秒重渲一次，拆分布局的帧泵白跑（见 #startDiagnosisPolling）。
 */
const DIAGNOSIS_POLL_MS = 1_000;

export interface PeerLinkState {
  state: LinkState;
  detail: string;
  /**
   * 归因结论（可上界面的一句话）。
   *
   * **为什么挂在链路状态里而不是单独一个 map**：这份结论是**从链路派生**的 ——
   * 自愈每重试一次、退避每进一档，它都会变。挂在 links 下面才能保证
   * 「链路一变，诊断跟着变」，不会出现状态说 failed、诊断还停在
   * 「正在连接」这种自相矛盾的显示。
   */
  diagnosis: LinkDiagnosis;
}

export interface SessionState {
  connection: {
    state: ConnectionState;
    detail: string;
    rttMs: number | null;
    /**
     * 断线时对「这个地址到底怎么了」的判别。
     *
     * 为什么要它而**不是让 UI 去匹配 detail 字符串**：文案会改，
     * 匹配字符串的判断迟早失效（而且失效时是静默的 —— 按钮不出现，没人知道）。
     * 判据是数据，UI 只按数据决定显示什么。
     *
     * `tunnel-gone` 是唯一需要主动出按钮的那个：客人必须「请对方重发邀请」，
     * 主机必须「重开隧道」，两者的动作完全不同。
     */
    reach: ServerReachability;
    /** 那个作废的地址是不是本机的隧道（决定提示说给谁听） */
    isOwnTunnel: boolean;
  };
  room: { roomCode: string; self: PeerInfo; peers: PeerInfo[] } | null;
  /** peerId -> 链路状态 */
  links: Record<string, PeerLinkState>;
  /** peerId -> 远端画面 */
  remoteStreams: Record<string, MediaStream>;
  /** peerId -> 远端三条轨（按角色）。要分别控制语音 / 应用声音就读这个，别看 MediaStream 的下标 */
  remoteTracks: Record<string, RemoteTracks>;
  /** peerId -> 对方是否正在共享 */
  remoteSharing: Record<string, boolean>;
  sharing: boolean;
  captureLabel: string | null;
  /** 共享帧率偏好（30/60/120）。编码端 maxFramerate 与采集端共同的上限来源 */
  shareFps: number;
  sharePriority: SharePriority;
  videoBitrateLimit: number | null;
  videoResolution: VideoResolution;
  /** 本机这次共享是否真的带上了系统声音（采集降级时为 false） */
  hasAudio: boolean;
  /** 应用声音这一条轨当前是否在往外发（关掉后画面照常推） */
  appAudioEnabled: boolean;
  audioApplication: AudioApplication | null;
  /** 这次共享用的音频模式（application / system / none…）；UI 显示「共享声音状态」用 */
  audioMode: AudioCaptureMode | null;
  /**
   * 本次共享的音频失败详情；null 表示没有失败。
   *
   * **这不是「已处理」的记录，而是「待用户决策」的挂起项**：采集层降级为无声
   * 只是保住画面，用户选择什么（换整机声音 / 接受无声 / 取消）必须显式给出，
   * UI 读到它就该把三个选项摆出来。用户做出选择或停止共享后清掉。
   */
  audioFailure: AudioCaptureFailure | null;
  /** 麦克风是否正在采集。false 就是真的把设备释放了，不是静音 */
  micEnabled: boolean;
  /** 用户保存的开关。设备释放后仍可在入房时恢复。 */
  micPreferred: boolean;
  voiceMode: VoiceMode;
  micTransmitting: boolean;
  /** 麦克风开启失败的原因；正常时为 null */
  micError: string | null;
  /** 麦克风实际生效的约束 —— AEC / NS / AGC 有没有真落下去就看它 */
  micSettings: MicSettings | null;
  logs: string[];
}

export interface StartShareOptions {
  /** 真实采集源 id；与 testPattern 二选一 */
  sourceId?: string;
  /** 用合成动画源代替真实采集，自动化验收用 */
  testPattern?: boolean;
  label?: string;
  /** 合成源尺寸，默认 640x360 */
  width?: number;
  height?: number;
  fps?: number;
  /** 合成源那路声音的频率（Hz），默认 440。验收要按角色灌不同频率时用 */
  toneHz?: number;
  /** 自动化验收用的合成音幅度（0~1）。只有显式设置为正值才添加音轨 */
  toneGain?: number;
  /**
   * 真实采集时是否带系统声音，默认 true。
   *
   * 采不到时不会抛错，而是降级为无声画面，原因记在 capture.audioError 里。
   */
  withAudio?: boolean;
  /**
   * 要哪一种声音：`application`（按应用，窗口共享的正式方案）/ `system`（整机减本实例）
   * / `none` / `loopback`（调试）。
   *
   * 与 `withAudio` 同时给时**以它为准**。界面要给出「按应用共享声音」这个选项，
   * 就必须把它透传下去 —— 只给一个布尔开关的话，业务层就再也表达不了
   * 「只要那个游戏的声音」了。
   */
  audioMode?: AudioCaptureMode;
}

const INITIAL_STATE: SessionState = {
  connection: {
    state: 'idle',
    detail: '',
    rttMs: null,
    reach: 'unknown',
    isOwnTunnel: false,
  },
  room: null,
  links: {},
  remoteStreams: {},
  remoteTracks: {},
  remoteSharing: {},
  sharing: false,
  captureLabel: null,
  shareFps: 30,
  sharePriority: DEFAULT_SHARE_PRIORITY,
  videoBitrateLimit: null,
  videoResolution: DEFAULT_VIDEO_RESOLUTION,
  hasAudio: false,
  appAudioEnabled: false,
  audioApplication: null,
  audioMode: null,
  audioFailure: null,
  micEnabled: false,
  micPreferred: false,
  voiceMode: 'continuous',
  micTransmitting: false,
  micError: null,
  micSettings: null,
  logs: [],
};

export class ShareSession {
  readonly signaling: SignalingClient;
  readonly capture = new CaptureManager();
  readonly mic = new MicCapture(globalThis.window?.gameShare?.runtime === 'tauri');

  #mesh: MeshManager | null = null;
  #roomRecovery: { join?: Promise<RoomJoinedPayload> } | null = null;
  #leavingRoom = false;
  #state: SessionState;
  #appAudioMuted = false;
  #micRequest = 0;
  #micStarting = false;
  #voiceHeld = { button: false, keyboard: false };
  #incomingSharePauses: ReadonlyMap<string, ShareReceptionPause> = new Map();
  #requestedViewQuality = new Map<string, ViewQualityMode>();
  #viewQualityRevision = 0;
  #viewerQualityRequests = new Map<string, ViewQualityPayload>();
  #listeners = new Set<() => void>();
  #unsubscribe: Array<() => void> = [];
  #serverUrl = DEFAULT_SIGNALING_URL;
  #lanOnly = false;
  #selectedMediaIp: string | null = null;
  #mediaBlocked = false;
  #disconnectProbe: AbortController | null = null;
  #mediaRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 诊断轮询定时器。见 #startDiagnosisPolling */
  #diagnosisTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    const voice = readVoicePreferences();
    this.#state = {
      ...INITIAL_STATE,
      sharePriority: readSharePriority(),
      voiceMode: voice.mode,
      micPreferred: voice.micEnabled,
    };
    this.signaling = new SignalingClient();
    this.capture.onSourceEnded(() => {
      this.pushLog('采集源已关闭，停止共享');
      this.stopShare('source-closed');
    });
    this.mic.onDeviceLost(() => {
      this.pushLog('麦克风设备已断开，已自动关闭');
      this.#stopMic('设备断开');
    });
    this.#bindSignaling();
  }

  /* ---------------- 订阅 ---------------- */

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getState = (): SessionState => this.#state;

  get mesh(): MeshManager | null {
    return this.#mesh;
  }

  get serverUrl(): string {
    return this.#serverUrl;
  }

  #patch(patch: Partial<SessionState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (err) {
        console.error('[ShareSession] 订阅者抛出异常', err);
      }
    }
  }

  #patchRoom(updater: (room: NonNullable<SessionState['room']>) => SessionState['room']): void {
    const room = this.#state.room;
    if (!room) return;
    this.#patch({ room: updater(room) });
  }

  pushLog = (line: string): void => {
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const next = [...this.#state.logs, `${stamp}  ${line}`];
    this.#patch({ logs: next.length > MAX_LOG_LINES ? next.slice(-MAX_LOG_LINES) : next });
    console.log(`[${stamp}] ${line}`);
  };

  /* ---------------- 信令事件 ---------------- */

  #bindSignaling(): void {
    this.#unsubscribe = [
      this.signaling.on('state', (state, detail) => {
        const previous = this.#state.connection.state;
        if (state === previous && state === 'disconnected') return;
        this.#disconnectProbe?.abort();
        this.#disconnectProbe = null;

        if (state === 'disconnected' && this.#state.room && !this.#leavingRoom) {
          this.#roomRecovery = {};
          this.clearVoiceHolds();
          // 信令与 WebRTC 走不同链路。等待重入房的短时间内，仍可用的音视频继续传输。
          if (this.#mediaRecoveryTimer === null) {
            this.#mediaRecoveryTimer = setTimeout(() => {
              this.#mediaRecoveryTimer = null;
              this.#clearRoomMedia('信令重连超时');
            }, MEDIA_RECONNECT_GRACE_MS);
          }
        } else if (state === 'disconnected' || state === 'idle') {
          this.#stopMic('连接断开');
        }
        this.#patch({
          connection: {
            state,
            detail: detail ?? '',
            // 连上了就清掉上一轮的判据：留着会让界面对一个正常连接显示「请重发邀请」
            reach: state === 'connected' ? 'unknown' : this.#state.connection.reach,
            isOwnTunnel: state === 'connected' ? false : this.#state.connection.isOwnTunnel,
            // 断开后上一次的 RTT 已无意义，清掉避免 UI 显示陈旧数字
            rttMs: state === 'connected' ? this.#state.connection.rttMs : null,
          },
        });
        const line =
          state === 'connected'
            ? `已连接信令服务器 ${this.#serverUrl}`
            : state === 'connecting'
              ? `正在连接 ${this.#serverUrl} …`
              : state === 'disconnected'
                ? `${previous === 'connected' ? '与信令服务器断开' : '连接信令服务器失败'}：${detail || '未知原因'}`
                : null;
        if (line !== null) this.pushLog(line);

        if (state === 'connected') {
          void this.#recoverRoom();
        } else if (state === 'disconnected' && detail) {
          this.#disconnectProbe = new AbortController();
          void this.#diagnoseUnreachable(detail, this.#disconnectProbe.signal);
        }
      }),

      this.signaling.on('error', (err) => {
        this.pushLog(`[信令错误] ${err.code} ${err.message}`);
      }),

      this.signaling.on('heartbeat', (rttMs) => {
        this.#patch({ connection: { ...this.#state.connection, rttMs } });
      }),

      this.signaling.on('peerJoined', (peer) => {
        this.pushLog(`${peer.nickname} 加入房间`);
        this.#patchRoom((room) => {
          if (room.peers.some((p) => p.peerId === peer.peerId)) return room;
          return { ...room, peers: [...room.peers, peer] };
        });
        this.#syncMesh();
      }),

      this.signaling.on('peerLeft', (peerId, reason) => {
        const gone = this.#state.room?.peers.find((p) => p.peerId === peerId);
        this.pushLog(`${gone?.nickname ?? peerId} 离开房间（${reason}）`);
        this.#patchRoom((room) => ({ ...room, peers: room.peers.filter((p) => p.peerId !== peerId) }));
        this.#prunePeer(peerId);
        this.#syncMesh();
      }),

      this.signaling.on('peerUpdated', (peer) => {
        this.#patchRoom((room) => {
          const self = room.self.peerId === peer.peerId ? peer : room.self;
          const peers = room.peers.map((p) => (p.peerId === peer.peerId ? peer : p));
          return { ...room, self, peers };
        });
        // 这条广播里也带着共享状态（房主转移就走这里），一并同步。
        // 自己的状态由本地维护，不信服务端回灌的那一份。
        if (this.#state.room?.self.peerId !== peer.peerId) {
          this.#setRemoteSharing(peer.peerId, peer.sharing);
        }
      }),

      this.signaling.on('shareState', (state) => {
        this.#setRemoteSharing(state.peerId, state.sharing);
      }),

      // 观看者请求把「我 → 他」这一路提档。只动这一条链路，其他观看者不受影响。
      this.signaling.on('qualityRequest', (fromPeerId, payload) => {
        this.setQualityFor(fromPeerId, payload.level);
      }),
      this.signaling.on('viewQuality', (fromPeerId, payload) => {
        if (window.gameShare?.runtime !== 'tauri' || !this.#isMember(fromPeerId) || !isViewQualityPayload(payload)) return;
        if (payload.revision <= (this.#viewerQualityRequests.get(fromPeerId)?.revision ?? 0)) return;
        this.#viewerQualityRequests.set(fromPeerId, payload);
        void this.#mesh?.getLink(fromPeerId)?.setViewerQuality(payload.mode);
      }),
    ];
  }

  /* ---------------- 连接与房间 ---------------- */

  /** 每次断线探测一次，连接状态变化时丢弃旧结果。 */
  async #diagnoseUnreachable(transportHint: string, signal: AbortSignal): Promise<void> {
    const url = this.#serverUrl;
    const reach = await probeSignalingAddress(url, signal);

    if (signal.aborted) return;

    // 「这是不是我自己的隧道」：本机隧道开着时它的地址就是权威答案。
    // 判错的后果很具体 —— 客人会被叫去开隧道，而那毫无意义。
    const ownTunnel = await window.gameShare?.tunnel?.getStatus().catch(() => null);
    if (signal.aborted) return;
    const isOwnTunnel = ownTunnel?.url === url;

    const detail = mergeWithTransportError(transportHint, reach, url, { isOwnTunnel });
    this.#patch({
      connection: { ...this.#state.connection, detail, reach, isOwnTunnel },
    });

    if (reach === 'tunnel-gone') {
      this.pushLog('信令地址探测：Cloudflare 当前找不到可用隧道');
    }
  }

  configureMediaIp(address: string | null): void {
    if (this.#state.room) throw new Error('请先离开房间再修改媒体 IP。');
    this.#selectedMediaIp = address;
    this.#mediaBlocked = false;
  }

  stopMediaForAddress(reason: string): void {
    if (this.#mediaBlocked) return;
    this.#mediaBlocked = true;
    this.#teardownMesh();
    const links: Record<string, PeerLinkState> = {};
    for (const peer of this.#state.room?.peers ?? []) links[peer.peerId] = { state: 'failed', detail: reason, diagnosis: { kind: 'exhausted', summary: reason, detail: '房间信令保持连接；离开房间后重新选择媒体 IP。', candidates: '' } };
    this.#patch({ links, remoteStreams: {}, remoteTracks: {} });
    this.pushLog(reason);
  }

  connect(url?: string, lanOnly = false): void {
    this.#serverUrl = normalizeSignalingAddress(url ?? '');
    this.#lanOnly = lanOnly;
    this.signaling.connect(this.#serverUrl);
  }

  disconnect(): void {
    this.#roomRecovery = null;
    this.#clearMediaRecoveryTimer();
    this.#teardownMesh();
    this.stopShare();
    // 离场就把麦克风释放掉：房间都不在了还占着录音设备，托盘上的
    // 录音指示灯一直亮着，用户会以为程序在偷听。
    this.#stopMic('断开连接');
    this.signaling.disconnect();
    this.#patch({ room: null, links: {}, remoteStreams: {}, remoteTracks: {}, remoteSharing: {} });
  }

  async connectAndWait(url: string, lanOnly = true): Promise<void> {
    const target = normalizeSignalingAddress(url);
    if (this.signaling.connected && this.#serverUrl === target) {
      this.#lanOnly = lanOnly;
      return;
    }
    if (this.#state.room) throw new Error('请先离开当前房间再连接其他电脑');
    this.disconnect();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        this.disconnect();
        reject(new Error(`连接房间地址 ${target} 超时：请确认房主信令服务运行、邀请地址有效及防火墙允许；IP 地址需双方网络互通，外网入口需检查映射或隧道。此错误属于信令连接，与音视频策略分开检查。`));
      }, 12_000);
      const unsubscribe = this.signaling.on('state', (state) => {
        if (state !== 'connected') return;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      });
      this.connect(target, lanOnly);
    });
  }

  async createRoom(nickname: string, allowIpJoin = false): Promise<{ roomCode: string; self: PeerInfo; peers: PeerInfo[] }> {
    const data = await this.signaling.createRoom(nickname, allowIpJoin);
    this.#enterRoom(data.roomCode, data.self, data.peers, data.turn);
    saveNicknamePreference(nickname);
    this.pushLog(`房间已创建：${data.roomCode}`);
    this.#logTurnRelay(data.turn);
    return data;
  }

  async joinRoom(
    roomCode: string,
    nickname: string,
    joinByIp = false,
  ): Promise<{ roomCode: string; self: PeerInfo; peers: PeerInfo[] }> {
    const data = await this.signaling.joinRoom(roomCode, nickname, joinByIp);
    this.#enterRoom(data.roomCode, data.self, data.peers, data.turn);
    saveNicknamePreference(nickname);
    this.pushLog(`已加入房间：${data.roomCode}，当前 ${data.peers.length + 1} 人`);
    this.#logTurnRelay(data.turn);
    return data;
  }

  async leaveRoom(): Promise<void> {
    const recovery = this.#roomRecovery;
    this.#roomRecovery = null;
    this.#leavingRoom = true;
    this.#clearRoomMedia('离开房间');
    this.stopShare();
    try {
      if (recovery?.join) await recovery.join.catch(() => {});
      if (!recovery || this.signaling.connected) await this.signaling.leaveRoom();
    } catch (err) {
      if (!recovery || !(err instanceof SignalingError) || err.payload.code !== ProtocolErrorCode.NotInRoom) {
        throw err;
      }
    } finally {
      this.#leavingRoom = false;
      this.#clearRoomMedia('离开房间');
      this.stopShare();
      this.#patch({ room: null });
      this.pushLog('已离开房间');
    }
  }

  async #recoverRoom(): Promise<void> {
    const recovery = this.#roomRecovery;
    const room = this.#state.room;
    if (!recovery || !room) return;

    this.pushLog(`正在恢复房间：${room.roomCode}`);
    recovery.join = this.signaling.joinRoom(room.roomCode, room.self.nickname);
    let data: RoomJoinedPayload;
    try {
      data = await recovery.join;
    } catch (err) {
      // Another disconnect or an explicit leave invalidates this attempt.
      if (this.#roomRecovery !== recovery) return;
      const code = err instanceof SignalingError ? err.payload.code : undefined;
      if (code === ProtocolErrorCode.Internal || code === ProtocolErrorCode.AlreadyInRoom) {
        // A timed-out join may have reached the server even though its ack was lost.
        await this.signaling.leaveRoom().catch(() => {});
        if (this.#roomRecovery !== recovery) return;
      }
      this.#roomRecovery = null;
      const detail = code === ProtocolErrorCode.RoomNotFound
        ? `原房间 ${room.roomCode} 已失效，请重新创建或获取新邀请。`
        : `无法恢复房间 ${room.roomCode}：${err instanceof Error ? err.message : String(err)}。请重新加入。`;
      this.#clearRoomMedia('房间恢复失败');
      this.stopShare();
      this.#patch({ room: null, connection: { ...this.#state.connection, detail } });
      this.pushLog(detail);
      return;
    }
    if (this.#roomRecovery !== recovery) return;

    this.#roomRecovery = null;
    this.#enterRoom(data.roomCode, data.self, data.peers, data.turn);
    if (this.#state.sharing) {
      this.signaling.setSharing(true, qualityForResolution(this.#state.videoResolution));
    }
    this.pushLog(`已恢复房间：${data.roomCode}，当前 ${data.peers.length + 1} 人`);
  }

  /**
   * 进入房间时重建 Mesh。
   *
   * selfPeerId 必须等 create/join 的 ack 才知道，而 PeerLink 的
   * 「谁当主动方」要靠它判定，所以 MeshManager 只能在这个时点构造，
   * 不能提前建好再补 selfPeerId。
   */
  #enterRoom(roomCode: string, self: PeerInfo, peers: PeerInfo[], turn?: TurnRelayPayload): void {
    this.#clearMediaRecoveryTimer();
    this.#teardownMesh();

    // 服务端在建房 / 加入的 ack 里已经把成员连同 `sharing` 一起带回来了，
    // 这里必须照着初始化一遍。不读它的后果实测踩到过：**后加入的人看谁都是
    // 「未共享」** —— 对方明明正在推流、格子里的画面还在动，标签却说没共享，
    // 而且这要等对方手动切一次共享状态才会自愈。
    const remoteSharing: Record<string, boolean> = {};
    for (const peer of peers) {
      if (peer.sharing) remoteSharing[peer.peerId] = true;
    }

    this.#patch({
      room: { roomCode, self, peers },
      connection: { ...this.#state.connection, detail: '' },
      links: {},
      remoteStreams: {},
      remoteTracks: {},
      remoteSharing,
    });
    this.#syncMesh(turn);
    this.signaling.activateRoom();
    if (this.#state.micPreferred && !this.mic.live) {
      const deviceId = globalThis.window?.gameShare?.runtime === 'tauri'
        ? readAudioDevicePreferences().inputDeviceId
        : undefined;
      // 开启失败由语音面板显示，房间仍可正常使用。
      void this.#startMic(deviceId).catch(() => undefined);
    }
  }

  /**
   * 记一句「本次有没有 TURN 兜底」。
   *
   * 为什么必须显式记：TURN 只在**直连失败后**才起作用，平时完全看不出它在不在。
   * 用户（或我们自己）遇到连不上时，第一句要问的是「有 TURN 吗」——
   * 答不出这个问题就只能靠猜。信令没配 TURN 也是同一回事：
   * 那时界面上一片安静，谁也不知道兜底根本不存在。
   */
  #logTurnRelay(turn?: TurnRelayPayload): void {
    if (!turn) {
      this.pushLog('无 TURN 中继：本次按纯 P2P，两端都在对称 NAT / CGNAT 时会连不通');
      return;
    }
    const minutes = Math.round((turn.expiresAt - Date.now()) / 60_000);
    this.pushLog(
      `TURN 中继已就绪（${turn.urls.length} 条地址，凭证约 ${minutes} 分钟后过期）：` +
        turn.urls.join(' '),
    );
  }

  #syncMesh(turn?: TurnRelayPayload): void {
    const room = this.#state.room;
    if (!room || this.#mediaBlocked || this.#roomRecovery || this.#leavingRoom) return;

    if (!this.#mesh) {
      this.#mesh = new MeshManager({
        signaling: this.signaling,
        videoBitrateLimit: this.#state.videoBitrateLimit,
        videoResolution: this.#state.videoResolution,
        sharePriority: this.#state.sharePriority,
        // UU/LAN uses reachable local and virtual adapter candidates, avoiding public STUN/TURN routes.
        selectedMediaIp: this.#selectedMediaIp,
        iceServers: this.#lanOnly || this.#selectedMediaIp ? [] : buildIceServers({ turn: turn ? shareTurn(turn) : undefined }),
        selfPeerId: room.self.peerId,
        getSourceHeight: () => this.capture.sourceHeight,
        getSourceWidth: () => this.capture.sourceWidth,
        onLinkStateChange: (peerId, state, detail) => {
          // 对端已离开房间时，链路拆除过程中的 'closed' 回调会晚于 #prunePeer，
          // 照单收下就等于把刚删掉的条目又塞回 state —— UI 上会永远留着一个
          // 「已断开」的幽灵格子，而且它再也不会消失。
          // 成员列表是链路归属的唯一依据：不在列表里的对端，状态变化一律丢弃。
          if (!this.#isMember(peerId)) return;
          this.#patch({
            links: {
              ...this.#state.links,
              // 诊断在这里现取：它是链路的派生属性，写进 state 的那一刻
              // 就是那一份真实值。存在 state 里而不是每次渲染现算，
              // 是为了让 React 靠引用变化判断更新（下面注释有说明）。
              [peerId]: { state, detail: detail ?? '', diagnosis: this.#linkDiagnosisOf(peerId) },
            },
          });
        },
        onRemoteStream: (peerId, stream) => {
          this.#patch({ remoteStreams: { ...this.#state.remoteStreams, [peerId]: stream } });
        },
        onRemoteTracks: (peerId, tracks) => {
          // 同样按成员列表过滤：链路拆除后的收尾回调会把已经离开的人写回来
          if (!this.#isMember(peerId)) return;
          this.#patch({ remoteTracks: { ...this.#state.remoteTracks, [peerId]: tracks } });
        },
        onError: (peerId, err) => {
          this.pushLog(`[链路 ${peerId}] ${err.message}`);
        },
        log: (line) => this.pushLog(line),
      });
      this.#mesh.attach();

      // 帧率偏好可能先于进房被修改（那时 Mesh 还不存在，setShareFps 只写进了
      // state）。state.shareFps 是唯一偏好来源，Mesh 建好后立即补应用 ——
      // 否则「先改偏好后进房」的顺序会静默丢设置。
      this.#mesh.setUserFps(this.#state.shareFps);

      // 允许先开麦 / 先开始共享再进房间：此时链路还不存在，等 Mesh 建好后补挂一次。
      // 三条轨分别判断，互不牵连（麦克风与共享的先后顺序是任意的）。
      this.#pushLocalTracksToMesh();
    }

    this.#mesh.syncPeers([room.self.peerId, ...room.peers.map((p) => p.peerId)]);
    this.setIncomingSharePauses(this.#incomingSharePauses);
    for (const [peerId, { mode }] of this.#viewerQualityRequests) {
      void this.#mesh.getLink(peerId)?.setViewerQuality(mode);
    }

    // 诊断轮询跟着 Mesh 走：Mesh 重建时旧定时器必须掐掉，否则会出现两个轮询
    // 同时往同一个 state 写 —— 表现为诊断偶尔"跳"回去。
    this.#startDiagnosisPolling();
  }

  setIncomingSharePauses(pauses: ReadonlyMap<string, ShareReceptionPause>): void {
    this.#incomingSharePauses = pauses;
    for (const [peerId, link] of this.#mesh?.links ?? []) {
      link.setIncomingSharePause(pauses.get(peerId) ?? null);
    }
  }

  /** 把当前真实存在的本地轨补挂到 Mesh 上（进房 / 重建 Mesh 后用） */
  #pushLocalTracksToMesh(): void {
    const mesh = this.#mesh;
    if (!mesh) return;
    const video = this.capture.stream?.getVideoTracks()[0] ?? null;
    if (video) mesh.setLocalTrack('video', video);
    if (this.#state.appAudioEnabled) {
      const appAudio = this.capture.stream?.getAudioTracks()[0] ?? null;
      if (appAudio) mesh.setLocalTrack('appAudio', appAudio);
    }
    if (this.mic.live) mesh.setLocalTrack('voice', this.mic.track);
  }

  /**
   * 该 peerId 是否还在当前房间里。
   *
   * 用来挡住「链路拆除时的收尾回调」：那些回调发生在成员已被移除之后，
   * 若不拦截就会把已经删掉的状态重新写回来。
   */
  /**
   * 某条链路此刻的归因。链路不在时给一个中性值而不是抛 ——
   * 调用方都是「顺手取一下」，为拿不到而抛异常只会把整条渲染路径搞崩。
   */
  #linkDiagnosisOf(peerId: string): LinkDiagnosis {
    const link = this.#mesh?.getLink(peerId);
    if (link) return link.diagnosis;
    return { kind: 'connecting', summary: '正在连接…', detail: '', candidates: '' };
  }

  /**
   * 定时刷新诊断。
   *
   * **为什么必须轮询，不能只靠 `onLinkStateChange`**：自愈的重试进度
   * （attempts / scheduled / pending）会在**状态不变**的情况下推进 ——
   * `disconnected` 连着来几次，每次都进 `onLinkStateChange`，但退避档位、
   * 重试次数都在变；而 `punching → punching` 之间界面看不出区别，
   * 用户却需要看到「正在第 2 次重试」。
   *
   * 间隔取 1s：退避最快的一档是 10s，再密也没意义；而自愈最慢的一档 60s，
   * 1s 轮询足以跟上。
   *
   * **只在值真的变了时才 patch**：否则 1 秒一次 `#patch` 会让整个 state
   * 换新引用 → 所有订阅者重渲染 → 拆分布局的帧泵白跑。
   * 连接正常时（diagnosis.kind === 'ok'）直接跳过，连比较都省了。
   */
  #startDiagnosisPolling(): void {
    this.#stopDiagnosisPolling();
    this.#diagnosisTimer = setInterval(() => {
      const room = this.#state.room;
      if (!room || !this.#mesh) return;

      const peers = [room.self.peerId, ...room.peers.map((p) => p.peerId)];
      let changed = false;
      const next: Record<string, PeerLinkState> = { ...this.#state.links };

      for (const peerId of peers) {
        const cur = next[peerId];
        if (!cur || cur.diagnosis.kind === 'ok') continue;
        const fresh = this.#linkDiagnosisOf(peerId);
        // 引用比较：诊断是个小对象，逐字段比反而更啰嗦，
        // 而它每次都是新生成的 —— 只有真变了才会不等。
        if (
          fresh.kind !== cur.diagnosis.kind ||
          fresh.summary !== cur.diagnosis.summary ||
          fresh.detail !== cur.diagnosis.detail
        ) {
          next[peerId] = { ...cur, diagnosis: fresh };
          changed = true;
        }
      }

      if (changed) this.#patch({ links: next });
    }, DIAGNOSIS_POLL_MS);
  }

  #stopDiagnosisPolling(): void {
    if (this.#diagnosisTimer !== null) {
      clearInterval(this.#diagnosisTimer);
      this.#diagnosisTimer = null;
    }
  }

  /** 把某位成员此刻在不在房间（重连/离开时重新判定） */
  #isMember(peerId: string): boolean {
    const room = this.#state.room;
    if (!room) return false;
    return room.self.peerId === peerId || room.peers.some((p) => p.peerId === peerId);
  }

  /**
   * 记录「某位成员此刻是否在共享」。
   *
   * 表 false 的方式是**删掉这个键**，而不是存一个 false —— 这样
   * `remoteSharing[id]` 的真值判断和成员清理是同一件事，不会留下
   * 「键还在、值是 false」的中间态。
   *
   * 三个入口都汇到这里：进房时的成员快照（见 `#enterRoom`）、
   * `shareState` 广播、`peerUpdated`（房主转移会重新广播整个 PeerInfo）。
   */
  #setRemoteSharing(peerId: string, sharing: boolean): void {
    if (this.#state.room?.self.peerId === peerId) return;
    if (!this.#isMember(peerId)) return;
    const next = { ...this.#state.remoteSharing };
    if (sharing) next[peerId] = true;
    else delete next[peerId];
    this.#patch({ remoteSharing: next });
  }

  #prunePeer(peerId: string): void {
    this.#requestedViewQuality.delete(peerId);
    this.#viewerQualityRequests.delete(peerId);
    const links = { ...this.#state.links };
    const remoteStreams = { ...this.#state.remoteStreams };
    const remoteTracks = { ...this.#state.remoteTracks };
    const remoteSharing = { ...this.#state.remoteSharing };
    delete links[peerId];
    delete remoteStreams[peerId];
    delete remoteTracks[peerId];
    delete remoteSharing[peerId];
    this.#patch({ links, remoteStreams, remoteTracks, remoteSharing });
  }

  #teardownMesh(): void {
    this.#requestedViewQuality.clear();
    this.#viewerQualityRequests.clear();
    // 轮询必须在 Mesh 置空**之前**停：否则那一秒里定时器醒来，
    // `this.#mesh` 已是 null，`getDiagnoses()` 拿不到东西，会把诊断刷成默认值。
    this.#stopDiagnosisPolling();
    this.#mesh?.close();
    this.#mesh = null;
  }

  #clearMediaRecoveryTimer(): void {
    if (this.#mediaRecoveryTimer !== null) clearTimeout(this.#mediaRecoveryTimer);
    this.#mediaRecoveryTimer = null;
  }

  #clearRoomMedia(reason: string): void {
    this.#clearMediaRecoveryTimer();
    this.#teardownMesh();
    this.#stopMic(reason);
    this.#patch({ links: {}, remoteStreams: {}, remoteTracks: {}, remoteSharing: {} });
  }

  /* ---------------- 麦克风（Voice Track） ---------------- */

  /**
   * 开 / 关麦克风。与共享完全解耦：开关它不动画面，也不动应用声音。
   *
   * 开启失败时会**抛错**并且把原因留在 `state.micError` 里。刻意不做
   * 「失败就静音继续」那种降级 —— 用户以为自己在说话、对面什么都听不到，
   * 比直接报错难查得多。
   */
  async setMicEnabled(enabled: boolean, deviceId?: string): Promise<void> {
    if (this.#state.micPreferred !== enabled) {
      saveVoicePreferences({ micEnabled: enabled });
      this.#patch({ micPreferred: enabled });
    }
    if (!enabled) {
      this.#stopMic('用户关闭');
      return;
    }
    await this.#startMic(deviceId);
  }

  async #startMic(deviceId?: string): Promise<void> {
    if (this.#micStarting || (this.mic.live && deviceId === undefined)) return;

    const request = ++this.#micRequest;
    const switchingDevice = this.mic.live;
    this.#micStarting = true;
    try {
      const track = await this.mic.start(deviceId);
      if (request !== this.#micRequest) return;
      // 按住模式先静音再挂轨，避免初始化时将真实声音发出去。
      track.enabled = false;
      // 先挂轨再报状态：反过来会出现「界面说开着、实际还没挂上」的窗口
      this.#mesh?.setLocalTrack('voice', track);
      const settings = this.mic.settings;
      this.#patch({ micEnabled: true, micError: null, micSettings: settings });
      this.#applyVoiceGate();
      this.pushLog(
        `麦克风已开启（回声消除=${yesNo(settings?.echoCancellation)}，` +
          `降噪=${yesNo(settings?.noiseSuppression)}，自动增益=${yesNo(settings?.autoGainControl)}）`,
      );
    } catch (err) {
      if (request !== this.#micRequest) return;
      const message = err instanceof Error ? err.message : String(err);
      if (switchingDevice && this.mic.live) {
        this.#patch({ micError: message });
        throw err;
      }
      this.mic.stop();
      this.#mesh?.setLocalTrack('voice', null);
      this.#patch({ micEnabled: false, micTransmitting: false, micError: message, micSettings: null });
      this.pushLog(`麦克风开启失败：${message}`);
      throw err;
    } finally {
      if (request === this.#micRequest) this.#micStarting = false;
    }
  }

  /** 关麦的内部实现：真正释放设备。所有「非用户主动」的关闭路径也走这里。 */
  #stopMic(reason: string): void {
    this.#micRequest++;
    this.#micStarting = false;
    this.#voiceHeld = { button: false, keyboard: false };
    const wasEnabled = this.mic.live || this.#state.micEnabled;
    if (this.mic.track) this.mic.track.enabled = false;
    this.mic.stop();
    this.#mesh?.setLocalTrack('voice', null);
    if (wasEnabled || this.#state.micTransmitting || this.#state.micError) {
      this.#patch({ micEnabled: false, micTransmitting: false, micSettings: null, micError: null });
    }
    if (wasEnabled) this.pushLog(`麦克风已关闭（${reason}）`);
  }

  setVoiceMode(mode: VoiceMode): void {
    if (mode !== 'continuous' && mode !== 'push-to-talk') return;
    this.#voiceHeld = { button: false, keyboard: false };
    this.#patch({ voiceMode: mode });
    this.#applyVoiceGate();
  }

  setVoiceHeld(source: 'button' | 'keyboard', held: boolean): void {
    if (this.#state.voiceMode !== 'push-to-talk' || !this.#state.micEnabled || !this.#state.room) held = false;
    this.#voiceHeld[source] = held;
    this.#applyVoiceGate();
  }

  clearVoiceHolds(): void {
    this.#voiceHeld = { button: false, keyboard: false };
    this.#applyVoiceGate();
  }

  #applyVoiceGate(): void {
    const transmitting = this.mic.live && this.#state.micEnabled &&
      (this.#state.voiceMode === 'continuous' || Boolean(this.#state.room && (this.#voiceHeld.button || this.#voiceHeld.keyboard)));
    if (this.mic.track) this.mic.track.enabled = transmitting;
    if (this.#state.micTransmitting !== transmitting) this.#patch({ micTransmitting: transmitting });
  }

  /* ---------------- 应用声音（App Audio Track） ---------------- */

  async selectApplicationAudio(source: number | 'system'): Promise<void> {
    const { track } = await this.capture.selectApplicationAudio(source, () => this.stopApplicationAudio());
    if (this.capture.audioTrack !== track) return;
    const enabled = !this.#appAudioMuted;
    this.#mesh?.setLocalTrack('appAudio', enabled ? track : null);
    this.#patch({
      appAudioEnabled: enabled, hasAudio: true, audioMode: this.capture.lastAudioMode,
      audioApplication: this.capture.audioApplication, audioFailure: null,
    });
    if (source === 'system') this.pushLog('音频来源 → 系统声音（排除 GameShare）');
  }

  stopApplicationAudio(): void {
    if (!this.capture.stopApplicationAudio()) return;
    this.#mesh?.setLocalTrack('appAudio', null);
    this.#patch({ appAudioEnabled: false, hasAudio: false, audioMode: null, audioApplication: null });
  }

  /** 静音只暂停发送。共享期间即使暂时没有音轨，也要记住用户的静音选择。 */
  setAppAudioEnabled(enabled: boolean): void {
    const track = this.capture.audioTrack;
    if (enabled && !track) {
      this.pushLog('这次共享没有可用的应用声音轨（采集时就没拿到），无法单独开启');
      if (this.#state.appAudioEnabled) this.#patch({ appAudioEnabled: false });
      return;
    }

    this.#appAudioMuted = !enabled;
    if (this.#state.appAudioEnabled === enabled) return;
    this.#mesh?.setLocalTrack('appAudio', enabled ? track : null);
    this.#patch({ appAudioEnabled: enabled });
    this.pushLog(enabled ? '已开启应用声音（画面不受影响）' : '已关闭应用声音（画面继续共享）');
  }

  /**
   * 用户对「音频采集失败」做出了选择（继续无声共享）——收起告警。
   *
   * 只清 `audioFailure`，不动共享状态：画面与麦克风该怎么跑还怎么跑。
   * 换模式 / 停止共享这两个选项走的是各自完整的流程，不经过这里。
   */
  acknowledgeAudioFailure(): void {
    if (!this.#state.audioFailure) return;
    this.#patch({ audioFailure: null });
  }

  /* ---------------- 共享 ---------------- */

  async startShare(options: StartShareOptions = {}): Promise<void> {
    // 换源（或共享中改音频模式）的时序是「先采新，成了再换轨」：
    //
    // CaptureManager.startDisplay 内部在新采集**成功之后**才停掉旧采集（stop 旧 → adopt 新），
    // 失败时旧采集原封不动 —— 所以这里什么都不用先停。旧画面/旧声音会一直推到
    // 新轨挂上那一刻，中途不会黑一下；新采集失败则保留原共享，错误交给 UI 提示，
    // **绝不回滚成「未共享」** —— 任务书原话：「不要直接结束整个屏幕共享」。
    //
    // （旧轨的摘除动作在下面成功分支里做：startDisplay 返回时旧轨已 ended，
    // setLocalTrack 换上新轨的同时旧轨就从 sender 上离开了。）
    const wasSharing = this.#state.sharing;

    const frameRate = this.#state.shareFps;
    let stream: MediaStream;
    try {
      if (options.testPattern) {
        stream = this.capture.startTestPattern({
          label: options.label ?? 'TEST',
          width: options.width,
          height: options.height,
          fps: options.fps,
          toneHz: options.toneHz,
          toneGain: options.toneGain,
        });
      } else if (options.sourceId) {
        stream = await this.capture.startDisplay(options.sourceId, {
          withAudio: options.withAudio,
          audioMode: options.audioMode,
          frameRate,
        });
        // 选源期间可能修改了偏好，把最新上限补到新轨上。
        if (frameRate !== this.#state.shareFps) this.#updateCaptureFrameRate(this.#state.shareFps);
      } else {
        throw new CaptureError('未指定采集源');
      }
    } catch (err) {
      if (wasSharing && err instanceof CaptureSelectionCancelled) throw err;
      if (wasSharing) {
        // 换源失败：旧采集毫发无损，状态一个字都不改，画面继续。
        this.pushLog(
          `切换共享源失败，已保留原共享：${err instanceof Error ? err.message : String(err)}`,
        );
      } else {
        this.pushLog(`开始共享失败：${err instanceof Error ? err.message : String(err)}`);
      }
      throw err;
    }

    if (this.capture.stream !== stream) return;
    const track = stream.getVideoTracks()[0] ?? null;
    const appAudio = stream.getAudioTracks()[0] ?? null;
    const appAudioEnabled = appAudio !== null && !this.#appAudioMuted;
    // 画面切换后替换发送轨，声音沿用原轨和静音状态。
    this.#mesh?.setLocalTrack('video', track);
    this.#mesh?.setLocalTrack('appAudio', appAudioEnabled ? appAudio : null);
    if (!wasSharing) {
      this.signaling.setSharing(true, qualityForResolution(this.#state.videoResolution));
    }
    const autoCaptureAudio = window.gameShare?.runtime === 'tauri' &&
      !options.testPattern && options.withAudio !== false && options.audioMode !== 'none' && !appAudio;
    const failure = this.capture.audioFailure;
    this.#patch({
      sharing: true,
      captureLabel: this.capture.sourceLabel,
      hasAudio: appAudio !== null,
      appAudioEnabled,
      audioApplication: this.capture.audioApplication,
      audioMode: this.capture.lastAudioMode,
      audioFailure: failure,
    });
    this.pushLog(
      `开始共享：${this.capture.sourceLabel ?? '未知源'}（${this.capture.settings?.width ?? '?'}x${
        this.capture.settings?.height ?? '?'
      }，源高 ${this.capture.sourceHeight ?? '?'}，${appAudioEnabled ? '含应用声音' : appAudio ? '应用声音已静音' : '无声音'}）`,
    );
    if (failure) {
      this.pushLog(`应用声音未采到，已降级为无声画面：${failure.message}`);
    }
    if (autoCaptureAudio && track) {
      try {
        await this.selectApplicationAudio('system');
      } catch (error) {
        if (this.capture.stream !== stream || track.readyState !== 'live' || this.capture.audioTrack) return;
        const message = error instanceof Error ? error.message : String(error);
        this.#patch({ audioFailure: { message, failedMode: 'system', suggestion: null } });
        this.pushLog(`自动采集系统声音失败：${message}`);
      }
    }
  }

  /**
   * 停止共享，并让对端知道。
   *
   * 对端只能靠 `shareState` 判断你还在不在共享，漏发这条通知的话它会挂着一个
   * 永远收不到画面的「共享中」，而且在对端主动离开房间之前不会自愈。
   * （早先这里写的是 `reason === 'user'`，把 'source-closed' 一起漏掉了 ——
   * 用户关掉被共享的窗口后，对端就会永久停在「共享中」。）
   *
   * 换源不经过这里，见 startShare：它自己静默停旧源，避免中间闪一帧「未共享」。
   *
   * ⚠️ **只摘 video 与 appAudio，不碰 voice。** 停止共享不等于挂电话 ——
   * 语音通话与屏幕共享是两件独立的事，顺手把人家麦克风关掉是 bug。
   */
  stopShare(reason: 'user' | 'source-closed' = 'user'): void {
    this.#appAudioMuted = false;
    if (!this.#state.sharing && !this.capture.stream) return;
    this.capture.stop();
    this.#mesh?.setLocalTrack('video', null);
    this.#mesh?.setLocalTrack('appAudio', null);
    this.signaling.setSharing(false);
    this.#patch({
      sharing: false,
      captureLabel: null,
      hasAudio: false,
      appAudioEnabled: false,
      audioApplication: null,
      audioMode: null,
      audioFailure: null,
    });
    this.pushLog(`已停止共享（${reason}）`);
  }

  /** 兼容旧客户端请求，只回报本机统一选择的发送档位。 */
  setQualityFor(peerId: string, _requestedLevel: QualityLevel): void {
    const level = qualityForResolution(this.#state.videoResolution);
    const ok = this.#mesh?.setQualityFor(peerId, level) ?? false;
    if (ok) {
      this.signaling.notifyQualityChanged(peerId, level);
    }
  }

  /** 作为观看者，向某位发送方请求画质 */
  requestQualityFrom(peerId: string, level: QualityLevel): void {
    this.signaling.requestQuality(peerId, level);
  }

  setViewQuality(requests: Map<string, ViewQualityMode>): void {
    if (!this.#state.room || !this.signaling.connected || this.#roomRecovery || this.#leavingRoom) return;

    for (const [peerId, previous] of this.#requestedViewQuality) {
      const next = requests.get(peerId);
      // Old peers and relays recognize default but may ignore a new float mode.
      if (this.#isMember(peerId) && (!next || (previous === 'thumbnail' && next !== previous))) {
        this.signaling.requestViewQuality(peerId, 'default', ++this.#viewQualityRevision);
      }
    }
    for (const [peerId, mode] of requests) {
      if (this.#requestedViewQuality.get(peerId) !== mode) {
        this.signaling.requestViewQuality(peerId, mode, ++this.#viewQualityRevision);
      }
    }
    this.#requestedViewQuality = requests;
  }

  /** Apply the sender's resolution to every outgoing viewer link. */
  setVideoResolution(value: VideoResolution): void {
    const height = normalizeVideoResolution(value);
    if (this.#state.videoResolution === height) return;
    this.#patch({ videoResolution: height });
    this.#mesh?.setVideoResolution(height);
    if (this.#state.sharing) this.signaling.setSharing(true, qualityForResolution(height));
    this.pushLog(`发送分辨率 → ${height}p（手动，所有观看者）`);
  }

  /** Set the local video encoder cap for each outgoing viewer link. */
  setVideoBitrateLimit(value: number | null): void {
    const limit = normalizeVideoBitrateLimit(value);
    if (this.#state.videoBitrateLimit === limit) return;
    this.#patch({ videoBitrateLimit: limit });
    this.#mesh?.setVideoBitrateLimit(limit);
    this.pushLog(`每路视频码率上限 → ${limit === null ? '自动' : `${limit / 1_000_000} Mbps`}`);
  }


  /**
   * 设置共享帧率（30/60/120）。
   *
   * 帧率是**采集源的全局属性**（所有链路共用同一路采集），所以是本机设置，
   * 不走观看者请求那条信令。共享中更新实际捕获轨和发送端的帧率上限，未共享时
   * 只记偏好，等下一次 startShare 应用。
   */

  setShareFps(fps: number): void {
    if (this.#state.shareFps === fps) return;
    this.#patch({ shareFps: fps });
    this.pushLog(`共享帧率 → ${fps}`);
    this.#mesh?.setUserFps(fps);
    this.#updateCaptureFrameRate(fps);
  }

  setSharePriority(priority: SharePriority): void {
    if (this.#state.sharePriority === priority) return;
    saveSharePriority(priority);
    this.#patch({ sharePriority: priority });
    this.#mesh?.setSharePriority(priority);
  }

  #updateCaptureFrameRate(fps: number): void {
    const track = this.capture.track;
    void this.capture.setDisplayFrameRate(fps).catch((error: unknown) => {
      if (track !== this.capture.track || fps !== this.#state.shareFps) return;
      this.pushLog(`无法更新捕获帧率上限：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /* ---------------- 只读派生 ---------------- */

  /**
   * 远端某位成员某条轨的轨道对象。
   *
   * 界面上要「只静音他的游戏声、留着他的语音」就必须走这里 ——
   * 从 `remoteStreams[peerId].getAudioTracks()` 按下标取是错的，
   * 下标顺序在轨道增删后会变。
   */
  remoteTrackOf(peerId: string, role: TrackRole): MediaStreamTrack | null {
    return this.#state.remoteTracks[peerId]?.[role] ?? null;
  }

  /** 彻底释放：解绑信令订阅、关闭链路、停止采集与麦克风 */
  dispose(): void {
    this.#roomRecovery = null;
    this.#clearMediaRecoveryTimer();
    this.#disconnectProbe?.abort();
    this.#disconnectProbe = null;
    for (const off of this.#unsubscribe) off();
    this.#unsubscribe = [];
    this.#teardownMesh();
    this.capture.stop();
    this.#stopMic('退出应用');
    this.signaling.disconnect();
    this.#listeners.clear();
  }

  memberOf(peerId: string): PeerInfo | undefined {
    const room = this.#state.room;
    if (!room) return undefined;
    if (room.self.peerId === peerId) return room.self;
    return room.peers.find((p) => p.peerId === peerId);
  }

  static describeError(err: unknown): string {
    if (err instanceof SignalingError) return `${err.payload.code} ${err.message}`;
    if (err instanceof Error) return err.message;
    return String(err);
  }
}

/** 把可选布尔渲染成日志里的「开 / 关 / 未知」 */
function yesNo(value: boolean | null | undefined): string {
  if (value === true) return '开';
  if (value === false) return '关';
  return '未知';
}
