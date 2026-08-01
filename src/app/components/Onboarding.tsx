import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { useApp } from '../context/AppContext';
import type { CurrentUser } from '../context/AppContext';
import services from '../../utils/firebaseServices';
import { motion, AnimatePresence } from 'motion/react';
import { ChevronRight, ChevronLeft, Mail, Shield, Camera, Check, Copy, AtSign, Loader2, Lock, User as UserIcon } from 'lucide-react';
import { validateEmail, validatePassword, validateUsername, loginLimiter, registerLimiter } from '../../utils/validators';
const { authService } = services;

export default function Onboarding() {
  const navigate = useNavigate();
  const { login, register, updateCurrentUser } = useApp();
  
  // State
  const [step, setStep] = useState(0); // 0: Welcome, 1: Auth (Login/Reg), 2: Verify, 3: Profile
  const [isLogin, setIsLogin] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  
  // Form Data
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [generatedId, setGeneratedId] = useState('');
  const [idCopied, setIdCopied] = useState(false);
  
  // Verification State
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState(false);
  const [resendSent, setResendSent] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);

  // Cleanup avatar preview URL on unmount
  useEffect(() => {
    return () => {
      if (avatarPreview) {
        URL.revokeObjectURL(avatarPreview);
      }
    };
  }, [avatarPreview]);

  const isValidEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

  const handleAvatarSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const MAX_SIZE = 256;
        let w = img.width;
        let h = img.height;
        if (w > h) { if (w > MAX_SIZE) { h = Math.round(h * MAX_SIZE / w); w = MAX_SIZE; } }
        else { if (h > MAX_SIZE) { w = Math.round(w * MAX_SIZE / h); h = MAX_SIZE; } }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(img, 0, 0, w, h);
        setAvatarPreview(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.src = ev.target?.result as string;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  // ─── Verification Polling ──────────────────────────────────────────────────
  
  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    if (step === 2 && !verified) {
      interval = setInterval(async () => {
        const user = await authService.reloadUser();
        if (user?.emailVerified) {
          setVerified(true);
          clearInterval(interval);
          setTimeout(() => setStep(3), 1500);
        }
      }, 3000);
    }
    return () => clearInterval(interval);
  }, [step, verified]);

  // ─── Handlers ──────────────────────────────────────────────────────────────

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    setError('');
    setLoading(true);
    try {
      // Input validation
      const validEmail = validateEmail(email);
      validatePassword(password);

      if (!isLogin) {
        validateUsername(username);
      }

      // Rate limiting
      const limiter = isLogin ? loginLimiter : registerLimiter;
      await limiter.checkLimit(validEmail);

      if (isLogin) {
        const result = await login(validEmail, password);
        if (!result?.success) {
          setError(result?.message || 'Incorrect email or password. Please try again.');
        } else if (result?.emailVerified === false) {
          setStep(2);
        } else {
          navigate('/app');
        }
      } else {
        const result = await register(validEmail, username, password);
        if (result?.success) {
          setStep(2);
        } else {
          setError(result?.message || 'Registration failed. Please try again.');
        }
      }
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      const errorCode = err && typeof err === 'object' && 'code' in err ? (err as { code: string }).code : undefined;
      if (error.message?.includes('Rate limit exceeded')) {
        setError(error.message);
      } else if (errorCode) {
        switch (errorCode) {
          case 'auth/invalid-credential':
            setError('Incorrect email or password. Please try again or register.');
            break;
          case 'auth/user-not-found':
            setError('No account found with this email. Please register first.');
            break;
          case 'auth/wrong-password':
            setError('Incorrect password. Please try again.');
            break;
          case 'auth/email-already-in-use':
            setError('An account already exists with this email.');
            break;
          case 'auth/weak-password':
            setError('Password is too weak (min 6 characters).');
            break;
          default:
            setError(error.message || 'Authentication failed. Please check your credentials.');
        }
      } else {
        setError(error.message || 'Authentication failed. Please check your credentials.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleManualVerify = async () => {
    setVerifying(true);
    setError('');
    try {
      const user = await authService.reloadUser();
      if (user?.emailVerified) {
        setVerified(true);
        setTimeout(() => setStep(3), 1000);
      } else {
        setError('Email not verified yet. Please click the link in your inbox.');
      }
    } catch {
      setError('Verification check failed. Please try again.');
    } finally {
      setVerifying(false);
    }
  };

  const handleResend = async () => {
    try {
      await authService.resendEmailVerification();
      setResendSent(true);
      setTimeout(() => setResendSent(false), 3000);
    } catch (err: unknown) {
      setResendSent(false);
      setError(err instanceof Error ? err.message : 'Failed to resend');
    }
  };

  const handleFinish = async () => {
    if (!name.trim()) return;
    if (!generatedId) {
      setError('Please wait for your unique ID to generate.');
      return;
    }
    setLoading(true);
    try {
      const userId = generatedId;
      const updates: Partial<CurrentUser> & { userId: string } = { name: name.trim(), userId, about: 'Available' };
      if (avatarPreview) updates.avatar = avatarPreview;
      await updateCurrentUser(updates);
      navigate('/app');
    } catch {
      setError('Failed to save profile. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  // ─── Real-time Unique ID Generation ───────────────────────────────────────
  useEffect(() => {
    if (!name.trim()) {
      setGeneratedId('');
      return;
    }

    const timer = setTimeout(async () => {
      const uniqueId = await services.generateUniqueUserId(name);
      setGeneratedId(uniqueId);
    }, 500); // Debounce to avoid too many Firestore lookups

    return () => clearTimeout(timer);
  }, [name]);

  const steps = [
    // Step 0: Welcome
    <motion.div
      key="welcome"
      className="flex flex-col items-center justify-between h-full px-8 py-12"
      initial={{ opacity: 0, x: 40 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -40 }}
    >
      <div />
      <div className="flex flex-col items-center gap-8">
        <div className="w-36 h-36 bg-wa-accent/10 rounded-full flex items-center justify-center overflow-hidden">
          <img src="/icon-512.png" alt="Veill" className="w-24 h-24 object-cover rounded-[24px]" />
        </div>
        <div className="text-center">
          <h1 className="text-wa-primary mb-3" style={{ fontSize: '1.75rem', fontWeight: 700 }}>Welcome to Veill</h1>
          <p className="text-wa-text-secondary leading-relaxed" style={{ fontSize: '0.9rem' }}>
            Secure messaging powered by Firebase. Tap "Get Started" to create your account or login.
          </p>
        </div>
      </div>
      <button
        onClick={() => setStep(1)}
        className="w-full bg-wa-accent text-white rounded-full py-3.5 flex items-center justify-center gap-2 active:bg-[#008f72] transition-colors shadow-lg"
        style={{ fontWeight: 600, fontSize: '0.95rem' }}
      >
        Get Started <ChevronRight size={18} />
      </button>
    </motion.div>,

    // Step 1: Auth (Login/Register)
    <motion.div
      key="auth"
      className="flex flex-col h-full px-6 py-12"
      initial={{ opacity: 0, x: 40 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -40 }}
    >
      <button onClick={() => setStep(0)} className="self-start mb-6 text-wa-accent flex items-center gap-1">
        <ChevronLeft size={20} />
        <span style={{ fontSize: '0.95rem' }}>Back</span>
      </button>
      <div className="flex flex-col items-center gap-6 flex-1">
        <div className="w-20 h-20 bg-wa-accent/10 rounded-full flex items-center justify-center">
          {isLogin ? <Lock size={32} className="text-wa-accent" /> : <UserIcon size={32} className="text-wa-accent" />}
        </div>
        <div className="text-center">
          <h2 className="text-wa-primary mb-2" style={{ fontSize: '1.4rem', fontWeight: 700 }}>
            {isLogin ? 'Welcome back' : 'Create account'}
          </h2>
          <p className="text-wa-text-secondary" style={{ fontSize: '0.875rem' }}>
            {isLogin ? 'Login to your Veill account' : 'Sign up for secure messaging'}
          </p>
        </div>

        {/* Mode Toggle */}
        <div className="w-full bg-wa-secondary p-1 rounded-full flex">
          <button
            onClick={() => { setIsLogin(true); setError(''); }}
            className={`flex-1 py-2 rounded-full text-sm font-semibold transition-all ${isLogin ? 'bg-wa-main text-wa-accent shadow-sm' : 'text-wa-text-muted'}`}
          >
            Login
          </button>
          <button
            onClick={() => { setIsLogin(false); setError(''); }}
            className={`flex-1 py-2 rounded-full text-sm font-semibold transition-all ${!isLogin ? 'bg-wa-main text-wa-accent shadow-sm' : 'text-wa-text-muted'}`}
          >
            Register
          </button>
        </div>

        {error && (
          <div className="w-full bg-red-500/10 text-red-400 px-4 py-3 rounded-xl text-xs text-center border border-red-500/20" role="alert" aria-live="assertive">
            {error}
          </div>
        )}

        {success && (
          <div className="w-full bg-green-500/10 text-green-400 px-4 py-3 rounded-xl text-xs text-center border border-green-500/20" role="status" aria-live="polite">
            {success}
          </div>
        )}

        <form onSubmit={handleAuthSubmit} className="w-full space-y-4">
          <div className="space-y-3">
            <div className="border-b-2 border-wa-border/50 focus-within:border-wa-accent flex items-center gap-3 py-2 transition-colors">
              <Mail size={18} className="text-wa-text-muted" />
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="Email address"
                aria-label="Email address"
                className="flex-1 outline-none text-wa-primary bg-transparent placeholder-wa-text-muted/50"
                style={{ fontSize: '1rem' }}
                required
              />
            </div>

            {!isLogin && (
              <div className="border-b-2 border-wa-border/50 focus-within:border-wa-accent flex items-center gap-3 py-2 transition-colors">
                <AtSign size={18} className="text-wa-text-muted" />
                <input
                  type="text"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  placeholder="Username"
                  aria-label="Username"
                  className="flex-1 outline-none text-wa-primary bg-transparent placeholder-wa-text-muted/50"
                  style={{ fontSize: '1rem' }}
                  required={!isLogin}
                />
              </div>
            )}

            <div className="border-b-2 border-wa-border/50 focus-within:border-wa-accent flex items-center gap-3 py-2 transition-colors">
              <Shield size={18} className="text-wa-text-muted" />
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="Password"
                aria-label="Password"
                className="flex-1 outline-none text-wa-primary bg-transparent placeholder-wa-text-muted/50"
                style={{ fontSize: '1rem' }}
                required
                minLength={6}
              />
            </div>
          </div>

          {isLogin && (
            <div className="flex justify-end">
              <button 
                type="button"
                onClick={async () => {
                  if (!isValidEmail(email)) {
                    setError('Please enter your email first to reset password');
                    return;
                  }
                  try {
                    await authService.sendPasswordReset(email);
                    setSuccess('Password reset link sent to your email!');
                    setError('');
                  } catch {
                    setError('Failed to send reset link');
                    setSuccess('');
                  }
                }}
                className="text-xs text-wa-accent font-medium hover:underline"
              >
                Forgot password?
              </button>
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !isValidEmail(email) || password.length < 6 || (!isLogin && username.length < 3)}
            className={`w-full rounded-full py-3.5 flex items-center justify-center gap-2 transition-all mt-2 ${loading ? 'bg-wa-secondary' : 'bg-wa-accent text-white shadow-md'}`}
            style={{ fontWeight: 600 }}
          >
            {loading ? <Loader2 size={20} className="animate-spin text-wa-accent" /> : (isLogin ? 'Login' : 'Sign Up')}
            {!loading && <ChevronRight size={18} />}
          </button>
        </form>

        <p className="text-wa-text-secondary text-sm pt-2">
          {isLogin ? "New to Veill?" : "Have an account?"}{' '}
          <span
            className="text-wa-accent font-semibold cursor-pointer"
            role="button"
            tabIndex={0}
            onClick={() => setIsLogin(!isLogin)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setIsLogin(!isLogin); } }}
          >
            {isLogin ? 'Create one' : 'Login here'}
          </span>
        </p>
      </div>
    </motion.div>,

    // Step 2: Email Verification
    <motion.div
      key="verify"
      className="flex flex-col h-full px-6 py-12"
      initial={{ opacity: 0, x: 40 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -40 }}
    >
      <div className="flex flex-col items-center gap-6 flex-1 text-center">
        <div className={`w-24 h-24 rounded-full flex items-center justify-center transition-all duration-700 ${verified ? 'bg-green-500 shadow-[0_0_30px_rgba(34,197,94,0.3)]' : 'bg-wa-accent/10 animate-pulse'}`}>
          <AnimatePresence mode="wait">
            {verified
              ? <motion.div key="check" initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', damping: 12 }}>
                  <Check size={48} className="text-white" />
                </motion.div>
              : <motion.div key="mail" initial={{ scale: 0.8 }} animate={{ scale: 1 }}>
                  <Mail size={40} className="text-wa-accent" />
                </motion.div>
            }
          </AnimatePresence>
        </div>
        
        <div className="space-y-3">
          <h2 className="text-wa-primary" style={{ fontSize: '1.6rem', fontWeight: 800 }}>
            {verified ? 'Email Verified!' : 'Verify your email'}
          </h2>
          <p className="text-wa-text-secondary leading-relaxed" style={{ fontSize: '0.95rem' }}>
            {verified
              ? "Great! Your account is now active. Let's finish setting up your profile."
              : <>A verification link has been sent to:<br/><span className="text-wa-primary font-bold">{email}</span></>
            }
          </p>
        </div>

        {!verified && (
          <div className="w-full space-y-4 pt-4">
            <div className="bg-wa-accent/10 border border-wa-accent/20 rounded-2xl p-5 text-left space-y-3">
              <p className="text-wa-primary text-sm font-bold flex items-center gap-2">
                <Shield size={16} className="text-wa-accent" />
                How to verify:
              </p>
              <ul className="text-wa-text-secondary text-sm space-y-2.5">
                <li className="flex gap-2">
                  <span className="w-5 h-5 rounded-full bg-wa-accent text-white text-[10px] flex items-center justify-center flex-shrink-0 mt-0.5">1</span>
                  <span>Open your email app and find the mail from <b>Veill</b>.</span>
                </li>
                <li className="flex gap-2">
                  <span className="w-5 h-5 rounded-full bg-wa-accent text-white text-[10px] flex items-center justify-center flex-shrink-0 mt-0.5">2</span>
                  <span>Click the <b>verification link</b> inside the email.</span>
                </li>
                <li className="flex gap-2">
                  <span className="w-5 h-5 rounded-full bg-wa-accent text-white text-[10px] flex items-center justify-center flex-shrink-0 mt-0.5">3</span>
                  <span>Return here to automatically continue.</span>
                </li>
              </ul>
            </div>

            {error && <p className="text-red-500 text-sm font-medium">{error}</p>}
            {resendSent && <p className="text-wa-accent text-sm font-medium animate-bounce">✅ New link sent to your inbox!</p>}

            <div className="space-y-3 pt-2">
              <button
                onClick={handleManualVerify}
                disabled={verifying}
                className="w-full bg-wa-accent text-white rounded-full py-4 flex items-center justify-center gap-2 font-bold shadow-lg active:scale-95 transition-transform disabled:opacity-70"
              >
                {verifying ? <Loader2 size={20} className="animate-spin" /> : "I've Verified My Email"}
              </button>
              
              <div className="flex flex-col gap-2">
                <button
                  onClick={handleResend}
                  className="text-wa-accent py-2 text-sm font-bold hover:underline"
                >
                  Resend verification email
                </button>
                <button
                  onClick={() => { setStep(1); setIsLogin(true); setError(''); }}
                  className="text-wa-text-muted py-2 text-sm font-medium flex items-center justify-center gap-1"
                >
                  <ChevronLeft size={16} /> Back to login
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </motion.div>,

    // Step 3: Profile Setup
    <motion.div
      key="profile"
      className="flex flex-col h-full px-6 py-12"
      initial={{ opacity: 0, x: 40 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -40 }}
    >
      <div className="flex flex-col items-center gap-6 flex-1">
        <div className="w-20 h-20 bg-wa-accent/10 rounded-full flex items-center justify-center">
          <Camera size={32} className="text-wa-accent" />
        </div>
        <div className="text-center">
          <h2 className="text-wa-primary mb-2" style={{ fontSize: '1.4rem', fontWeight: 700 }}>Almost there</h2>
          <p className="text-wa-text-secondary" style={{ fontSize: '0.875rem' }}>
            Set your display name and your unique Veill ID will be ready.
          </p>
        </div>
        <div className="w-full space-y-5">
          <div className="flex justify-center">
            <div className="relative cursor-pointer" onClick={() => avatarInputRef.current?.click()}>
              <div className="w-24 h-24 rounded-full bg-[#DFE5E7] flex items-center justify-center overflow-hidden">
                {avatarPreview ? (
                  <img src={avatarPreview} alt="Profile" className="w-full h-full object-cover" />
                ) : (
                  <Camera size={32} className="text-wa-text-muted" />
                )}
              </div>
              <div className="absolute bottom-0 right-0 w-8 h-8 bg-wa-accent rounded-full flex items-center justify-center shadow-md">
                <Camera size={14} className="text-white" />
              </div>
            </div>
          </div>
          <input ref={avatarInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={handleAvatarSelect} />
          <div className="border-b-2 border-wa-accent flex items-center gap-2">
            <input
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="Display Name"
              aria-label="Display name"
              className="flex-1 outline-none py-3 text-wa-primary bg-transparent placeholder-wa-text-muted/50"
              style={{ fontSize: '1.1rem' }}
              maxLength={25}
            />
            <span className="text-wa-text-muted text-xs">{25 - name.length}</span>
          </div>

          {generatedId && (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-wa-accent/10 border border-wa-accent/30 rounded-xl px-4 py-3"
            >
              <p className="text-wa-text-secondary mb-1" style={{ fontSize: '0.75rem' }}>Your Unique ID</p>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <AtSign size={16} className="text-wa-accent" />
                  <span className="text-wa-primary" style={{ fontWeight: 700, fontSize: '1rem', letterSpacing: '0.5px' }}>
                    {generatedId}
                  </span>
                </div>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(generatedId).catch(() => {});
                    setIdCopied(true);
                    setTimeout(() => setIdCopied(false), 2000);
                  }}
                  className="text-wa-accent flex items-center gap-1"
                  style={{ fontSize: '0.78rem' }}
                >
                  {idCopied ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy</>}
                </button>
              </div>
            </motion.div>
          )}
        </div>
      </div>
      <button
        onClick={handleFinish}
        disabled={!name.trim()}
        className={`w-full rounded-full py-3.5 flex items-center justify-center gap-2 transition-all ${name.trim() ? 'bg-wa-accent text-white shadow-lg' : 'bg-wa-secondary text-wa-text-muted'}`}
        style={{ fontWeight: 600 }}
      >
        Done <Check size={18} />
      </button>
    </motion.div>,
  ];

  return (
    <div className="h-dvh-safe w-full bg-wa-main flex flex-col overflow-hidden max-w-md mx-auto shadow-2xl">
      {/* Progress bar */}
      <div className="h-1.5 bg-wa-secondary flex-shrink-0 pt-safe" role="progressbar" aria-valuenow={step} aria-valuemin={0} aria-valuemax={3} aria-label="Onboarding progress">
        <motion.div
          className="h-full bg-wa-accent"
          animate={{ width: `${(step / 3) * 100}%` }}
          transition={{ duration: 0.3 }}
        />
      </div>
      <div className="flex-1 overflow-hidden relative">
        <AnimatePresence mode="wait">
          {steps[step]}
        </AnimatePresence>
      </div>
    </div>
  );
}