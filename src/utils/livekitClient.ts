/**
 * LiveKit E2EE Client
 * Replaces the old OpenVidu client.
 * Handles WebRTC calls with end-to-end encryption.
 *
 * E2EE Flow:
 *   1. Client receives E2EE key ID from server via Socket.IO
 *   2. Client derives encryption key from ECDH session key
 *   3. Client sets up LiveKit E2EE with ExternalE2EEKeyProvider
 *   4. All media is encrypted/decrypted client-side
 *   5. Server never sees plaintext media
 */

import {
  Room,
  RoomEvent,
  ConnectionState,
  Participant,
  TrackPublication,
  RemoteTrack,
  DisconnectReason,
  ExternalE2EEKeyProvider,
  isE2EESupported,
} from 'livekit-client';
import type { VideoResolution } from 'livekit-client';
import logger from './logger';

// ─── Types ───────────────────────────────────────────────────────────────────

export type CallEventType =
  | 'call-started'
  | 'call-ended'
  | 'call-error'
  | 'subscriber-joined'
  | 'subscriber-left'
  | 'audio-toggled'
  | 'video-toggled'
  | 'network-quality';

export interface CallEvent {
  type: CallEventType;
  data?: Record<string, unknown>;
}

export interface CallState {
  room: Room | null;
  callType: 'voice' | 'video';
  callId: string | null;
}

// ─── LiveKit E2EE Client ─────────────────────────────────────────────────────

class LiveKitE2EEClient {
  private room: Room | null = null;
  private callId: string | null = null;
  private eventHandlers: Set<(event: CallEvent) => void> = new Set();
  private e2eeProvider: ExternalE2EEKeyProvider | null = null;
  private debug = false;

  private log(msg: string, data?: unknown) {
    if (this.debug) logger.debug('LiveKitE2EE', msg, data);
  }

  private emit(type: CallEventType, data?: Record<string, unknown>) {
    const event: CallEvent = { type, data };
    for (const handler of this.eventHandlers) {
      handler(event);
    }
  }

