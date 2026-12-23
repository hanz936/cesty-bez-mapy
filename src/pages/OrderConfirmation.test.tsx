import { FunctionsFetchError, FunctionsHttpError } from '@supabase/supabase-js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SOME_PDF_MISSING } from '../lib/functionErrors';
import OrderConfirmation from './OrderConfirmation';

const { invoke, clearCart, trackEvent } = vi.hoisted(() => ({ invoke: vi.fn(), clearCart: vi.fn(), trackEvent: vi.fn() }));
vi.mock('../lib/supabase', () => ({ supabaseWithoutSession: { functions: { invoke } } }));
vi.mock('../components/layout/Layout', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../lib/analytics', async (original) => ({ ...(await original<typeof import('../lib/analytics')>()), trackEvent }));
vi.mock('../contexts', () => ({ useCart: () => ({ clearCart }) }));

const NOT_VERIFIED = 'Stav platby se teď nepodařilo ověřit. Neplať prosím znovu a zkus to za minutu.';
const PAID_NOT_LOADED = 'Platba proběhla v pořádku, jen objednávku se teď nepodařilo načíst. Zkus to prosím znovu za minutu.';
const guide = (id: string) => ({ id, title: `Průvodce ${id}`, duration: null, image_url: null, price: 100, quantity: 1, has_pdf: true });

const processing = () => ({ data: { status: 'processing' }, error: null });
const refused = (status: number, error: string) => ({ data: null, error: new FunctionsHttpError(Response.json({ error }, { status })) });
/** A gateway in front of the function has no JSON for the page. */
const gateway = () => ({ data: null, error: new FunctionsHttpError(new Response('<html></html>', { status: 504 })) });
const offline = () => ({ data: null, error: new FunctionsFetchError(new TypeError('Failed to fetch')) });
const completed = () => ({
  data: {
    status: 'completed',
    order: { id: 'order', customer_email: 'jana@example.com', customer_name: 'Jana', total_amount: 200, created_at: '2026-12-23', items: [guide('a'), guide('b')] },
    download_token: 'token',
  },
  error: null,
});
const links = (ids: string[], incomplete: boolean) => ({
  data: { downloads: ids.map((id) => ({ product_id: id, download_url: `https://files.test/${id}` })), incomplete },
  error: null,
});

/** Answers in the given order; the last one repeats. */
function answers(...list: (() => unknown)[]) {
  for (const answer of list.slice(0, -1)) invoke.mockImplementationOnce(() => Promise.resolve(answer()));
  invoke.mockImplementation(() => Promise.resolve(list.at(-1)!()));
}
const page = <MemoryRouter initialEntries={['/potvrzeni?session_id=cs_test_1']}><OrderConfirmation /></MemoryRouter>;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const orderIsShown = () => screen.queryByRole('heading', { name: 'Děkujeme za objednávku!' }) !== null;

const scrollIntoView = vi.fn();
const openWindow = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  invoke.mockReset();
  sessionStorage.clear();
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('open', openWindow);
  // jsdom has no layout, so it has no scrollIntoView either.
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('gets over one failure without a click', async () => {
  answers(() => refused(500, PAID_NOT_LOADED), processing, completed);
  render(page);
  await wait(5000);
  expect(orderIsShown()).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it.each([
  ['the text of the server', () => refused(500, PAID_NOT_LOADED), PAID_NOT_LOADED],
  ['a Czech text without a connection', offline, NOT_VERIFIED],
  ['a Czech text for an answer of a gateway', gateway, NOT_VERIFIED],
])('shows %s after three failures and starts again on demand', async (_case, failure, text) => {
  answers(failure, failure, failure, processing, processing, completed);
  render(page);
  const status = screen.getByRole('status');
  expect(status).toHaveTextContent('Ověřujeme platbu...');
  const alert = screen.getByRole('alert');
  expect(alert).toBeEmptyDOMElement();
  await wait(20000);
  expect(alert).toHaveTextContent(text);
  expect(clearCart).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(3);

  const retry = screen.getByRole('button', { name: 'Zkusit znovu' });
  expect(alert).not.toContainElement(retry);
  retry.focus();
  fireEvent.click(retry);
  expect(alert).toBeEmptyDOMElement();
  await wait(20000);
  expect(orderIsShown()).toBe(true);
  expect(status).toHaveTextContent('Objednávka je připravená.');
  // The button is gone; without a new place the focus would fall to the start of the page.
  expect(status).toHaveFocus();
  expect(clearCart).toHaveBeenCalledTimes(1);
  expect(trackEvent.mock.calls).toEqual([['purchase', { revenue: 200, currency: 'CZK', items: 2 }]]);
});

it('limits every request, so that a silent server counts as a failure', async () => {
  answers(completed, () => links(['a'], false));
  render(page);
  await wait(0);
  fireEvent.click(screen.getAllByRole('button', { name: 'Stáhnout PDF' })[0]);
  await wait(1000);
  fireEvent.click(screen.getByRole('button', { name: 'Stáhnout průvodce (2)' }));
  await wait(1000);
  expect(invoke.mock.calls.map(([, options]) => (options as { timeout?: number }).timeout)).toEqual([20000, 20000, 20000]);
});

it('counts only failures in a row', async () => {
  const failure = () => refused(500, PAID_NOT_LOADED);
  answers(failure, failure, processing, failure, failure, completed);
  render(page);
  await wait(20000);
  expect(orderIsShown()).toBe(true);
});

it.each([
  ['a refusal', () => refused(404, 'Neplatná platební session'), 'Neplatná platební session'],
  ['an unpaid payment', () => ({ data: { status: 'pending' }, error: null }), 'Platba ještě nebyla dokončena. Zkus to prosím za chvíli znovu.'],
])('shows %s at once and keeps the cart', async (_case, answer, text) => {
  answers(answer);
  render(page);
  await wait(20000);
  expect(screen.getByRole('alert')).toHaveTextContent(text);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(clearCart).not.toHaveBeenCalled();
});

it('starts again after the waiting ran out', async () => {
  answers(processing);
  render(page);
  await wait(60000);
  expect(screen.getByRole('alert')).toHaveTextContent('Platba proběhla v pořádku, jen její zpracování trvá déle než obvykle. Neplať prosím znovu.');
  expect(invoke).toHaveBeenCalledTimes(30);
  fireEvent.click(screen.getByRole('button', { name: 'Zkusit znovu' }));
  await wait(60000);
  expect(invoke).toHaveBeenCalledTimes(60);
});

it.each([
  ['during a request', 100, processing],
  ['during a request that fails', 100, offline],
  ['between two requests', 700, processing],
])('stops asking when the page is left %s', async (_case, ms, answer) => {
  invoke.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(answer()), 500)));
  const { unmount } = render(page);
  await wait(ms);
  unmount();
  await wait(20000);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each([
  ['the order', completed, 1],
  ['only the news that it is being processed', processing, 0],
])('empties the cart of a paid order also when the page is left before %s comes', async (_case, answer, purchases) => {
  invoke.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(answer()), 500)));
  const { unmount } = render(page);
  await wait(100);
  unmount();
  await wait(20000);
  expect(clearCart).toHaveBeenCalledTimes(1);
  expect(trackEvent).toHaveBeenCalledTimes(purchases);
});

