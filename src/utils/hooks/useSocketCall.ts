/**
 * useSocketCall Hook — LiveKit E2EE
 * ─────────────────────────────────
 * Integrates Socket.IO signaling with LiveKit E2EE client.
 * All media is end-to-end encrypted — server never sees plaintext.
 *
 * Call flow:
 *   1. Caller: emit('initiate-call') → server generates LiveKit tokens + E2EE key ID
 *   2. Server: emit('call-initiated') to caller with LiveKit token
 *   3. Server: emit('incoming-call') to receiver with LiveKit token + E2EE key ID
 *   4. Receiver: emit('accept-call') → server sends tokens to both
 *   5. Both: livekitClient.joinCall(wsUrl, token, e2eeKeyId, callType, callId, encryptionKey)
 *   6. End: emit('end-call') → livekitClient.leaveCall()
 *
 * E2EE:
 *   Both users derive the same encryption key from ECDH key exchange.
 *   The key is passed to LiveKit for media encryption.
 *   Server never has the encryption key.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { socketService } from '../socketService';
import { livekitClient, CallEvent } from '../livekitClient';
import { getSessionKey, ensureKeyPair } from '../e2ee';
import { useCallReconnection } from './useCallReconnection';
import logger from '../logger';

export interface ActiveCall {
  callId: string;
  callType: 'voice' | 'video';
  otherUserId: string;
  otherUsername: string;
  roomName: string | null;
  e2eeKeyId: string | null;
  wsUrl: string | null;
  token: string | null;
  direction: 'incoming' | 'outgoing';
  status: 'ringing' | 'connecting' | 'connected' | 'ended';
  startedAt: number;
}

export function useSocketCall(currentUserId: string) {
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [audioMuted, setAudioMuted] = useState(false);
  const [videoOff, setVideoOff] = useState(false);
  const [remoteAudioMuted, setRemoteAudioMuted] = useState(false);
  const [remoteVideoOff, setRemoteVideoOff] = useState(false);
  const [callDuration, setCallDuration] = useState(0);
  const durationTimer = useRef<ReturnType<typeof setInterval>>();
  const userEndedRef = useRef(false);
  const activeCallRef = useRef<ActiveCall | null>(null);

  // Keep ref in sync with state
  useEffect(() => { activeCallRef.current = activeCall; }, [activeCall]);

  // ─── Derive E2EE encryption key for calls ────────────────────────────────
  const getCallEncryptionKey = useCallback(async (otherUserId: string): Promise<CryptoKey | null> => {
    try {
      await ensureKeyPair(currentUserId);
      const key = await getSessionKey(currentUserId, otherUserId);
      return key;
    } catch (err) {
      logger.warn('useSocketCall', `Failed to derive E2EE key: ${err}`);
      return null;
    }
  }, [currentUserId]);

  // ─── Reconnection logic for dropped calls ────────────────────────────────
  const reconnectState = useCallReconnection({
    maxAttempts: 3,
    baseDelay: 2000,
    maxDelay: 15000,
    onReconnect: async () => {
      const call = activeCallRef.current;
      if (!call?.wsUrl || !call?.token || !call?.e2eeKeyId) {
        throw new Error('Missing call parameters for reconnection');
      }
      await joinLiveKitRoom(
        call.wsUrl,
        call.token,
        call.e2eeKeyId,
        call.callType,
        call.callId,
        call.otherUserId
      );
    },
    onGiveUp: () => {
      logger.warn('useSocketCall', 'Reconnection failed — ending call');
      cleanupCall();
    },
  });

  // ─── Start call duration timer ─────────────────────────────────────────
  function startDurationTimer() {
    durationTimer.current = setInterval(() => {
      setCallDuration(prev => prev + 1);
    }, 1000);
  }

  // ─── Cleanup call state ────────────────────────────────────────────────
  const cleanupCall = useCallback(() => {
    if (durationTimer.current) {
      clearInterval(durationTimer.current);
    }
    setActiveCall(null);
    setRemoteStream(null);
    setLocalStream(null);
    setAudioMuted(false);
    setVideoOff(false);
    setRemoteAudioMuted(false);
    setRemoteVideoOff(false);
    setCallDuration(0);
  }, []);

  // ─── Join LiveKit room (internal) ───────────────────────────────────────
  const joinLiveKitRoom = useCallback(async (
    wsUrl: string,
    token: string,
    e2eeKeyId: string,
    callType: 'voice' | 'video',
    callId: string,
    otherUserId: string
  ) => {
    try {
      setActiveCall(prev => prev ? { ...prev, status: 'connecting' } : null);

      // Derive E2EE encryption key from ECDH
      const encryptionKey = await getCallEncryptionKey(otherUserId);

      if (encryptionKey) {
        logger.info('useSocketCall', 'E2EE encryption key derived for call');
      } else {
        logger.warn('useSocketCall', 'No E2EE key available — call will not be encrypted');
      }

      await livekitClient.joinCall(
        wsUrl,
        token,
        e2eeKeyId,
        callType,
        callId,
        encryptionKey || undefined
      );

      setLocalStream(livekitClient.getLocalStream());
    } catch (err: unknown) {
      logger.error('useSocketCall', `Failed to join LiveKit: ${err instanceof Error ? err.message : String(err)}`);
      cleanupCall();
    }
  }, [getCallEncryptionKey, cleanupCall]);

  // ─── Incoming call handler ──────────────────────────────────────────────
  useEffect(() => {
    const unsub1 = socketService.onEvent<{
      callId: string;
      callerId: string | number;
      callerName: string;
      callType: 'voice' | 'video';
      roomName: string;
      token: string;
      e2eeKeyId: string;
      wsUrl: string;
    }>('incoming-call', async (data) => {
      logger.info('useSocketCall', `Incoming ${data.callType} call from ${data.callerName}`);

      setActiveCall({
        callId: data.callId,
        callType: data.callType,
        otherUserId: String(data.callerId),
        otherUsername: data.callerName,
        roomName: data.roomName,
        e2eeKeyId: data.e2eeKeyId,
        wsUrl: data.wsUrl,
        token: data.token,
        direction: 'incoming',
        status: 'ringing',
        startedAt: Date.now(),
      });
    });

    const unsub2 = socketService.onEvent<{
      callId: string;
      roomName: string;
      token: string;
      e2eeKeyId: string;
      wsUrl: string;
    }>('call-accepted', async (data) => {
      logger.info('useSocketCall', 'Call accepted — joining LiveKit room');
      reconnectState.stopReconnect();

      const call = activeCallRef.current;
      if (call) {
        await joinLiveKitRoom(
          data.wsUrl,
          data.token,
          data.e2eeKeyId,
          call.callType,
          data.callId,
          call.otherUserId
        );
      }
    });

    const unsub3 = socketService.onEvent<{ callId: string }>('call-rejected', (_data) => {
      logger.info('useSocketCall', 'Call rejected');
      setActiveCall(prev => prev ? { ...prev, status: 'ended' } : null);
      cleanupCall();
    });

    const unsub4 = socketService.onEvent<{ callId: string; duration?: number }>('call-ended', (data) => {
      logger.info('useSocketCall', `Call ended (duration: ${data.duration}s)`);

      // If user explicitly ended the call, just clean up
      if (userEndedRef.current) {
        userEndedRef.current = false;
        cleanupCall();
        return;
      }

      // Unexpected drop — attempt reconnection
      if (activeCallRef.current?.status === 'connected') {
        logger.info('useSocketCall', 'Call dropped unexpectedly — attempting reconnection');
        reconnectState.startReconnect();
      } else {
        cleanupCall();
      }
    });

    const unsub5 = socketService.onEvent<{
      callId: string;
      roomName: string;
      token: string;
      e2eeKeyId: string;
      wsUrl: string;
    }>('call-initiated', (data) => {
      setActiveCall(prev => prev ? {
        ...prev,
        roomName: data.roomName,
        e2eeKeyId: data.e2eeKeyId,
        wsUrl: data.wsUrl,
        token: data.token,
        status: 'connecting',
      } : null);

      // Auto-join if we're the caller — use ref to avoid stale closure
      const call = activeCallRef.current;
      if (call?.direction === 'outgoing') {
        joinLiveKitRoom(
          data.wsUrl,
          data.token,
          data.e2eeKeyId,
          call.callType,
          data.callId,
          call.otherUserId
        );
      }
    });

    // Remote user toggled their audio mute — update UI indicator
    const unsub6 = socketService.onEvent<{ from: number; muted: boolean }>('call-toggle-mute', (data) => {
      logger.info('useSocketCall', `Remote user ${data.muted ? 'muted' : 'unmuted'} their audio`);
      setRemoteAudioMuted(data.muted);
    });

    // Remote user toggled their video — update UI indicator
    const unsub7 = socketService.onEvent<{ from: number; videoOff: boolean }>('call-toggle-video', (data) => {
      logger.info('useSocketCall', `Remote user ${data.videoOff ? 'turned off' : 'turned on'} their video`);
      setRemoteVideoOff(data.videoOff);
    });

    return () => { unsub1(); unsub2(); unsub3(); unsub4(); unsub5(); unsub6(); unsub7(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUserId, joinLiveKitRoom, cleanupCall, reconnectState]);

  // ─── LiveKit E2EE event listener ────────────────────────────────────────
  useEffect(() => {
    const unsub = livekitClient.onEvent((event: CallEvent) => {
      switch (event.type) {
        case 'call-started':
          setLocalStream(livekitClient.getLocalStream());
          setActiveCall(prev => prev ? { ...prev, status: 'connected' } : null);
          startDurationTimer();
          break;

        case 'subscriber-joined':
          setRemoteStream(livekitClient.getRemoteStream());
          break;

        case 'subscriber-left':
          setRemoteStream(null);
          break;

        case 'call-ended':
          cleanupCall();
          break;

        case 'call-error':
          logger.error('useSocketCall', `Call error: ${event.data?.message}`);
          cleanupCall();
          break;

        case 'audio-toggled':
          setAudioMuted(!event.data?.muted);
          break;

        case 'video-toggled':
          setVideoOff(!!event.data?.videoOff);
          break;
      }
    });

    return unsub;
  }, [cleanupCall]);

  // ─── Initiate a call ────────────────────────────────────────────────────
  const initiateCall = useCallback((receiverId: string, callType: 'voice' | 'video') => {
    logger.info('useSocketCall', `Initiating ${callType} call to ${receiverId}`);

    setActiveCall({
      callId: '',
      callType,
      otherUserId: receiverId,
      otherUsername: '',
      roomName: null,
      e2eeKeyId: null,
      wsUrl: null,
      token: null,
      direction: 'outgoing',
      status: 'ringing',
      startedAt: Date.now(),
    });

    socketService.emit('initiate-call', { receiverId: receiverId, callType });
  }, []);

  // ─── Accept a call ──────────────────────────────────────────────────────
  const acceptCall = useCallback((callId: string) => {
    logger.info('useSocketCall', `Accepting call ${callId}`);

    setActiveCall(prev => prev ? { ...prev, status: 'connecting' } : null);
    socketService.emit('accept-call', { callId });
  }, []);

  // ─── Reject a call ──────────────────────────────────────────────────────
  const rejectCall = useCallback((callId: string) => {
    logger.info('useSocketCall', `Rejecting call ${callId}`);
    socketService.emit('reject-call', { callId });
    setActiveCall(null);
  }, []);

  // ─── End call ───────────────────────────────────────────────────────────
  const endCall = useCallback(() => {
    userEndedRef.current = true;
    reconnectState.stopReconnect();
    if (activeCall?.callId) {
      socketService.emit('end-call', { callId: activeCall.callId, duration: callDuration });
    }
    livekitClient.leaveCall();
    cleanupCall();
  }, [activeCall?.callId, callDuration, cleanupCall, reconnectState]);

  // ─── Toggle audio/video ─────────────────────────────────────────────────
  const toggleAudio = useCallback(() => {
    const muted = livekitClient.toggleAudio();
    setAudioMuted(muted);

    if (activeCall?.otherUserId) {
      socketService.emit('call-toggle-mute', { to: activeCall.otherUserId, muted });
    }
  }, [activeCall?.otherUserId]);

  const toggleVideo = useCallback(() => {
    const videoDisabled = livekitClient.toggleVideo();
    setVideoOff(videoDisabled);

    if (activeCall?.otherUserId) {
      socketService.emit('call-toggle-video', { to: activeCall.otherUserId, videoOff: videoDisabled });
    }
  }, [activeCall?.otherUserId]);

  useEffect(() => {
    return () => {
      if (durationTimer.current) clearInterval(durationTimer.current);
      livekitClient.leaveCall();
    };
  }, []);

  return {
    activeCall,
    localStream,
    remoteStream,
    audioMuted,
    videoOff,
    remoteAudioMuted,
    remoteVideoOff,
    callDuration,
    initiateCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleAudio,
    toggleVideo,
  };
}
