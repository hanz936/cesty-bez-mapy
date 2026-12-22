import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { supabase } from './supabase';

/**
 * ID zákazníka: stávající session, jinak nové anonymní přihlášení. Po výpadku sítě session
 * v úložišti zůstává, proto se chyba vyhodí (`isAuthRetryableFetchError`) a session se nenahradí:
 * nový uživatel by nevlastnil žádost o itinerář, kterou zákazník platí.
 */
export async function ensureUserId(captchaToken: string): Promise<string> {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (session) return session.user.id;
  if (isAuthRetryableFetchError(error)) throw error;

  const { data, error: signInError } = await supabase.auth.signInAnonymously({ options: { captchaToken } });
  if (signInError) throw signInError;
  return data.user!.id;
}
