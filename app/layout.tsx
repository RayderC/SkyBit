import type { Metadata, Viewport } from 'next';
import { JetBrains_Mono } from 'next/font/google';
import './globals.css';
import { UploadProvider } from '@/components/UploadManager';
import Navigation from '@/components/Navigation';
import CircuitBackground from '@/components/CircuitBackground';

// Downloaded when the app is built and served from here: the security policy blocks fonts from other sites.
const mono = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500', '700'], variable: '--font-jetbrains', display: 'swap' });

export const metadata: Metadata = {
  title: 'SkyBit',
  description: 'Your personal cloud file explorer',
  manifest: '/manifest.json',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black',
    title: 'SkyBit',
  },
  icons: {
    apple: '/icons/apple-touch-icon-180x180.png',
    icon: '/favicon.png',
  },
};

export const viewport: Viewport = {
  themeColor: '#7c0eb3',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon-180x180.png" />
        <script
          dangerouslySetInnerHTML={{
            __html: `
              if ('serviceWorker' in navigator) {
                window.addEventListener('load', () => {
                  navigator.serviceWorker.register('/sw.js').catch(() => {});
                });
              }
            `,
          }}
        />
      </head>
      <body className={mono.variable}>
        <CircuitBackground />
        <UploadProvider>
          <Navigation />
          <main>{children}</main>
        </UploadProvider>
      </body>
    </html>
  );
}
