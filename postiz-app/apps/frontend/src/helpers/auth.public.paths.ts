const LOGIN_ALIASES = new Set(['/login', '/signin', '/sign-in']);
const SIGNUP_ALIASES = new Set([
  '/signup',
  '/sign-up',
  '/register',
  '/auth/register',
  '/auth/signup',
]);
const RESET_ALIASES = new Set(['/auth/reset', '/reset', '/reset-password']);

export function resolvePublicAuthAlias(pathname: string): string | null {
  if (LOGIN_ALIASES.has(pathname)) {
    return '/auth/login';
  }
  if (SIGNUP_ALIASES.has(pathname)) {
    return '/auth';
  }
  if (RESET_ALIASES.has(pathname)) {
    return '/auth/forgot';
  }
  return null;
}

export function signedOutAppRedirectPath(pathname: string): string {
  return pathname === '/' ? '/auth' : '/auth/login';
}
