import { FunctionsFetchError, FunctionsHttpError } from '@supabase/supabase-js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { SOME_PDF_MISSING } from '../lib/functionErrors';
import Stahnout from './Stahnout';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../lib/supabase', () => ({ supabaseWithoutSession: { functions: { invoke } } }));
vi.mock('../components/layout/Layout', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));

const open = () => render(<MemoryRouter initialEntries={['/stahnout?token=t']}><Stahnout /></MemoryRouter>);
const ready = (incomplete?: true) => ({
  data: {
    success: true,
    asset_type: 'product_pdf',
    downloads: [{ product_id: 'a', product_title: 'Toskánsko', download_url: 'https://files.test/a' }],
    incomplete,
  },
  error: null,
});

beforeEach(() => {
  invoke.mockReset();
});

it('shows the text of the server when the link does not work', async () => {
  const error = 'PDF se teď nepodařilo připravit. Zkus to prosím za chvíli znovu.';
  invoke.mockResolvedValue({ data: null, error: new FunctionsHttpError(Response.json({ error }, { status: 500 })) });
  open();
  expect(screen.getByRole('status')).toHaveTextContent('Připravuji odkaz ke stažení…');
  const alert = screen.getByRole('alert');
  expect(alert).toBeEmptyDOMElement();
  expect(await screen.findByText(error)).toBeInTheDocument();
  expect(alert).toHaveTextContent(error);
  // A link inside an alert would be read as plain text.
  expect(alert).not.toContainElement(screen.getByRole('link', { name: 'cestybezmapy@gmail.com' }));
  expect(invoke).toHaveBeenCalledWith('get-download-url', { body: { token: 't' }, timeout: 20000 });
});

it('shows a Czech text without a connection', async () => {
  invoke.mockResolvedValue({ data: null, error: new FunctionsFetchError(new TypeError('Failed to fetch')) });
  open();
  expect(await screen.findByText('Nepodařilo se načíst odkaz ke stažení.')).toBeInTheDocument();
});

it('shows a Czech text when the request cannot be made', async () => {
  invoke.mockRejectedValue(new Error('Boom'));
  open();
  expect(await screen.findByText('Nepodařilo se načíst odkaz ke stažení.')).toBeInTheDocument();
});

it('offers the guides that are ready and says that one is missing', async () => {
  invoke.mockResolvedValue(ready(true));
  open();
  expect(await screen.findByRole('button', { name: 'Stáhnout: Toskánsko' })).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent(SOME_PDF_MISSING);
});

it.each([
  ['answer', (late: Promise<void>) => late.then(() => ready())],
  [
    'text of the refusal',
    (late: Promise<void>) => {
      const body = { json: () => late.then(() => ({ error: 'Neplatný download token' })) };
      return Promise.resolve({ data: null, error: new FunctionsHttpError(body) });
    },
  ],
])('ignores the %s that comes after the link has changed', async (_case, answer) => {
  let finish!: () => void;
  invoke.mockReturnValueOnce(answer(new Promise((resolve) => (finish = resolve)))).mockReturnValue(new Promise(vi.fn()));
  render(
    <MemoryRouter initialEntries={['/stahnout?token=t']}>
      <Stahnout />
      <Link to="/stahnout?token=u">jiný odkaz</Link>
    </MemoryRouter>,
  );
  await act(() => Promise.resolve());
  fireEvent.click(screen.getByRole('link', { name: 'jiný odkaz' }));
  // eslint-disable-next-line @typescript-eslint/require-await -- act needs a promise to flush the answer
  await act(async () => finish());
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('status')).toHaveTextContent('Připravuji odkaz ke stažení…');
});

it('says nothing when all guides are ready', async () => {
  invoke.mockResolvedValue(ready());
  open();
  const status = screen.getByRole('status');
  expect(await screen.findByRole('button', { name: 'Stáhnout: Toskánsko' })).toBeInTheDocument();
  expect(status).toHaveTextContent('Odkaz ke stažení je připravený.');
  expect(screen.getByRole('alert')).toBeEmptyDOMElement();
});
