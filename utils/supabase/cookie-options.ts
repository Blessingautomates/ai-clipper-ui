import type { CookieOptions } from '@supabase/ssr';

export const authCookieOptions = {
  path: '/',
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
} satisfies CookieOptions;
