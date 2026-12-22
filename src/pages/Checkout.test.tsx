import { AuthApiError, AuthRetryableFetchError, FunctionsFetchError, FunctionsHttpError } from '@supabase/supabase-js';
import { fireEvent, render, screen } from '@testing-library/react';
import { useEffect, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CartProvider, useCart } from '../contexts';
import Checkout from './Checkout';

const { ensureUserId, invoke } = vi.hoisted(() => ({ ensureUserId: vi.fn(), invoke: vi.fn() }));
vi.mock('../lib/ensureUserId', () => ({ ensureUserId }));
vi.mock('../lib/supabase', () => ({ supabase: { functions: { invoke } } }));
vi.mock('../components/ui/TurnstileField', () => ({
  default: function FakeTurnstile({ onVerify }: { onVerify: (token: string) => void }) {
    useEffect(() => onVerify('token'), [onVerify]);
    return null;
  },
}));

const FALLBACK = 'Nastala chyba při zpracování platby. Zkus to prosím znovu.';
const item = (id: string, title: string) => ({
  id, title, price: 100, image: null, alt: title, duration: '', slug: id, quantity: 1, customItineraryRequestId: null,
});

/** Košík se načítá až v efektu providera; pokladna by s prázdným přesměrovala. */
function WhenCartLoaded({ children }: { children: ReactElement }) {
  return useCart().itemCount > 0 ? children : null;
}

const refused = (status: number, body: string) => ({
  data: null,
  error: new FunctionsHttpError(new Response(body, { status })),
});

async function pay() {
  render(
    <CartProvider>
      <MemoryRouter>
        <WhenCartLoaded>
          <Checkout />
        </WhenCartLoaded>
      </MemoryRouter>
    </CartProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /zaplatit/i }));
}

beforeEach(() => {
  localStorage.setItem('cbm_cart', JSON.stringify([item('guide', 'Toskánsko'), item('retired', 'Vyřazený průvodce')]));
  ensureUserId.mockReset().mockResolvedValue('user');
  invoke.mockReset();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

it.each([400, 429])('shows the text of the server for %i', async (status) => {
  invoke.mockResolvedValue(refused(status, JSON.stringify({ error: 'Věta pro zákazníka.' })));
  await pay();
  expect(await screen.findByText('Věta pro zákazníka.')).toBeInTheDocument();
});

it('names the products that are no longer sold', async () => {
  invoke.mockResolvedValue(
    refused(400, JSON.stringify({ error: 'Některé položky nejsou v prodeji.', unavailable_product_ids: ['retired'] })),
  );
  await pay();
  expect(await screen.findByText('Některé položky nejsou v prodeji. Jde o: Vyřazený průvodce.')).toBeInTheDocument();
});

it.each([
  ['a server failure', refused(500, JSON.stringify({ error: 'Technický popis' }))],
  ['a body that is not JSON', refused(400, '<html>')],
  ['a body without a text', refused(400, '{}')],
  ['a network failure', { data: null, error: new FunctionsFetchError(new Error('x')) }],
  ['an answer without the address', { data: {}, error: null }],
])('shows the general text after %s', async (_case, answer) => {
  invoke.mockResolvedValue(answer);
  await pay();
  expect(await screen.findByText(FALLBACK)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /zaplatit/i })).toBeEnabled();
});

it('asks to try again later when the owner of a paid request cannot be verified', async () => {
  localStorage.setItem('cbm_cart', JSON.stringify([{ ...item('itinerary', 'Itinerář'), customItineraryRequestId: 'request' }]));
  ensureUserId.mockRejectedValue(new AuthRetryableFetchError('Failed to fetch', 0));
  await pay();
  expect(await screen.findByText('Nepodařilo se spojit se serverem. Zkus to prosím znovu za minutu.')).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  ['is refused', new AuthApiError('captcha failed', 400, 'captcha_failed')],
  ['is unavailable', new AuthRetryableFetchError('Failed to fetch', 0)],
])('sells a guide without a user when the sign-in %s', async (_case, error) => {
  ensureUserId.mockRejectedValue(error);
  invoke.mockResolvedValue(refused(400, JSON.stringify({ error: 'Věta pro zákazníka.' })));
  await pay();
  expect(await screen.findByText('Věta pro zákazníka.')).toBeInTheDocument();
});
