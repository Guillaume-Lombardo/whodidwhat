import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Footer } from '@/components/Footer';
import { THEME_SCRIPT } from '@/components/ThemeToggle';
import './globals.css';

export const metadata: Metadata = {
  title: 'whodidwhat',
  description: 'Who wrote what in your GitLab repositories',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        {/* First in the body, not in the head: chunks loaded before hydration add elements to the
            head, and a mismatch there makes React render the whole document again (theme lost). */}
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        {children}
        <Footer />
      </body>
    </html>
  );
}
