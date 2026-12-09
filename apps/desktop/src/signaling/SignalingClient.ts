import {
  ClientEvent,
  DEFAULT_QUALITY,
  ProtocolErrorCode,
  ServerEvent,
  type AckResponse,
  type CreateRoomPayload,
  type ErrorPayload,
  type HeartbeatAckPayload,
  type IceCandidatePayload,
  type JoinRoomPayload,
  type LeaveRoomAckData,
  type PeerInfo,
  type PeerJoinedPayload,
  type PeerLeftPayload,
  type PeerUpdatedPayload,
  type QualityChangedPayload,
  type QualityChangedRequest,
  type QualityLevel,
  type QualityRequestPayload,
  type RoomCreatedPayload,
  type RoomJoinedPayload,
  type ShareStartedPayload,
  type ShareStatePayload,
  type ShareStoppedPayload,
  type SignalEnvelope,
  type ViewQualityMode,
  type ViewQualityPayload,
  type WebRtcAnswerPayload,
  type WebRtcOfferPayload,
} from '@game-share/protocol';
import { HEARTBEAT_INTERVAL_MS } from '@game-share/shared';
import { io, type Socket } from 'socket.io-client';

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected';

/** request() 的超时时间：ack 迟迟不回就当作失败，避免 UI 卡在 loading */
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING_ROOM_EVENTS = 256;

/**
 * 把引擎层的连接错误翻译成「照着做就能修好」的提示。
 *
 * Socket.IO 的 `connect_error` 原文是 `xhr poll error` / `websocket error`
 * 这类运输层术语，看的人根本不知道它其实只有一个含义：请求压根没到服务器。
 *
 * 三种地址要分开说，因为「照着做」的动作完全不同：
 * - 隧道地址：那是给对面填的。本机填自己的隧道地址虽然也能绕回来，但隧道
 *   一旦关了（或对面填的时候你还没开），表现就是连不上 —— 原先这里一句
 *   「执行 npm run serve」既是误导，打包版用户也根本没有 npm 可用。
 * - 本机地址：创建房间时会启动服务，连接失败时应重试创建并检查端口。
 * - 其他地址：动作是「确认对方开着服务、地址没抄错、防火墙放行」。
 */
function describeConnectError(err: Error, url: string): string {
  const raw = err.message || '(空)';
  const cause = /timeout/i.test(raw) ? '响应超时，多半是被防火墙拦了' : '连不上';
  const tail = `原始错误：${raw}`;

  if (/trycloudflare\.com/i.test(url)) {
    return `连不上 ${url}：${cause}。请让房主确认邀请网址仍可用，或重新发送邀请。${tail}`;
  }

  if (/localhost|127\.0\.0\.1|\[::1\]/i.test(url)) {
    return `连不上 ${url}：${cause}。请重试创建房间，或检查本机信令端口。${tail}`;
  }

  return (
    `连不上 ${url}：${cause}。确认对方已经启动信令服务、地址没抄错，` +
    `跨机连接还要确认 Windows 防火墙已放行。${tail}`
  );
}

export interface SignalingEvents {
  state: (state: ConnectionState, detail?: string) => void;
  error: (error: ErrorPayload) => void;
  peerJoined: (peer: PeerInfo) => void;
  peerLeft: (peerId: string, reason: string) => void;
  peerUpdated: (peer: PeerInfo) => void;
  shareState: (state: ShareStatePayload) => void;
  /** 到信令服务器的应用层 RTT（毫秒） */
  heartbeat: (rttMs: number) => void;
  offer: (fromPeerId: string, payload: WebRtcOfferPayload) => void;
  answer: (fromPeerId: string, payload: WebRtcAnswerPayload) => void;
  iceCandidate: (fromPeerId: string, payload: IceCandidatePayload) => void;
  qualityRequest: (fromPeerId: string, payload: QualityRequestPayload) => void;
  qualityChanged: (fromPeerId: string, payload: QualityChangedPayload) => void;
  viewQuality: (fromPeerId: string, payload: ViewQualityPayload) => void;
}