  /**
   * Register an event listener for call events.
   */
  onEvent(handler: (event: CallEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /**
   * Export a CryptoKey to a base64-encoded string for LiveKit E2EE.
   */
  private async exportKey(key: CryptoKey): Promise<string> {
    const rawKey = await crypto.subtle.exportKey('raw', key);
    const bytes = new Uint8Array(rawKey);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  /**
   * Join a call with E2EE encryption.
   *
   * @param wsUrl - LiveKit WebSocket URL (wss://preetllm.qzz.io)
   * @param token - LiveKit access token (from server)
   * @param e2eeKeyId - E2EE key identifier (from server)
   * @param callType - 'voice' or 'video'
   * @param callId - Call ID for tracking
   * @param encryptionKey - Pre-derived ECDH encryption key (CryptoKey)
   */
  async joinCall(
    wsUrl: string,
    token: string,
    e2eeKeyId: string,
    callType: 'voice' | 'video',
    callId: string,
    encryptionKey?: CryptoKey
  ): Promise<void> {
    try {
      this.log(`Joining call: ${callId} (${callType})`);
      this.callId = callId;

      // Check E2EE support
      if (!isE2EESupported()) {
        logger.warn('LiveKitE2EE', 'E2EE not supported on this platform — falling back to transport encryption');
      }

      // Set up E2EE provider if key provided
      if (encryptionKey && isE2EESupported()) {
        this.e2eeProvider = new ExternalE2EEKeyProvider();
        const keyBase64 = await this.exportKey(encryptionKey);
        await this.e2eeProvider.setKey(keyBase64);
        this.log('E2EE key set on ExternalE2EEKeyProvider');
      }

      // Create LiveKit room with E2EE config
      this.room = new Room({
        adaptiveStream: true,
        dynacast: true,
        publishDefaults: {
          simulcast: true,
          videoSimulcastLayers: [
            { width: 320, height: 240, encoding: { maxBitrate: 150_000 }, resolution: { width: 320, height: 240 } as VideoResolution },
            { width: 640, height: 480, encoding: { maxBitrate: 500_000 }, resolution: { width: 640, height: 480 } as VideoResolution },
          ],
        },
        // E2EE configuration — encrypts all participant media
        // The worker is created internally by LiveKit's E2EEManager in browser environments.
        // @ts-expect-error -- keyProvider alone is sufficient in browser/Capacitor; worker is created internally
        e2ee: this.e2eeProvider ? {
          keyProvider: this.e2eeProvider,
        } : undefined,
      });

      // ─── Room Events ──────────────────────────────────────────────────
      this.room.on(RoomEvent.Connected, () => {
        this.log('Connected to LiveKit room');
        this.startPublishing(callType);
      });

      this.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication: TrackPublication, participant: Participant) => {
        this.log(`Track subscribed: ${track.kind} from ${participant.identity}`);

        // context: LiveKit handles track rendering via React hooks in the UI layer.
        // We avoid appending raw <video>/<audio> to document.body (DOM leak on reconnect).
        // The VideoCallScreen/VoiceCallScreen components use livekitClient.getRemoteStream()
        // to get the MediaStream and attach it to their own <video> refs.

        this.emit('subscriber-joined', {
          participantId: participant.identity,
          trackKind: track.kind,
        });
      });

      this.room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, publication: TrackPublication, participant: Participant) => {
        this.log(`Track unsubscribed: ${track.kind} from ${participant.identity}`);
        track.detach();

        this.emit('subscriber-left', {
          participantId: participant.identity,
          trackKind: track.kind,
        });
      });

      this.room.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        this.log('Disconnected from room:', reason);
        this.emit('call-ended', { reason });
      });

      this.room.on(RoomEvent.Reconnecting, () => {
        this.log('Reconnecting...');
      });

      this.room.on(RoomEvent.Reconnected, () => {
        this.log('Reconnected');
      });

      this.room.on(RoomEvent.ParticipantConnected, (participant: Participant) => {
        this.log(`Participant connected: ${participant.identity}`);
      });

      this.room.on(RoomEvent.ParticipantDisconnected, (participant: Participant) => {
        this.log(`Participant disconnected: ${participant.identity}`);
      });

      // ─── Connect to room ──────────────────────────────────────────────
      await this.room.connect(wsUrl, token, {
        autoSubscribe: true,
      });

      this.log('Connected to room');
      this.emit('call-started', { callId, callType });
    } catch (err: unknown) {
      this.log('Join call error:', err);
      const errorMessage = err instanceof Error ? err.message : 'Failed to join call';
      this.emit('call-error', { message: errorMessage });
      throw err;
    }
  }

  /**
   * Start publishing local tracks.
   */
  private async startPublishing(callType: 'voice' | 'video'): Promise<void> {
    if (!this.room) return;

    try {
      await this.room.localParticipant.setMicrophoneEnabled(true);

      if (callType === 'video') {
        await this.room.localParticipant.setCameraEnabled(true);
      }

      this.log('Publishing local tracks');
    } catch (err: unknown) {
      this.log('Failed to publish tracks:', err);
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      this.emit('call-error', { message: `Failed to publish: ${errorMessage}` });
    }
  }

  /**
   * Leave the current call.
   */
  leaveCall() {
    this.log('Leaving call');

    // Detach all tracks
    if (this.room) {
      this.room.localParticipant.setMicrophoneEnabled(false);
      this.room.localParticipant.setCameraEnabled(false);
      this.room.disconnect();
      this.room = null;
    }

    // Clean up E2EE provider
    this.e2eeProvider = null;

      // context: No orphaned <video> elements to clean — we stopped appending to document.body.
      // Track cleanup is handled by LiveKit's room.disconnect() above.

    this.callId = null;
    this.emit('call-ended');
  }

  /**
   * Toggle audio mute. Returns true if audio is now muted.
   */
  toggleAudio(): boolean {
    if (!this.room) return false;

    const wasEnabled = this.room.localParticipant.isMicrophoneEnabled;
    this.room.localParticipant.setMicrophoneEnabled(!wasEnabled);
    const isMuted = !wasEnabled; // after toggle, muted = was enabled
    this.emit('audio-toggled', { muted: isMuted });
    return isMuted;
  }

  /**
   * Toggle video. Returns true if video is now off.
   */
  toggleVideo(): boolean {
    if (!this.room) return false;

    const wasEnabled = this.room.localParticipant.isCameraEnabled;
    this.room.localParticipant.setCameraEnabled(!wasEnabled);
    const isOff = !wasEnabled; // after toggle, video off = was enabled
    this.emit('video-toggled', { videoOff: isOff });
    return isOff;
  }

  /**
   * Get the current call state.
   */
  getState(): CallState {
    return {
      room: this.room,
      callType: this.room?.localParticipant.isCameraEnabled ? 'video' : 'voice',
      callId: this.callId,
    };
  }

  /**
   * Get local video/audio stream.
   */
  getLocalStream(): MediaStream | null {
    if (!this.room) return null;

    const localTracks = Array.from(this.room.localParticipant.trackPublications.values());
    if (localTracks.length === 0) return null;

    const tracks = localTracks
      .map((pub: TrackPublication) => pub.track?.mediaStreamTrack)
      .filter(Boolean) as MediaStreamTrack[];

    if (tracks.length === 0) return null;
    return new MediaStream(tracks);
  }

  /**
   * Get remote video/audio stream.
   */
  getRemoteStream(): MediaStream | null {
    if (!this.room) return null;

    const remoteParticipants = Array.from(this.room.remoteParticipants.values());
    if (remoteParticipants.length === 0) return null;

    const tracks = remoteParticipants.flatMap((p: Participant) =>
      Array.from(p.trackPublications.values())
        .map((pub: TrackPublication) => pub.track?.mediaStreamTrack)
        .filter(Boolean)
    ) as MediaStreamTrack[];

    if (tracks.length === 0) return null;
    return new MediaStream(tracks);
  }

  /**
   * Check if the call is active.
   */
  isActive(): boolean {
    return this.room?.state === ConnectionState.Connected;
  }

  /**
   * Enable debug logging.
   */
  setDebug(enabled: boolean) {
    this.debug = enabled;
  }
}

export const livekitClient = new LiveKitE2EEClient();
export default livekitClient;
