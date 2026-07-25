import { OpenVidu, Session, Publisher, Subscriber, StreamManager } from 'openvidu-browser';
import logger from './logger';
import { getICEServers } from './iceServers';

export interface CallState {
  session: Session | null;
  publisher: Publisher | null;
  subscriber: Subscriber | null;
  callType: 'voice' | 'video';
  callId: string | null;
  sessionId: string | null;
}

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
  data?: any;
}

class OpenViduClient {
  private ov: OpenVidu | null = null;
  private session: Session | null = null;
  private publisher: Publisher | null = null;
  private subscriber: Subscriber | null = null;
  private callId: string | null = null;
  private eventHandlers: Set<(event: CallEvent) => void> = new Set();
  private debug = false;

  private log(msg: string, data?: any) {
    if (this.debug) logger.debug('OpenViduClient', msg, data);
  }

  private emit(type: CallEventType, data?: any) {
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
   * Join a call.
   * @param sessionId - OpenVidu session ID (from server)
   * @param token - OpenVidu token (from server)
   * @param callType - 'voice' or 'video'
   * @param callId - Call ID for tracking
   */
  async joinCall(
    sessionId: string,
    token: string,
    callType: 'voice' | 'video',
    callId: string
  ): Promise<void> {
    try {
      this.log(`Joining call: ${callId} (${callType})`);

      this.ov = new OpenVidu();
      this.session = this.ov.initSession();
      this.callId = callId;

      // ─── Session Events ──────────────────────────────────────────────────
      this.session.on('streamCreated', (event) => {
        this.log('Remote stream created:', event.stream.streamId);

        // Subscribe to the new stream
        this.subscriber = this.session!.subscribe(event.stream, undefined, {
          insertMode: 'APPEND',
        });

        this.subscriber.on('videoElementCreated', (evt) => {
          // Video element created in DOM
          this.log('Video element created for subscriber');
        });

        this.subscriber.on('audioLevelUpdated', (evt) => {
          // Audio level for visual indicators
        });

        this.emit('subscriber-joined', {
          streamId: event.stream.streamId,
          connectionId: event.stream.connection.connectionId,
        });
      });

      this.session.on('streamDestroyed', (event) => {
        this.log('Remote stream destroyed:', event.stream.streamId);
        this.subscriber = null;
        this.emit('subscriber-left', {
          streamId: event.stream.streamId,
        });
      });

      this.session.on('sessionDisconnected', (event) => {
        this.log('Session disconnected');
        this.emit('call-ended', { reason: event.reason });
      });

      this.session.on('reconnecting', () => {
        this.log('Session reconnecting...');
      });

      this.session.on('reconnected', () => {
        this.log('Session reconnected');
      });

      this.session.on('exception', (event) => {
        this.log('Session exception:', event);
        this.emit('call-error', { message: event.message });
      });

      // ─── Connect to session ──────────────────────────────────────────────
      await this.session.connect(token, { clientData: '' });

      this.log('Connected to session');

      // ─── Publish local stream ────────────────────────────────────────────
      const constraints: any = {
        audioSource: undefined, // Default audio device
        videoSource: undefined, // Default video device
        publishAudio: true,
        publishVideo: callType === 'video',
        resolution: '640x480',
        frameRate: 15,
        insertMode: 'APPEND',
        mirror: true,
      };

      this.publisher = await this.ov.initPublisher(undefined, constraints);

      await this.session.publish(this.publisher);

      this.log('Published local stream');
      this.emit('call-started', { callId, callType, sessionId });
    } catch (err: any) {
      this.log('Join call error:', err);
      this.emit('call-error', { message: err.message || 'Failed to join call' });
      throw err;
    }
  }

  /**
   * Leave the current call.
   */
  leaveCall() {
    this.log('Leaving call');

    if (this.publisher) {
      this.publisher.stream.getMediaStream().getTracks().forEach((track) => track.stop());
      this.publisher = null;
    }

    if (this.subscriber) {
      this.subscriber = null;
    }

    if (this.session) {
      this.session.disconnect();
      this.session = null;
    }

    this.ov = null;
    this.callId = null;
    this.emit('call-ended');
  }

  /**
   * Toggle audio mute.
   */
  toggleAudio(): boolean {
    if (!this.publisher) return false;
    const muted = !this.publisher.stream.audioActive;
    this.publisher.publishAudio(muted);
    this.emit('audio-toggled', { muted });
    return muted;
  }

  /**
   * Toggle video.
   */
  toggleVideo(): boolean {
    if (!this.publisher) return false;
    const active = !this.publisher.stream.videoActive;
    this.publisher.publishVideo(active);
    this.emit('video-toggled', { videoOff: !active });
    return active;
  }

  /**
   * Get the current call state.
   */
  getState(): CallState {
    return {
      session: this.session,
      publisher: this.publisher,
      subscriber: this.subscriber,
      callType: this.publisher?.stream.videoActive ? 'video' : 'voice',
      callId: this.callId,
      sessionId: this.session?.sessionId || null,
    };
  }

  /**
   * Get local video/audio stream.
   */
  getLocalStream(): MediaStream | null {
    return this.publisher?.stream?.getMediaStream() || null;
  }

  /**
   * Get remote video/audio stream.
   */
  getRemoteStream(): MediaStream | null {
    return this.subscriber?.stream?.getMediaStream() || null;
  }

  /**
   * Get the active publisher (for track replacement, etc.).
   */
  getPublisher(): Publisher | null {
    return this.publisher;
  }

  /**
   * Check if the call is active.
   */
  isActive(): boolean {
    return this.session?.sessionId != null && this.publisher != null;
  }

  /**
   * Enable debug logging.
   */
  setDebug(enabled: boolean) {
    this.debug = enabled;
  }
}

export const openviduClient = new OpenViduClient();
export default openviduClient;
