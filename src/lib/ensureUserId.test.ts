import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { beforeEach, expect, it, vi } from 'vitest';
import { ensureUserId } from './ensureUserId';

const auth = vi.hoisted(() => ({ getSession: vi.fn(), signInAnonymously: vi.fn() }));
vi.mock('./supabase', () => ({ supabase: { auth } }));

beforeEach(() => {
  auth.getSession.mockReset();
  auth.signInAnonymously.mockReset().mockResolvedValue({ data: { user: { id: 'new-user' } }, error: null });
});

it('keeps the stored session', async () => {
  auth.getSession.mockResolvedValue({ data: { session: { user: { id: 'stored-user' } } }, error: null });
  await expect(ensureUserId('token')).resolves.toBe('stored-user');
  expect(auth.signInAnonymously).not.toHaveBeenCalled();
});

it('does not replace the session after a network failure', async () => {
  const error = new AuthRetryableFetchError('Failed to fetch', 0);
  auth.getSession.mockResolvedValue({ data: { session: null }, error });
  await expect(ensureUserId('token')).rejects.toBe(error);
  expect(auth.signInAnonymously).not.toHaveBeenCalled();
});

it.each([
  ['there is no session', null],
  ['the session was revoked', new AuthApiError('Invalid Refresh Token', 400, 'refresh_token_not_found')],
])('signs in anonymously when %s', async (_case, error) => {
  auth.getSession.mockResolvedValue({ data: { session: null }, error });
  await expect(ensureUserId('token')).resolves.toBe('new-user');
  expect(auth.signInAnonymously).toHaveBeenCalledExactlyOnceWith({ options: { captchaToken: 'token' } });
});

it('passes on a failed sign-in', async () => {
  const error = new AuthApiError('captcha failed', 400, 'captcha_failed');
  auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
  auth.signInAnonymously.mockResolvedValue({ data: { user: null }, error });
  await expect(ensureUserId('token')).rejects.toBe(error);
});