it.each([
  ['the order', completed],
  ['an error', () => ({ data: null, error: null })],
])('does not show %s of a payment that has changed', async (_case, answer) => {
  answers(() => new Promise((resolve) => setTimeout(() => resolve(answer()), 500)), processing);
  render(
    <MemoryRouter initialEntries={['/potvrzeni?session_id=cs_test_1']}>
      <OrderConfirmation />
      <Link to="/potvrzeni?session_id=cs_test_2">jiná platba</Link>
    </MemoryRouter>,
  );
  await wait(100);
  fireEvent.click(screen.getByRole('link', { name: 'jiná platba' }));
  await wait(3000);
  expect(orderIsShown()).toBe(false);
  expect(screen.getByRole('alert')).toBeEmptyDOMElement();
});

it('ignores the text of a refusal that arrives after the payment changed', async () => {
  let finish!: () => void;
  const slow = Response.json({ error: 'Neplatná platební session' }, { status: 404 });
  slow.json = () => new Promise((resolve) => (finish = () => resolve({ error: 'Neplatná platební session' })));
  answers(() => ({ data: null, error: new FunctionsHttpError(slow) }), processing);
  render(
    <MemoryRouter initialEntries={['/potvrzeni?session_id=cs_test_1']}>
      <OrderConfirmation />
      <Link to="/potvrzeni?session_id=cs_test_2">jiná platba</Link>
    </MemoryRouter>,
  );
  await wait(0);
  fireEvent.click(screen.getByRole('link', { name: 'jiná platba' }));
  await wait(0);
  finish();
  await wait(0);
  expect(screen.getByRole('status')).toHaveTextContent('Ověřujeme platbu...');
  expect(screen.getByRole('alert')).toBeEmptyDOMElement();
});

