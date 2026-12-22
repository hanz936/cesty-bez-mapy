import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import CustomItineraryForm from './CustomItineraryForm';

const { ensureUserId, insert } = vi.hoisted(() => ({ ensureUserId: vi.fn(), insert: vi.fn() }));
vi.mock('../lib/ensureUserId', () => ({ ensureUserId }));
vi.mock('../lib/supabase', () => ({ supabase: { from: () => ({ insert }) } }));
vi.mock('../components/ui/TurnstileField', () => ({
  default: function FakeTurnstile({ onVerify }: { onVerify: (token: string) => void }) {
    useEffect(() => onVerify('token'), [onVerify]);
    return null;
  },
}));

function submit() {
  render(
    <MemoryRouter>
      <CustomItineraryForm />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByLabelText(/^Jméno a příjmení/), { target: { value: 'Jana' } });
  fireEvent.change(screen.getByLabelText(/^Kontaktní email/), { target: { value: 'jana@example.com' } });
  for (let step = 1; step < 5; step++) fireEvent.click(screen.getByRole('button', { name: /Jdeme dál/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Přidat do košíku' }));
}

beforeEach(() => {
  ensureUserId.mockReset();
  insert.mockReset();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

it('stores the request for the customer it found, with the five columns the database accepts', async () => {
  ensureUserId.mockResolvedValue('stored-user');
  insert.mockReturnValue({ select: () => ({ single: () => Promise.resolve({ data: { id: 'request' }, error: null }) }) });
  submit();
  expect(await screen.findByText('Požadavek byl úspěšně uložen!')).toBeInTheDocument();
  const row = insert.mock.calls[0][0] as Record<string, unknown>;
  expect(Object.keys(row).sort()).toEqual(['auth_user_id', 'customer_email', 'customer_name', 'form_data', 'status']);
  expect(row).toMatchObject({ auth_user_id: 'stored-user', status: 'new' });
});

it('asks to try again later when the session cannot be verified', async () => {
  ensureUserId.mockRejectedValue(new AuthRetryableFetchError('Failed to fetch', 0));
  submit();
  expect(await screen.findByText('Nepodařilo se spojit se serverem. Zkus to prosím znovu za minutu.')).toBeInTheDocument();
  expect(insert).not.toHaveBeenCalled();
});

it('shows the general text after any other failure of the session', async () => {
  ensureUserId.mockRejectedValue(new AuthApiError('captcha failed', 400, 'captcha_failed'));
  submit();
  expect(await screen.findByText('Chyba při odesílání formuláře. Zkus to prosím znovu.')).toBeInTheDocument();
  expect(insert).not.toHaveBeenCalled();
});
