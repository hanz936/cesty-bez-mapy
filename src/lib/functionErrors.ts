import { FunctionsHttpError } from '@supabase/supabase-js';

/** Limit pro `functions.invoke`: požadavek, který mlčí, Supabase ukončí až po 150 s. */
export const FUNCTION_TIMEOUT_MS = 20_000;

export const SOME_PDF_MISSING =
  'Některé PDF se teď nepodařilo připravit. Zkus to prosím za chvíli znovu, a když to nepomůže, napiš na cestybezmapy@gmail.com.';

/**
 * Český text z odpovědi Edge Function, jinak `fallback`. Vlastní `message` chyby ze supabase-js
 * je anglická a `internal_error` je kód (withCors), takže ani jedno zákazník nesmí vidět.
 */
export async function getFunctionErrorMessage(fnError: unknown, fallback: string): Promise<string> {
  if (!(fnError instanceof FunctionsHttpError)) return fallback;
  const body = (await (fnError.context as Response).json().catch(() => null)) as { error?: unknown } | null;
  const text = body?.error;
  return typeof text === 'string' && text && text !== 'internal_error' ? text : fallback;
}
