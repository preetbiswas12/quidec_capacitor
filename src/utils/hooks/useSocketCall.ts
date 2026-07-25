/**
 * useSocketCall Hook
 * ───────────────────
 * Integrates the new Socket.IO call signaling with OpenVidu client.
 * Replaces the old PeerJS-based call flow.
 *
 * Call flow:
 *   1. Caller: emit('initiate-call') → server creates OpenVidu session
 *   2. Server: emit('incoming-call') to receiver with session + token
 *   3. Receiver: emit('accept-call') → server gives receiver their token
 *   4. Both: OpenVidu client.joinCall(sessionId, token) → WebRTC established
 *   5. During call: toggleAudio/toggleVideo via OpenVidu publisher
 *   6. End: emit('end-call') → both leaveCall() → server deletes session
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { socketService } from '../socketService';
import { openviduClient, CallEvent } from '../openviduClient';
import logger from '../logger';

export interface ActiveCall {
  callId: string;
  callType: 'voice' | 'video';
  otherUserId: string;
  otherUsername: string;
  sessionId: string | null;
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
  const [callDuration, setCallDuration] = useState(0);
  const durationTimer = useRef<ReturnType<typeof setInterval>>();

  // ─── Incoming call handler ──────────────────────────────────────────────
  useEffect(() => {
    const unsub1 = socketService.on('incoming-call', (data: {
      callId: string;
      callerId: string;
      callerName: string;
      callType: 'voice' | 'video';
      sessionId: string | null;
      token: string | null;
    }) => {
      logger.info('useSocketCall', `Incoming ${data.callType} call from ${data.callerName}`);

      setActiveCall({
        callId: data.callId,
        callType: data.callType,
        otherUserId: data.callerId,
        otherUsername: data.callerName,
        sessionId: data.sessionId,
        direction: 'incoming',
        status: 'ringing',
        startedAt: Date.now(),
      });
    });

    const unsub2 = socketService.on('call-accepted', (data: {
      callId: string;
      sessionId: string;
      token: string;
    }) => {
      logger.info('useSocketCall', 'Call accepted — joining OpenVidu session');
      joinOpenViduSession(data.sessionId, data.token, data.callId);
    });

    const unsub3 = socketService.on('call-rejected', (data: { callId: string }) => {
      logger.info('useSocketCall', 'Call rejected');
      setActiveCall(prev => prev ? { ...prev, status: 'ended' } : null);
      cleanupCall();
    });

    const unsub4 = socketService.on('call-ended', (data: { callId: string; duration?: number }) => {
      logger.info('useSocketCall', `Call ended (duration: ${data.duration}s)`);
      cleanupCall();
    });

    const unsub5 = socketService.on('call-initiated', (data: {
      callId: string;
      sessionId: string;
      token: string;
    }) => {
      setActiveCall(prev => prev ? {
        ...prev,
        sessionId: data.sessionId,
        status: 'connecting',
      } : null);
      // Auto-join if we're the caller
      if (activeCall?.direction === 'outgoing') {
        joinOpenViduSession(data.sessionId, data.token, data.callId);
      }
    });

    return () => { unsub1(); unsub2(); unsub3(); unsub4(); unsub5(); };
  }, [currentUserId]);

  // ─── OpenVidu event listener ────────────────────────────────────────────
  useEffect(() => {
    const unsub = openviduClient.onEvent((event: CallEvent) => {
      switch (event.type) {
        case 'call-started':
          setLocalStream(openviduClient.getLocalStream());
          setActiveCall(prev => prev ? { ...prev, status: 'connected' } : null);
          startDurationTimer();
          break;

        case 'subscriber-joined':
          setRemoteStream(openviduClient.getRemoteStream());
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
  }, []);

  // ─── Initiate a call ────────────────────────────────────────────────────
  const initiateCall = useCallback((receiverId: string, callType: 'voice' | 'video') => {
    logger.info('useSocketCall', `Initiating ${callType} call to ${receiverId}`);

    setActiveCall({
      callId: '',  // Will be set by server response
      callType,
      otherUserId: receiverId,
      otherUsername: '',
      sessionId: null,
      direction: 'outgoing',
      status: 'ringing',
      startedAt: Date.now(),
    });

    socketService.emit('initiate-call', { receiverId, callType });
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
    if (activeCall?.callId) {
      socketService.emit('end-call', { callId: activeCall.callId });
    }
    openviduClient.leaveCall();
    cleanupCall();
  }, [activeCall?.callId]);

  // ─── Toggle audio/video ─────────────────────────────────────────────────
  const toggleAudio = useCallback(() => {
    const muted = openviduClient.toggleAudio();
    setAudioMuted(muted);

    if (activeCall?.otherUserId) {
      socketService.emit('call-toggle-mute', { to: activeCall.otherUserId, muted });
    }
  }, [activeCall?.otherUserId]);

  const toggleVideo = useCallback(() => {
    const videoDisabled = openviduClient.toggleVideo();
    setVideoOff(videoDisabled);

    if (activeCall?.otherUserId) {
      socketService.emit('call-toggle-video', { to: activeCall.otherUserId, videoOff: videoDisabled });
    }
  }, [activeCall?.otherUserId]);

  // ─── Join OpenVidu session (internal) ───────────────────────────────────
  async function joinOpenViduSession(sessionId: string, token: string, callId: string) {
    try {
      setActiveCall(prev => prev ? { ...prev, status: 'connecting' } : null);

      await openviduClient.joinCall(sessionId, token, activeCall?.callType || 'video', callId);

      setLocalStream(openviduClient.getLocalStream());
    } catch (err: any) {
      logger.error('useSocketCall', `Failed to join OpenVidu: ${err.message}`);
      cleanupCall();
    }
  }

  function startDurationTimer() {
    durationTimer.current = setInterval(() => {
      setCallDuration(prev => prev + 1);
    }, 1000);
  }

  function cleanupCall() {
    if (durationTimer.current) {
      clearInterval(durationTimer.current);
    }
    setActiveCall(null);
    setRemoteStream(null);
    setLocalStream(null);
    setAudioMuted(false);
    setVideoOff(false);
    setCallDuration(0);
  }

  useEffect(() => {
    return () => {
      if (durationTimer.current) clearInterval(durationTimer.current);
      openviduClient.leaveCall();
    };
  }, []);

  return {
    activeCall,
    localStream,
    remoteStream,
    audioMuted,
    videoOff,
    callDuration,
    initiateCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleAudio,
    toggleVideo,
  };
}
