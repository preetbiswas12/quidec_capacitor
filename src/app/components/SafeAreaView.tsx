import { type ReactNode } from 'react';

interface SafeAreaViewProps {
  children: ReactNode;
  className?: string;
  /** Apply top safe area padding for statusbar/notch */
  top?: boolean;
  /** Apply bottom safe area padding for home indicator/nav bar */
  bottom?: boolean;
  /** Apply left safe area padding (landscape mode) */
  left?: boolean;
  /** Apply right safe area padding (landscape mode) */
  right?: boolean;
  /** Use dynamic viewport height instead of 100% */
  fullHeight?: boolean;
  /** Additional styles */
  style?: React.CSSProperties;
}

/**
 * SafeAreaView wraps content to handle notch/statusbar area on iOS and Android.
 * 
 * Uses CSS env(safe-area-inset-*) values which work with:
 * - iOS: Dynamic Island, notch, home indicator
 * - Android: Punch-hole cameras, navigation bar
 * 
 * Requires viewport-fit=cover in index.html (already configured).
 * Requires StatusBar overlaysWebView=true in capacitor.config.ts (already configured).
 */
export default function SafeAreaView({
  children,
  className = '',
  top = false,
  bottom = false,
  left = false,
  right = false,
  fullHeight = false,
  style,
}: SafeAreaViewProps) {
  const paddingClasses = [
    top && 'pt-safe',
    bottom && 'pb-safe',
    left && 'pl-safe',
    right && 'pr-safe',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={`${fullHeight ? 'h-dvh-safe' : 'h-full'} w-full overflow-hidden ${paddingClasses} ${className}`}
      style={style}
    >
      {children}
    </div>
  );
}
