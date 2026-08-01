import { useState, useEffect, useRef, useMemo, memo } from 'react';
import type { ReactNode } from 'react';
import { useParams, useNavigate } from 'react-router';
import {
  PhoneOff, Mic, MicOff, Volume2, VolumeX, Video, MessageSquare, MoreVertical
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { toast } from 'sonner';
import { useApp } from '../context/AppContext';
import Avatar from './Avatar';
import { useSocketCall } from '../../utils/hooks/useSocketCall';

const _MAX_RECONNECT_ATTEMPTS = 5;

function VoiceCallScreen() {
  const { id: contactId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { contacts, currentUser, saveCallRecord } = useApp();
  const contact = useMemo(() => contacts.find(c => c.id === contactId) || (contactId === currentUser?.userId && currentUser ? {
    id: currentUser.userId,
    userId: currentUser.userId,
    name: `${currentUser.name} (You)`,
    avatar: currentUser.avatar,
    avatarColor: '#4D91FB',
    initials: currentUser.name[0]?.toUpperCase() || 'U',
    isOnline: true,
    lastSeen: 'online',
    about: currentUser.about || 'Available'
  } : null), [contacts, contactId, currentUser]);

  const {
    activeCall,
    localStream: _hookLocalStream,
    remoteStream: _remoteStream,
    audioMuted,
    callDuration,
    initiateCall,
    acceptCall,
    rejectCall: _rejectCall,
    endCall: hookEndCall,
    toggleAudio,
  } = useSocketCall(currentUser?.userId || '');

  const [callState, setCallState] = useState<'calling' | 'connected' | 'ended'>('calling');
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeakerOn, setIsSpeakerOn] = useState(false);
  const [_duration, setDuration] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval>>();
  const navigateTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const isReceiverRef = useRef(false);
  const callEndedRef = useRef(false);
  const durationRef = useRef(0);

  useEffect(() => {
    if (!contact && !currentUser) {
      navigate('/app');
    }
  }, [contact, currentUser, navigate]);

  // Sync call state from hook
  useEffect(() => {
    if (!activeCall) return;

    if (activeCall.status === 'ringing') {
      setCallState('calling');
    } else if (activeCall.status === 'connected') {
      setCallState('connected');
    } else if (activeCall.status === 'ended') {
      setCallState('ended');
      if (!callEndedRef.current) {
        callEndedRef.current = true;
        clearInterval(timerRef.current);
        if (currentUser && contactId) {
          saveCallRecord(contactId, 'voice', isReceiverRef.current ? 'incoming' : 'outgoing', durationRef.current).catch(() => {});
        }
        navigateTimerRef.current = setTimeout(() => navigate(-1), 1500);
      }
    }
  }, [activeCall?.status, activeCall, currentUser, contactId, saveCallRecord, navigate]);

  // Sync duration from hook
  useEffect(() => {
    durationRef.current = callDuration;
    setDuration(callDuration);
  }, [callDuration]);

  // Sync audio mute state from hook
  useEffect(() => {
    setIsMuted(audioMuted);
  }, [audioMuted]);

  // Start the call on mount
  useEffect(() => {
    if (!contact || !currentUser) return;

    const params = new URLSearchParams(window.location.search || window.location.hash.split('?')[1]);
    const isReceiver = params.get('received') === 'true';
    isReceiverRef.current = isReceiver;

    if (isReceiver && activeCall?.callId) {
      acceptCall(activeCall.callId);
    } else if (contact) {
      initiateCall(contact.id, 'voice');
    }

    return () => {
      if (navigateTimerRef.current) clearTimeout(navigateTimerRef.current);
    };
  }, [contact?.id, currentUser?.userId, activeCall?.callId, acceptCall, initiateCall, contact, currentUser]);

  useEffect(() => {
    if (callState === 'connected') {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = setInterval(() => setDuration(d => { durationRef.current = d + 1; return d + 1; }), 1000);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [callState]);

  if (!contact) return null;

  const _formatDuration = (s: number) => {
    const m = Math.floor(s / 60).toString().padStart(2, '0');
    const sec = (s % 60).toString().padStart(2, '0');
    return `${m}:${sec}`;
  };

  const toggleMute = () => {
    toggleAudio();
  };

  const toggleSpeaker = () => {
    const next = !isSpeakerOn;
    setIsSpeakerOn(next);
    // NOTE: Actual speaker routing requires @capacitor-community/speaker plugin
    toast.info(next ? 'Speaker on' : 'Speaker off');
  };

  const handleEndCall = () => {
    callEndedRef.current = true;
    setCallState('ended');
    clearInterval(timerRef.current);

    hookEndCall();

    if (currentUser && contactId) {
      saveCallRecord(contactId, 'voice', isReceiverRef.current ? 'incoming' : 'outgoing', durationRef.current).catch(() => {});
    }

    navigateTimerRef.current = setTimeout(() => navigate(-1), 1500);
  };

  return (
    <div className="h-full w-full relative overflow-hidden flex flex-col items-center">
      {/* Background */}
      <div
        className="absolute inset-0"
        style={{
          /* Call screens require a consistent dark gradient regardless of theme — hardcoded intentionally */
          background: `linear-gradient(to bottom, #1a2a35, #0d1a20)`,
        }}
      />

      {/* Avatar background blur */}
      {contact.avatar && (
        <div
          className="absolute inset-0 opacity-20"
          style={{
            backgroundImage: `url(${contact.avatar})`,
            backgroundSize: 'cover',
            backgroundPosition: 'center',
            filter: 'blur(30px)',
          }}
        />
      )}

      {/* Dark overlay */}
      <div className="absolute inset-0 bg-black/40" />

      {/* Content */}
      <div className="relative z-10 flex flex-col items-center h-full w-full max-w-sm mx-auto px-8">
        {/* Top bar */}
        <div className="flex items-center justify-between w-full pt-safe mb-auto">
          <div className="flex items-center gap-2">
            <div className="w-2 h-2 rounded-full bg-wa-accent animate-pulse" />
            <span className="text-white/80 text-sm">Veill</span>
          </div>
          <button onClick={() => toast.info('Call options coming soon')} className="text-white/60 hover:text-white p-2">
            <MoreVertical size={20} />
          </button>
        </div>

        {/* Main contact info */}
        <div className="flex flex-col items-center gap-4 mt-8">
          {/* Animated rings */}
          <div className="relative flex items-center justify-center">
            {callState === 'calling' && (
              <>
                {[1, 2, 3].map(i => (
                  <motion.div
                    key={i}
                    className="absolute rounded-full border border-wa-accent/30"
                    animate={{
                      width: [90, 90 + i * 40, 90 + i * 40],
                      height: [90, 90 + i * 40, 90 + i * 40],
                      opacity: [0, 0.5, 0],
                    }}
                    transition={{
                      duration: 2,
                      repeat: Infinity,
                      delay: i * 0.5,
                    }}
                  />
                ))}
              </>
            )}
            <motion.div
              animate={callState === 'connected' ? { scale: [1, 1.04, 1] } : {}}
              transition={{ duration: 2, repeat: Infinity }}
            >
              <Avatar
                src={contact.avatar}
                name={contact.name}
                color={contact.avatarColor}
                size={90}
              />
            </motion.div>
          </div>

          <div className="text-center">
            <h2 className="text-white" style={{ fontSize: '1.6rem', fontWeight: 300 }}>
              {contact.name}
            </h2>
            <AnimatePresence mode="wait">
              {callState === 'calling' && (
                <motion.div
                  key="calling"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="flex items-center justify-center gap-1 mt-2"
                >
                  <span className="text-white/60" style={{ fontSize: '0.95rem' }}>Calling</span>
                  {[0, 1, 2].map(i => (
                    <motion.span
                      key={i}
                      className="text-white/60"
                      animate={{ opacity: [0, 1, 0] }}
                      transition={{ duration: 1.2, repeat: Infinity, delay: i * 0.3 }}
                    >.</motion.span>
                  ))}
                </motion.div>
              )}
              {callState === 'ended' && (
                <motion.p
                  key="ended"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="text-red-400 mt-1"
                  style={{ fontSize: '0.95rem' }}
                >
                  Call ended
                </motion.p>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Status indicators */}
        {callState === 'connected' && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex items-center gap-2 mt-4 bg-white/10 rounded-full px-4 py-1.5"
          >
            <div className="w-2 h-2 rounded-full bg-wa-accent animate-pulse" />
            <span className="text-white/80 text-xs">End-to-end encrypted</span>
          </motion.div>
        )}

        {/* Controls */}
        <div className="mt-auto pb-safe w-full">
          <div className="grid grid-cols-4 gap-4 mb-8">
            <CallButton
              icon={isMuted ? <MicOff size={22} /> : <Mic size={22} />}
              label={isMuted ? 'Unmute' : 'Mute'}
              active={isMuted}
              onClick={toggleMute}
            />
            <CallButton
              icon={<Video size={22} />}
              label="Video"
              onClick={() => { navigate(`/call/video/${contactId}`); }}
            />
            <CallButton
              icon={isSpeakerOn ? <Volume2 size={22} /> : <VolumeX size={22} />}
              label="Speaker"
              active={isSpeakerOn}
              onClick={toggleSpeaker}
            />
            <CallButton
              icon={<MessageSquare size={22} />}
              label="Message"
              onClick={() => { handleEndCall(); navigate(-1); }}
            />
          </div>

          {/* End call */}
          <div className="flex justify-center">
            <motion.button
              onClick={handleEndCall}
              whileTap={{ scale: 0.9 }}
              aria-label="End call"
              className="w-16 h-16 bg-red-500 rounded-full flex items-center justify-center shadow-xl hover:bg-red-600 transition-colors"
            >
              <PhoneOff size={28} className="text-white" />
            </motion.button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CallButton({ icon, label, active, onClick }: {
  icon: ReactNode;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      className={`flex flex-col items-center gap-2 transition-all`}
    >
      <div className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${active ? 'bg-white text-wa-main' : 'bg-white/15 text-white hover:bg-white/25'}`}>
        {icon}
      </div>
      <span className="text-white/70" style={{ fontSize: '0.7rem' }}>{label}</span>
    </button>
  );
}

export default memo(VoiceCallScreen);
