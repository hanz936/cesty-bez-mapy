import { FunctionsFetchError, FunctionsHttpError } from '@supabase/supabase-js';
import { expect, it } from 'vitest';
import { getFunctionErrorMessage } from './functionErrors';

const answered = (body: string) => new FunctionsHttpError(new Response(body, { status: 500 }));

it.each([
  ['the text of the server', answered('{"error":"Věta pro zákazníka."}'), 'Věta pro zákazníka.'],
  ['a crash of the function', answered('{"error":"internal_error"}'), 'Náhradní text'],
  ['an answer without our text', answered('{"message":"Unauthorized"}'), 'Náhradní text'],
  ['an answer that is not JSON', answered('<html>'), 'Náhradní text'],
  ['JSON null', answered('null'), 'Náhradní text'],
  ['no connection', new FunctionsFetchError(new TypeError('Failed to fetch')), 'Náhradní text'],
])('%s', async (_case, error, text) => {
  expect(await getFunctionErrorMessage(error, 'Náhradní text')).toBe(text);
});
