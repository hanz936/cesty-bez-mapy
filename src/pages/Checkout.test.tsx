import { AuthApiError, AuthRetryableFetchError, FunctionsFetchError, FunctionsHttpError } from '@supabase/supabase-js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  const alert = screen.getByRole('alert');
  await waitFor(() => expect(alert).toHaveTextContent('Věta pro zákazníka.'));
  expect(alert.nextElementSibling).toBe(screen.getByRole('button', { name: /zaplatit/i }));
});

it('clears the old refusal when the customer tries again', async () => {
  invoke.mockResolvedValueOnce(refused(400, JSON.stringify({ error: 'Věta pro zákazníka.' })));
  invoke.mockReturnValue(new Promise(() => undefined));
  await pay();
  await screen.findByText('Věta pro zákazníka.');
  fireEvent.click(screen.getByRole('button', { name: /zaplatit/i }));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Věta pro zákazníka.')).not.toBeInTheDocument();
});

it('leaves the identity of the customer to the token', async () => {
  invoke.mockResolvedValue(refused(400, '{}'));
  await pay();
  await screen.findByText(FALLBACK);
  expect(invoke.mock.calls[0][1]).toHaveProperty('body.line_items');
  expect(invoke.mock.calls[0][1]).not.toHaveProperty('body.user_id');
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

const itinerary = { ...item('itinerary', 'Itinerář'), customItineraryRequestId: 'request' };

it.each([
  ['alone', [itinerary]],
  ['next to a guide', [item('guide', 'Toskánsko'), itinerary]],
])('asks to try again later when the owner of a paid request cannot be verified, %s', async (_case, cart) => {
  localStorage.setItem('cbm_cart', JSON.stringify(cart));
  ensureUserId.mockRejectedValue(new AuthRetryableFetchError('Failed to fetch', 0));
  await pay();
  expect(await screen.findByText('Nepodařilo se spojit se serverem. Zkus to prosím znovu za minutu.')).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalled();
});

it('leaves a refused sign-in of a paid request to the server', async () => {
  localStorage.setItem('cbm_cart', JSON.stringify([itinerary]));
  ensureUserId.mockRejectedValue(new AuthApiError('captcha failed', 400, 'captcha_failed'));
  invoke.mockResolvedValue(refused(400, JSON.stringify({ error: 'Věta pro zákazníka.' })));
  await pay();
  expect(await screen.findByText('Věta pro zákazníka.')).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledOnce();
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

/** Zaplatí a nechá tlačítko ve stavu, v jakém ho prohlížeč uloží do back/forward cache. */
async function payAndLeave() {
  invoke.mockResolvedValue({ data: { url: '#platba' }, error: null });
  await pay();
  await waitFor(() => expect(window.location.hash).toBe('#platba'));
  expect(screen.getByRole('button', { name: /přesměrovávám na platbu/i })).toBeDisabled();
}

const showPage = (persisted: boolean) => fireEvent(window, new PageTransitionEvent('pageshow', { persisted }));

it('enables the pay button again when the browser restores the page', async () => {
  await payAndLeave();
  showPage(false);
  expect(screen.getByRole('button', { name: /přesměrovávám na platbu/i })).toBeDisabled();
  showPage(true);
  expect(screen.getByRole('button', { name: /zaplatit/i })).toBeEnabled();
});

it('reads the cart again when the browser restores the page', async () => {
  await payAndLeave();
  localStorage.setItem('cbm_cart', '[]');
  showPage(true);
  expect(screen.queryByRole('button', { name: /zaplatit|přesměrovávám na platbu/i })).not.toBeInTheDocument();
});
