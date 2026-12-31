import Link from 'next/link';

export default function NotFound() {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          background: '#0E0E0E',
          color: '#fff',
          fontFamily:
            'Plus Jakarta Sans, ui-sans-serif, system-ui, sans-serif',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
        }}
      >
        <main
          style={{
            width: '100%',
            maxWidth: 440,
            background: '#1A1919',
            borderRadius: 12,
            padding: '40px 24px',
          }}
        >
          <p style={{ margin: 0, opacity: 0.8 }}>EverywherePoster</p>
          <h1 style={{ margin: '16px 0 12px', fontSize: 32 }}>
            This page could not be found
          </h1>
          <p style={{ margin: '0 0 24px', lineHeight: 1.5, color: '#d4d4d4' }}>
            The link may be mistyped or no longer available. You can sign in or
            create an account to continue.
          </p>
          <p style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: 0 }}>
            <Link href="/auth/login" style={{ color: '#fff' }}>
              Sign in
            </Link>
            <Link href="/auth" style={{ color: '#fff' }}>
              Sign up
            </Link>
          </p>
        </main>
      </body>
    </html>
  );
}
