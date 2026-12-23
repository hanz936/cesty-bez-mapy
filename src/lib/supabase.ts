import { createClient } from '@supabase/supabase-js'
import {
  AUTH_REQUEST_TIMEOUT_MS,
  createAuthTimeoutFetch,
} from './authRequestTimeout'
import type { Database } from '../types/database.types'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Missing Supabase environment variables. Check your .env.local file.'
  )
}

export const supabase = createClient<Database>(supabaseUrl, supabaseAnonKey, {
  global: { fetch: createAuthTimeoutFetch(AUTH_REQUEST_TIMEOUT_MS) },
})

/** For Edge Functions that need no sign-in: the request does not wait until an expired session is refreshed. */
export const supabaseWithoutSession = createClient<Database>(supabaseUrl, supabaseAnonKey, {
  accessToken: () => Promise.resolve(null),
})
