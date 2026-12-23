import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('calls a function at once although an expired session cannot be refreshed', async () => {
  localStorage.setItem('sb-project-auth-token', JSON.stringify({ access_token: 'a.b.c', refresh_token: 'r', token_type: 'bearer', expires_at: 1, user: {} }));
  const fetch = vi.fn((url: string) => (url.includes('/auth/v1/') ? new Promise<Response>(vi.fn()) : Promise.resolve(Response.json({ ok: true }))));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('VITE_SUPABASE_URL', 'https://project.supabase.test');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'sb_publishable_test');
  const { supabaseWithoutSession } = await import('./supabase');
  expect((await supabaseWithoutSession.functions.invoke('any')).data).toEqual({ ok: true });
});