it('asks once a second in strict mode too', async () => {
  answers(processing);
  render(<StrictMode>{page}</StrictMode>);
  await wait(3500);
  // One extra call from the effect that strict mode starts and cancels.
  expect(invoke).toHaveBeenCalledTimes(5);
});

it.each([
  ['the button of a missing guide', () => screen.getAllByRole('button', { name: 'Stáhnout PDF' })[1], ['a'], []],
  ['the button of all guides', () => screen.getByRole('button', { name: 'Stáhnout průvodce (2)' }), ['a'], ['https://files.test/a']],
])('%s says that a PDF is missing', async (_case, button, ready, opened) => {
  answers(completed, () => links(ready, true));
  render(page);
  await wait(0);
  const alert = screen.getByRole('alert');
  expect(alert).toBeEmptyDOMElement();
  fireEvent.click(button());
  await wait(1000);
  expect(alert).toHaveTextContent(SOME_PDF_MISSING);
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  expect(openWindow.mock.calls.map(([url]) => url as string)).toEqual(opened);

  // A second try with the same result has to be announced and shown again.
  fireEvent.click(button());
  expect(alert).toBeEmptyDOMElement();
  await wait(1000);
  expect(alert).toHaveTextContent(SOME_PDF_MISSING);
  expect(scrollIntoView).toHaveBeenCalledTimes(2);
});

it.each([
  ['an order with a PDF but without a token', true, 'Průvodce odsud stáhnout nejde. Napiš prosím na cestybezmapy@gmail.com, spolu to vyřešíme.'],
  ['an order without a PDF', false, 'Tvá objednávka neobsahuje žádné PDF soubory ke stažení.'],
])('offers no download for %s and says why', async (_case, has_pdf, text) => {
  const { data, error } = completed();
  answers(() => ({ data: { ...data, order: { ...data.order, items: [{ ...guide('a'), has_pdf }] }, download_token: null }, error }));
  render(page);
  await wait(0);
  expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryAllByRole('button').map((button) => button.textContent)).toEqual(['Prozkoumat další průvodce']);
});

it('every button has a name', async () => {
  answers(completed);
  render(page);
  await wait(0);
  expect(screen.getByRole('button', { name: 'Stáhnout Průvodce a' })).toBeInTheDocument();
  for (const button of screen.getAllByRole('button')) expect(button).toHaveAccessibleName();
});

it('a guide that is ready opens without a note', async () => {
  answers(completed, () => links(['a'], true));
  render(page);
  await wait(0);
  fireEvent.click(screen.getAllByRole('button', { name: 'Stáhnout PDF' })[0]);
  await wait(1000);
  expect(openWindow).toHaveBeenCalledWith('https://files.test/a', '_blank');
  expect(screen.getByRole('alert')).toBeEmptyDOMElement();
});

it('a failed download shows a Czech text', async () => {
  answers(completed, offline);
  render(page);
  await wait(0);
  fireEvent.click(screen.getAllByRole('button', { name: 'Stáhnout PDF' })[0]);
  await wait(1000);
  expect(screen.getByRole('alert')).toHaveTextContent('Nepodařilo se získat odkaz ke stažení');
});
