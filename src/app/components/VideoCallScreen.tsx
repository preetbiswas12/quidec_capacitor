import React, { useEffect, useRef, useState, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router';
import { motion, AnimatePresence } from 'motion/react';
import {
  PhoneOff, Mic, MicOff, Video, VideoOff, RotateCcw,
  Volume2, VolumeX, Users, RefreshCw,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useSocketCall } from '../../utils/hooks/useSocketCall';
import { livekitClient } from '../../utils/livekitClient';
import { toast } from 'sonner';
import logger from '../../utils/logger';

interface VideoCallScreenProps {
  callId?: string;
  remotePeerId?: string;
  isIncoming?: boolean;
}

type CallState = 'initializing' | 'ringing' | 'connecting' | 'connected' | 'reconnecting' | 'ended' | 'error';

export default function VideoCallScreen(props: VideoCallScreenProps) {
  const { id: routeCallId } = useParams<{ id?: string }>();
  const { id: routeRemoteId } = useParams<{ id: string; }>();
  const navigate = useNavigate();
  const { currentUser, contacts, saveCallRecord } = useApp();

  const _callId = props.callId || routeCallId || `call_${Date.now()}`;
  const remoteUserId = props.remotePeerId || routeRemoteId;
  const isIncoming = props.isIncoming !== undefined ? props.isIncoming : new URLSearchParams(window.location.search).get('received') === 'true';

  const {
    activeCall,
    localStream: hookLocalStream,
    remoteStream,
    audioMuted: hookAudioMuted,
    videoOff: hookVideoOff,
    callDuration,
    initiateCall,
    acceptCall,
    rejectCall,
    endCall: hookEndCall,
    toggleAudio,
    toggleVideo,
  } = useSocketCall(currentUser?.userId || '');

  // State
  const [callState, setCallState] = useState<CallState>('initializing');
  const [isMuted, setIsMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState(true);
  const [duration, setDuration] = useState(0);
  const [showControls, setShowControls] = useState(true);
  const [isFrontCamera, setIsFrontCamera] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Refs
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const timerRef = useRef<ReturnType<typeof setInterval>>();
  const controlsTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const navigateTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const callEndedRef = useRef(false);
  const durationRef = useRef(0);

  const remoteContact = contacts.find((c) => c.id === remoteUserId);

  /**
   * Format call duration (MM:SS)
   */
  const formatDuration = useCallback((seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }, []);

  /**
   * Sync call state from hook
   */
  useEffect(() => {
    if (!activeCall) return;

    if (activeCall.status === 'ringing') {
      setCallState('ringing');
    } else if (activeCall.status === 'connecting') {
      setCallState('connecting');
    } else if (activeCall.status === 'connected') {
      setCallState('connected');
    } else if (activeCall.status === 'ended') {
      setCallState('ended');
    }
  }, [activeCall?.status, activeCall]);

  /**
   * Sync duration from hook
   */
  useEffect(() => {
    durationRef.current = callDuration;
    setDuration(callDuration);
  }, [callDuration]);

  /**
   * Sync audio/video mute state from hook
   */
  useEffect(() => {
    setIsMuted(hookAudioMuted);
  }, [hookAudioMuted]);

  useEffect(() => {
    setIsCameraOff(hookVideoOff);
  }, [hookVideoOff]);

  /**
   * Bind local stream to video element
   */
  useEffect(() => {
    if (hookLocalStream && localVideoRef.current) {
      localVideoRef.current.srcObject = hookLocalStream;
    }
  }, [hookLocalStream]);

  /**
   * Bind remote stream to video element
   */
  useEffect(() => {
    if (remoteStream && remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
  }, [remoteStream]);

  /**
   * Handle call ended — save record and navigate back
   */
  useEffect(() => {
    if (callState === 'ended' && !callEndedRef.current) {
      callEndedRef.current = true;
      if (currentUser && remoteUserId) {
        saveCallRecord(remoteUserId, 'video', isIncoming ? 'incoming' : 'outgoing', durationRef.current).catch(() => {});
      }
      if (timerRef.current) clearInterval(timerRef.current);
      if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
      if (navigateTimerRef.current) clearTimeout(navigateTimerRef.current);
      navigateTimerRef.current = setTimeout(() => navigate(-1), 2000);
    }
  }, [callState, currentUser, isIncoming, navigate, remoteUserId, saveCallRecord]);

  /**
   * Start the call on mount
   */
  useEffect(() => {
    if (!currentUser || !remoteUserId) {
      setErrorMessage('Missing user information');
      setCallState('error');
      return;
    }

    if (isIncoming && activeCall?.callId) {
      acceptCall(activeCall.callId);
    } else if (!isIncoming) {
      initiateCall(remoteUserId, 'video');
    }

    return () => {
      if (navigateTimerRef.current) clearTimeout(navigateTimerRef.current);
    };
  }, [currentUser?.userId, remoteUserId, isIncoming, acceptCall, activeCall?.callId, currentUser, initiateCall]);

  /**
   * Handle call rejection
   */
  const handleRejectCall = useCallback(() => {
    if (activeCall?.callId) {
      rejectCall(activeCall.callId);
    }
    setCallState('ended');
    navigate(-1);
  }, [activeCall?.callId, navigate, rejectCall]);

  /**
   * Handle call termination
   */
  const handleEndCall = useCallback(() => {
    hookEndCall();
    setCallState('ended');
  }, [hookEndCall]);

  /**
   * Toggle mute — delegates to useSocketCall hook
   */
  const toggleMute = useCallback(() => {
    toggleAudio();
  }, [toggleAudio]);

  /**
   * Toggle camera — delegates to useSocketCall hook
   */
  const handleToggleCamera = useCallback(() => {
    toggleVideo();
  }, [toggleVideo]);

  /**
   * Flip camera — replace the video track via LiveKit room
   */
  const handleFlipCamera = useCallback(async () => {
    try {
      const newFacingMode = isFrontCamera ? 'environment' : 'user';
      const newStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: newFacingMode,
        },
      });

      const newVideoTrack = newStream.getVideoTracks()[0];
      if (newVideoTrack) {
        const state = livekitClient.getState();
        if (state.room) {
          // Unpublish old camera track, publish new one
          const localPubs = state.room.localParticipant.trackPublications;
          for (const [, pub] of localPubs) {
            if (pub.source === 'camera' || String(pub.source) === '1') {
              state.room.localParticipant.unpublishTrack(pub.track as Parameters<typeof state.room.localParticipant.unpublishTrack>[0]);
              break;
            }
          }
          state.room.localParticipant.publishTrack(newVideoTrack, { source: 'camera' } as Record<string, unknown>);
        }

        if (localVideoRef.current) {
          localVideoRef.current.srcObject = newStream;
        }
        setIsFrontCamera(!isFrontCamera);
      }
    } catch (err) {
      logger.error('VideoCallScreen', 'Failed to flip camera:', err);
    }
  }, [isFrontCamera]);

  /**
   * Handle tap to show/hide controls
   */
  const handleTap = useCallback(() => {
    setShowControls(true);
    clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = setTimeout(() => setShowControls(false), 4000);
  }, []);

  /**
   * Cleanup on unmount
   */
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
      if (navigateTimerRef.current) clearTimeout(navigateTimerRef.current);

      const localStream = hookLocalStream;
      if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
      }
    };
  }, [hookLocalStream]);

  /**
   * Start timer when call is connected
   */
  useEffect(() => {
    if (callState === 'connected') {
      timerRef.current = setInterval(() => {
        setDuration((d) => { durationRef.current = d + 1; return d + 1; });
      }, 1000);
    }

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [callState]);

  /**
   * Render error state
   */
  if (callState === 'error') {
    return (
      <div className="w-full h-screen bg-wa-secondary flex items-center justify-center flex-col gap-4">
        <div className="text-center px-6">
          <div className="text-6xl mb-4">⚠️</div>
          <h2 className="text-white text-xl font-bold mb-2">Call Error</h2>
          <p className="text-white/60 mb-6">{errorMessage || 'An error occurred during the call'}</p>
          <button
            onClick={() => { handleEndCall(); navigate(-1); }}
            className="px-6 py-3 bg-red-500 text-white rounded-full font-semibold hover:bg-red-600 transition-colors"
          >
            Go Back
          </button>
        </div>
      </div>
    );
  }

  /**
   * Render ended state
   */
  if (callState === 'ended') {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="w-full h-screen bg-wa-secondary flex items-center justify-center flex-col gap-4"
      >
        <div className="text-center">
          <motion.div
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            className="text-6xl mb-4"
          >
            ✅
          </motion.div>
          <h2 className="text-white text-xl font-bold mb-2">Call Ended</h2>
          <p className="text-white/60">Duration: {formatDuration(duration)}</p>
        </div>
      </motion.div>
    );
  }

  /**
   * Render incoming call UI
   */
  if (isIncoming && (callState === 'initializing' || callState === 'ringing')) {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="w-full h-screen bg-gradient-to-b from-[#202C33] to-wa-main flex items-center justify-center flex-col gap-6 px-6"
      >
        {/* Caller avatar */}
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ type: 'spring', delay: 0.2 }}
          className="w-24 h-24 rounded-full bg-wa-accent/20 flex items-center justify-center border-4 border-wa-accent/40"
        >
          {remoteContact?.avatar ? (
            <img
              src={remoteContact.avatar}
              alt={remoteContact.name}
              className="w-full h-full rounded-full object-cover"
            />
          ) : (
            <div className="text-4xl font-bold text-wa-accent">
              {remoteContact?.name?.[0]?.toUpperCase() || '?'}
            </div>
          )}
        </motion.div>

        {/* Caller name */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="text-center"
        >
          <h2 className="text-white text-2xl font-bold">{remoteContact?.name || 'Unknown'}</h2>
          <p className="text-white/60 mt-1">Incoming video call...</p>
        </motion.div>

        {/* Ringing animation */}
        <motion.div
          animate={{ scale: [1, 1.1, 1] }}
          transition={{ duration: 1.5, repeat: Infinity }}
          className="flex gap-2 mt-4"
        >
          {[0, 1, 2].map((i) => (
            <motion.div
              key={i}
              className="w-3 h-3 bg-wa-accent rounded-full"
              animate={{ opacity: [0.5, 1, 0.5] }}
              transition={{ duration: 1.5, repeat: Infinity, delay: i * 0.2 }}
            />
          ))}
        </motion.div>

        {/* Accept/Reject buttons */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4 }}
          className="flex gap-6 mt-8"
        >
          <motion.button
            whileTap={{ scale: 0.9 }}
            onClick={() => activeCall?.callId && acceptCall(activeCall.callId)}
            aria-label="Accept video call"
            className="w-16 h-16 bg-wa-accent rounded-full flex items-center justify-center shadow-2xl hover:bg-[#06cf9c] transition-colors"
          >
            <Video size={28} className="text-white" />
          </motion.button>
          <motion.button
            whileTap={{ scale: 0.9 }}
            onClick={handleRejectCall}
            aria-label="Reject call"
            className="w-16 h-16 bg-red-500 rounded-full flex items-center justify-center shadow-2xl hover:bg-red-600 transition-colors"
          >
            <PhoneOff size={28} className="text-white" />
          </motion.button>
        </motion.div>
      </motion.div>
    );
  }

  /**
   * Render outgoing ringing UI
   */
  if (!isIncoming && callState === 'ringing') {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="w-full h-screen bg-gradient-to-b from-[#202C33] to-wa-main flex items-center justify-center flex-col gap-6 px-6"
      >
        {/* Remote user avatar */}
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ type: 'spring', delay: 0.2 }}
          className="w-24 h-24 rounded-full bg-wa-accent/20 flex items-center justify-center border-4 border-wa-accent/40"
        >
          {remoteContact?.avatar ? (
            <img
              src={remoteContact.avatar}
              alt={remoteContact.name}
              className="w-full h-full rounded-full object-cover"
            />
          ) : (
            <div className="text-4xl font-bold text-wa-accent">
              {remoteContact?.name?.[0]?.toUpperCase() || '?'}
            </div>
          )}
        </motion.div>

        {/* Status */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="text-center"
        >
          <h2 className="text-white text-2xl font-bold">{remoteContact?.name || 'Unknown'}</h2>
          <div className="flex items-center justify-center gap-1 mt-1">
            <span className="text-white/60">Calling</span>
            <motion.span
              animate={{ opacity: [0.5, 1, 0.5] }}
              transition={{ duration: 1, repeat: Infinity }}
              className="text-white/60"
            >
              ●
            </motion.span>
          </div>
        </motion.div>

        {/* Cancel button */}
        <motion.button
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4 }}
          whileTap={{ scale: 0.9 }}
          onClick={handleEndCall}
          className="w-16 h-16 bg-red-500 rounded-full flex items-center justify-center shadow-2xl hover:bg-red-600 transition-colors mt-8"
        >
          <PhoneOff size={28} className="text-white" />
        </motion.button>
      </motion.div>
    );
  }

  /**
   * Render active call UI
   */
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      onClick={handleTap}
      className="relative w-full h-screen bg-black overflow-hidden"
    >
      {/* Remote video (fullscreen) */}
      <video
        ref={remoteVideoRef}
        autoPlay
        playsInline
        className="absolute inset-0 w-full h-full object-cover"
      />

      {/* Local video (pip) */}
      <motion.div
        initial={{ opacity: 0, scale: 0.8 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ delay: 0.5 }}
        className="absolute top-6 right-6 w-24 h-32 rounded-2xl overflow-hidden shadow-2xl border-2 border-white/20 bg-wa-secondary z-20"
        drag
        dragConstraints={{ top: 0, right: 0, bottom: -400, left: -200 }}
      >
        <video
          ref={localVideoRef}
          autoPlay
          playsInline
          muted
          className="w-full h-full object-cover"
        />
      </motion.div>

      {/* Top overlay */}
      <AnimatePresence>
        {showControls && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="absolute top-0 left-0 right-0 z-30 pt-6 pb-4 px-6"
            style={{ background: 'linear-gradient(to bottom, rgba(0,0,0,0.7), transparent)' }}
          >
            <div className="flex items-center justify-between">
              <button
                onClick={() => { handleEndCall(); navigate(-1); }}
                aria-label="Close call"
                className="text-white/80 hover:text-white p-2 rounded-full hover:bg-white/10 transition-colors"
              >
                ✕
              </button>
              <div className="text-center flex-1">
                <p className="text-white font-semibold">{remoteContact?.name || 'Unknown'}</p>
                <p className="text-wa-accent text-sm">{formatDuration(duration)}</p>
              </div>
              <button onClick={() => toast.info('Participants: You' + (remoteContact?.name ? `, ${remoteContact.name}` : ''))} className="text-white/80 hover:text-white p-2 rounded-full hover:bg-white/10 transition-colors">
                <Users size={20} />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Connecting banner */}
      {callState === 'connecting' && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="absolute top-20 left-0 right-0 z-30 flex justify-center"
        >
          <div className="flex items-center gap-2 bg-wa-accent/20 backdrop-blur-sm rounded-full px-4 py-2">
            <motion.div
              animate={{ rotate: 360 }}
              transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
            >
              <RefreshCw size={14} className="text-wa-accent" />
            </motion.div>
            <span className="text-wa-accent text-sm font-medium">
              Connecting...
            </span>
          </div>
        </motion.div>
      )}

      {/* Bottom controls */}
      <AnimatePresence>
        {showControls && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 20 }}
            className="absolute bottom-0 left-0 right-0 z-30 pb-12 pt-6 px-8"
            style={{ background: 'linear-gradient(to top, rgba(0,0,0,0.75), transparent)' }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Media controls */}
            <div className="flex items-center justify-between mb-8">
              <motion.button
                whileTap={{ scale: 0.9 }}
                onClick={toggleMute}
                aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${
                  isMuted ? 'bg-red-500/80 text-white' : 'bg-white/20 text-white'
                }`}
              >
                {isMuted ? <MicOff size={22} /> : <Mic size={22} />}
              </motion.button>

              <motion.button
                whileTap={{ scale: 0.9 }}
                onClick={handleToggleCamera}
                aria-label={isCameraOff ? 'Turn camera on' : 'Turn camera off'}
                className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${
                  isCameraOff ? 'bg-red-500/80 text-white' : 'bg-white/20 text-white'
                }`}
              >
                {isCameraOff ? <VideoOff size={22} /> : <Video size={22} />}
              </motion.button>

              <motion.button
                whileTap={{ scale: 0.9 }}
                onClick={() => setIsSpeakerOn(!isSpeakerOn)}
                aria-label={isSpeakerOn ? 'Turn speaker off' : 'Turn speaker on'}
                className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${
                  isSpeakerOn ? 'bg-white/20 text-white' : 'bg-red-500/80 text-white'
                }`}
              >
                {isSpeakerOn ? <Volume2 size={22} /> : <VolumeX size={22} />}
              </motion.button>

              <motion.button
                whileTap={{ scale: 0.9 }}
                onClick={handleFlipCamera}
                aria-label="Flip camera"
                className="w-14 h-14 bg-white/20 text-white rounded-full flex items-center justify-center hover:bg-white/30 transition-colors"
              >
                <RotateCcw size={22} />
              </motion.button>
            </div>

            {/* End call button */}
            <div className="flex justify-center">
              <motion.button
                whileTap={{ scale: 0.9 }}
                onClick={handleEndCall}
                aria-label="End call"
                className="w-16 h-16 bg-red-500 rounded-full flex items-center justify-center shadow-xl hover:bg-red-600 transition-colors"
              >
                <PhoneOff size={28} className="text-white" />
              </motion.button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}