export class SignalingError extends Error {
  readonly payload: ErrorPayload;

  constructor(payload: ErrorPayload) {
    super(payload.message);
    this.name = 'SignalingError';
    this.payload = payload;
  }
}

export class SignalingClient {
  #socket: Socket | null = null;
  #roomSocketId: string | undefined;
  #pendingRoomEvents: Array<() => void> | null = null;
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  /* ---------------- 事件订阅 ---------------- */

  on<K extends keyof SignalingEvents>(event: K, handler: SignalingEvents[K]): () => void {
    const key = event as string;
    let set = this.#listeners.get(key);
    if (!set) {
      set = new Set();
      this.#listeners.set(key, set);
    }
    const wrapped = handler as unknown as (...args: unknown[]) => void;
    set.add(wrapped);
    return () => {
      set.delete(wrapped);
    };
  }

  #emit<K extends keyof SignalingEvents>(event: K, ...args: Parameters<SignalingEvents[K]>): void {
    const set = this.#listeners.get(event as string);
    if (!set) return;
    for (const handler of set) {
      try {
        (handler as (...a: unknown[]) => void)(...args);
      } catch (err) {
        console.error(`[SignalingClient] 事件处理器抛出异常 event=${String(event)}`, err);
      }
    }
  }

  /* ---------------- 连接 ---------------- */

  get connected(): boolean {
    return this.#socket?.connected ?? false;
  }

  connect(url: string): void {
    this.disconnect();
    this.#emit('state', 'connecting');

    const socket = io(url, {
      reconnection: true,
      reconnectionDelay: 1_000,
      reconnectionDelayMax: 5_000,
      reconnectionAttempts: Infinity,
    });

    this.#socket = socket;
    this.#bind(socket, url);
  }

  disconnect(): void {
    this.#roomSocketId = undefined;
    this.#pendingRoomEvents = null;
    this.#stopHeartbeat();
    if (this.#socket) {
      this.#socket.removeAllListeners();
      this.#socket.disconnect();
      this.#socket = null;
    }
    this.#emit('state', 'idle');
  }

  #bind(socket: Socket, url: string): void {
    socket.on('connect', () => {
      this.#emit('state', 'connected');
      this.#startHeartbeat();
    });

    socket.on('disconnect', (reason, description) => {
      this.#roomSocketId = undefined;
      this.#pendingRoomEvents = null;
      this.#stopHeartbeat();
      const transport = socket.io.engine.transport.name;
      const context = description && 'context' in description ? description.context : undefined;
      const closeCode = typeof CloseEvent !== 'undefined' && context instanceof CloseEvent
        ? `，关闭码 ${context.code}`
        : '';
      this.#emit('state', 'disconnected', `${reason}（${transport}${closeCode}）`);
    });

    socket.on('connect_error', (err: Error) => {
      this.#emit('state', 'disconnected', describeConnectError(err, url));
    });

    socket.on(ServerEvent.ProtocolError, (payload: ErrorPayload) => {
      this.#emit('error', payload);
    });

    socket.on(ServerEvent.PeerJoined, (p: PeerJoinedPayload) => this.#receiveRoomEvent('peerJoined', p.peer));
    socket.on(ServerEvent.PeerLeft, (p: PeerLeftPayload) =>
      this.#receiveRoomEvent('peerLeft', p.peerId, p.reason),
    );
    socket.on(ServerEvent.PeerUpdated, (p: PeerUpdatedPayload) =>
      this.#receiveRoomEvent('peerUpdated', p.peer),
    );

    socket.on(ServerEvent.ShareStarted, (p: ShareStatePayload) => this.#receiveRoomEvent('shareState', p));
    socket.on(ServerEvent.ShareStopped, (p: ShareStatePayload) => this.#receiveRoomEvent('shareState', p));

    // 以下三种为 P2P 信令，M1 起由 PeerManager 消费。
    // fromPeerId 只采信服务端注入的值。
    socket.on(ServerEvent.WebRtcOffer, (env: SignalEnvelope<WebRtcOfferPayload>) =>
      this.#receiveRoomEvent('offer', env.fromPeerId, env.payload),
    );
    socket.on(ServerEvent.WebRtcAnswer, (env: SignalEnvelope<WebRtcAnswerPayload>) =>
      this.#receiveRoomEvent('answer', env.fromPeerId, env.payload),
    );
    socket.on(ServerEvent.IceCandidate, (env: SignalEnvelope<IceCandidatePayload>) =>
      this.#receiveRoomEvent('iceCandidate', env.fromPeerId, env.payload),
    );
    socket.on(ServerEvent.QualityRequest, (env: SignalEnvelope<QualityRequestPayload>) =>
      this.#receiveRoomEvent('qualityRequest', env.fromPeerId, env.payload),
    );
    socket.on(ServerEvent.QualityChanged, (env: SignalEnvelope<QualityChangedPayload>) =>
      this.#receiveRoomEvent('qualityChanged', env.fromPeerId, env.payload),
    );
    socket.on(ServerEvent.ViewQuality, (env: SignalEnvelope<ViewQualityPayload>) =>
      this.#receiveRoomEvent('viewQuality', env.fromPeerId, env.payload),
    );
  }

  /* ---------------- 心跳 ---------------- */

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    void this.#beat();
    this.#heartbeatTimer = setInterval(() => void this.#beat(), HEARTBEAT_INTERVAL_MS);
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer !== null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  async #beat(): Promise<void> {
    const sentAt = Date.now();
    try {
      await this.#request<HeartbeatAckPayload>(ClientEvent.Heartbeat, { sentAt });
      this.#emit('heartbeat', Date.now() - sentAt);
    } catch {
      // 心跳失败无需额外处理：socket 自身的重连机制会触发 state 变更
    }
  }

  /* ---------------- 请求 ---------------- */

  #request<T>(event: string, payload: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const socket = this.#socket;
      if (!socket?.connected) {
        reject(
          new SignalingError({
            code: ProtocolErrorCode.Internal,
            message: '尚未连接到信令服务器',
          }),
        );
        return;
      }

      const socketId = socket.id;
      socket.timeout(REQUEST_TIMEOUT_MS).emit(
        event,
        payload,
        (err: Error | null, res: AckResponse<T> | undefined) => {
          if (this.#socket !== socket || !socket.connected || socket.id !== socketId) {
            reject(new SignalingError({
              code: ProtocolErrorCode.Internal,
              message: '信令连接已变更',
            }));
            return;
          }
          if (err) {
            reject(new SignalingError({ code: ProtocolErrorCode.Internal, message: `${event} 请求超时` }));
            return;
          }
          if (res?.ok) {
            if (event === ClientEvent.CreateRoom || event === ClientEvent.JoinRoom) {
              this.#roomSocketId = socketId;
            }
            resolve(res.data);
            return;
          }
          reject(
            new SignalingError(
              res?.error ?? { code: ProtocolErrorCode.Internal, message: '服务端返回了空响应' },
            ),
          );
        },
      );
    });
  }

  /* ---------------- 房间操作 ---------------- */

  async #requestRoom<T>(event: string, payload: unknown): Promise<T> {
    if (this.#pendingRoomEvents || this.#roomSocketId !== undefined) {
      throw new SignalingError({
        code: ProtocolErrorCode.AlreadyInRoom,
        message: '当前连接已在房间中或正在进入房间',
      });
    }
    const pending: Array<() => void> = [];
    this.#pendingRoomEvents = pending;
    try {
      const data = await this.#request<T>(event, payload);
      if (this.#pendingRoomEvents !== pending) {
        throw new SignalingError({ code: ProtocolErrorCode.Internal, message: '入房期间信令连接已变更' });
      }
      return data;
    } catch (err) {
      if (this.#pendingRoomEvents === pending) this.#pendingRoomEvents = null;
      throw err;
    }
  }

  #receiveRoomEvent<K extends keyof SignalingEvents>(event: K, ...args: Parameters<SignalingEvents[K]>): void {
    const pending = this.#pendingRoomEvents;
    if (pending) {
      if (pending.length < MAX_PENDING_ROOM_EVENTS) pending.push(() => this.#emit(event, ...args));
    } else if (this.#roomSocketId !== undefined) {
      this.#emit(event, ...args);
    }
  }

  /** 房间快照和 Mesh 都已就绪，可以按接收顺序补投先到的事件。 */
  activateRoom(): void {
    const pending = this.#pendingRoomEvents;
    this.#pendingRoomEvents = null;
    for (const deliver of pending ?? []) deliver();
  }

  createRoom(nickname: string, allowIpJoin = false): Promise<RoomCreatedPayload> {
    const payload: CreateRoomPayload = { nickname, allowIpJoin };
    return this.#requestRoom<RoomCreatedPayload>(ClientEvent.CreateRoom, payload);
  }

  joinRoom(roomCode: string, nickname: string, joinByIp = false): Promise<RoomJoinedPayload> {
    const payload: JoinRoomPayload = { roomCode, nickname, joinByIp };
    return this.#requestRoom<RoomJoinedPayload>(ClientEvent.JoinRoom, payload);
  }

  leaveRoom(): Promise<LeaveRoomAckData> {
    this.#roomSocketId = undefined;
    this.#pendingRoomEvents = null;
    return this.#request<LeaveRoomAckData>(ClientEvent.LeaveRoom, {});
  }

  /* ---------------- P2P 信令发送（M1 起使用） ---------------- */

  #emitToRoom(event: string, payload: unknown): void {
    const socket = this.#socket;
    // Socket.IO would otherwise buffer these messages for the next connection.
    if (socket?.connected && this.#roomSocketId === socket.id) socket.emit(event, payload);
  }

  sendOffer(targetPeerId: string, sdp: string): void {
    const payload: WebRtcOfferPayload = { targetPeerId, sdp, sdpType: 'offer' };
    this.#emitToRoom(ClientEvent.WebRtcOffer, payload);
  }

  sendAnswer(targetPeerId: string, sdp: string): void {
    const payload: WebRtcAnswerPayload = { targetPeerId, sdp, sdpType: 'answer' };
    this.#emitToRoom(ClientEvent.WebRtcAnswer, payload);
  }

  sendIceCandidate(targetPeerId: string, candidate: RTCIceCandidateInit): void {
    const payload: IceCandidatePayload = {
      targetPeerId,
      candidate: candidate.candidate ?? '',
      sdpMid: candidate.sdpMid ?? null,
      sdpMLineIndex: candidate.sdpMLineIndex ?? null,
      usernameFragment: candidate.usernameFragment ?? null,
    };
    this.#emitToRoom(ClientEvent.IceCandidate, payload);
  }

  /* ---------------- 共享状态广播（M1 起使用） ---------------- */

  setSharing(sharing: boolean, quality: QualityLevel = DEFAULT_QUALITY): void {
    if (sharing) {
      const payload: ShareStartedPayload = { quality };
      this.#emitToRoom(ClientEvent.ShareStarted, payload);
    } else {
      const payload: ShareStoppedPayload = { reason: 'user' };
      this.#emitToRoom(ClientEvent.ShareStopped, payload);
    }
  }

  /** viewer 请求 sender 把「指向自己这一路」提到指定档位 */
  requestQuality(targetPeerId: string, level: QualityLevel): void {
    const payload: QualityRequestPayload = { targetPeerId, level };
    this.#emitToRoom(ClientEvent.QualityRequest, payload);
  }

  requestViewQuality(targetPeerId: string, mode: ViewQualityMode, revision: number): void {
    const payload: ViewQualityPayload = { targetPeerId, mode, revision };
    this.#emitToRoom(ClientEvent.ViewQuality, payload);
  }

  /** sender 回执，告知观看方实际生效的档位 */
  notifyQualityChanged(targetPeerId: string, level: QualityLevel): void {
    const payload: QualityChangedRequest = { targetPeerId, level };
    this.#emitToRoom(ClientEvent.QualityChanged, payload);
  }
}
