// ================================================
// Order Confirmation Page
// ================================================
// Zobrazuje potvrzení objednávky a download linky pro PDF
// - Načte objednávku podle session_id
// - Zobrazí download tlačítka pro každé PDF
// - Vyprázdní košík
// ================================================

import React, { useEffect, useState, useCallback, useRef } from 'react';
import { FunctionsHttpError } from '@supabase/supabase-js';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Layout from '../components/layout/Layout';
import PageTitle from '../components/common/PageTitle';
import { Button } from '../components/ui';
import { ROUTES } from '../constants';
import { useCart } from '../contexts';
import { FUNCTION_TIMEOUT_MS, getFunctionErrorMessage, SOME_PDF_MISSING } from '../lib/functionErrors';
import { supabaseWithoutSession } from '../lib/supabase';
import { trackEvent, ANALYTICS_EVENTS } from '../lib/analytics';

// Tvar odpovědi edge funkce `get-order-by-session` (supabase/functions/get-order-by-session/index.ts) —
// položky objednávky jsou sestavené ze `products` joinu (id/title/duration/image_url jsou proto
// `| undefined`, protože `item.products?.id` apod.), ne přímý `Tables<'order_items'>` řádek.
interface OrderConfirmationItem {
  id?: string;
  title?: string;
  duration?: string | null;
  image_url?: string | null;
  price: number;
  quantity: number;
  has_pdf: boolean;
}

interface OrderConfirmationOrderData {
  id: string;
  customer_email: string;
  customer_name: string | null;
  total_amount: number;
  created_at: string;
  items: OrderConfirmationItem[];
}

// `data` z volání `get-order-by-session` — kód dále čte `data.status`/
// `data.order`/`data.download_token` BEZ optional chaining (žádná runtime kontrola `!data` dřív
// neexistovala), proto je `data` typováno jako NON-null (viz brief T12 + ledger).
// Diskriminovaná unie dle `status`: edge funkce vrací `order`/`download_token`/`download_expires_at`
// POUZE ve větvi 'completed' (pending/processing vracejí jen `{status, message}`). Tato pole se čtou
// výhradně uvnitř `if (data.status === 'completed' && data.order)`, kde se `data` zúží na completed
// variantu — zero runtime change, žádná non-null assertion na read site.
type GetOrderBySessionResponse =
  | { status: 'pending' | 'processing'; message?: string }
  | {
      status: 'completed';
      message?: string;
      order?: OrderConfirmationOrderData;
      download_token: string | null;
      download_expires_at?: string | null;
    };

// Tvar odpovědi edge funkce `get-download-url` — komponenta čte jen `downloads` (product_id/download_url) a `incomplete`,
// ne celý server-side `GetDownloadResponse` kontrakt (na rozdíl od Stahnout.tsx, který čte i success/asset_type/error).
interface DownloadUrlItem {
  product_id: string | null;
  download_url: string;
}

interface GetDownloadUrlResponse {
  downloads?: DownloadUrlItem[];
  incomplete?: boolean;
}

interface OrderItemProps {
  item: OrderConfirmationItem;
  onDownload: ((productId: string | undefined) => void) | null;
  isDownloading: boolean;
}

// Komponenta pro položku objednávky
const OrderItem = React.memo(({ item, onDownload, isDownloading }: OrderItemProps) => {
  return (
    <div className="flex gap-4 py-4 border-b border-gray-100 last:border-b-0">
      <div className="w-16 h-16 flex-shrink-0 rounded-lg overflow-hidden bg-gray-100">
        <div className="w-full h-full bg-gradient-to-br from-green-100 to-green-200 flex items-center justify-center">
          <span className="text-green-800 text-xl">🗺️</span>
        </div>
      </div>

      <div className="flex-1 min-w-0">
        <h4 className="text-sm font-medium text-black line-clamp-2 leading-tight mb-1">
          {item.title}
        </h4>
        {item.duration && (
          <p className="text-xs text-gray-600 mb-2">
            📅 {item.duration}
          </p>
        )}
        <div className="flex items-center justify-between">
          <span className="text-sm font-bold text-green-800">
            {item.price?.toLocaleString()} Kč
          </span>
          {item.has_pdf && onDownload && (
            <button
              onClick={() => onDownload(item.id)}
              disabled={isDownloading}
              className="text-xs text-green-700 hover:text-green-800 font-medium flex items-center disabled:opacity-50"
            >
              <svg className="w-4 h-4 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
              </svg>
              Stáhnout PDF
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

OrderItem.displayName = 'OrderItem';

const LoadingState = () => (
  <div className="text-center px-4">
    <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-green-700 mb-4"></div>
    <h1 className="text-xl font-bold text-black mb-2">Ověřujeme platbu...</h1>
    <p className="text-gray-600">Trvá to jen chvilku.</p>
  </div>
);

const ErrorState = ({ message }: { message: string | null }) => (
  <div className="text-center px-4 max-w-md">
    <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
      <svg className="w-8 h-8 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
      </svg>
    </div>
    <h1 className="text-xl font-bold text-black mb-2">Něco se pokazilo</h1>
    <p className="text-gray-600 mb-6">{message}</p>
  </div>
);

const NOT_VERIFIED = 'Stav platby se teď nepodařilo ověřit. Neplať prosím znovu a zkus to za minutu.';
/** Tolik výpadků serveru nebo spojení po sobě teprve ukáže chybu. */
const MAX_FAILURES = 3;

/** Jedno kolo dotazování; „Zkusit znovu“ i jiná platba začínají s novým. */
interface PollingRun {
  cancelled: boolean;
  failures: number;
}

const OrderConfirmation = React.memo(() => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { clearCart } = useCart();

  const [order, setOrder] = useState<OrderConfirmationOrderData | null>(null);
  const [downloadToken, setDownloadToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const pollingRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cartClearedRef = useRef(false);
  const purchaseTrackedRef = useRef(false);
  const statusRef = useRef<HTMLDivElement>(null);
  const downloadErrorRef = useRef<HTMLDivElement>(null);

  const sessionId = searchParams.get('session_id');

  // Načtení objednávky z Edge Function
  const fetchOrder = useCallback(async (run: PollingRun) => {
    try {
      const { data, error: fnError } = (await supabaseWithoutSession.functions.invoke('get-order-by-session', {
        body: { session_id: sessionId },
        timeout: FUNCTION_TIMEOUT_MS,
      })) as { data: GetOrderBySessionResponse; error: unknown };

      if (fnError) {
        if (run.cancelled) return true;
        // Bez odpovědi (výpadek spojení) platí totéž co pro 5xx: zkusit znovu.
        const status = fnError instanceof FunctionsHttpError ? (fnError.context as Response).status : 500;
        if (status >= 500 && ++run.failures < MAX_FAILURES) return false;
        const text = await getFunctionErrorMessage(fnError, NOT_VERIFIED);
        if (run.cancelled) return true;
        setError(text);
        setLoading(false);
        return true;
      }
      run.failures = 0;

      // Obojí znamená zaplaceno, takže se košík vyprázdní (jen jednou), i když zákazník mezitím odešel
      if ((data.status === 'processing' || data.status === 'completed') && !cartClearedRef.current) {
        clearCart();
        cartClearedRef.current = true;
      }
      if (run.cancelled && data.status !== 'completed') return true;

      if (data.status === 'pending') {
        setError('Platba ještě nebyla dokončena. Zkus to prosím za chvíli znovu.');
        setLoading(false);
        return true;
      }

      if (data.status === 'processing') {
        // Webhook ještě nezpracoval - pokračujeme v pollingu
        return false;
      }

      if (data.status === 'completed' && data.order) {
        if (!run.cancelled) {
          setOrder(data.order);
          setDownloadToken(data.download_token);
          setLoading(false);
        }

        // Track purchase once per Stripe checkout session — survives polling re-entry
        // (ref) AND a page refresh (sessionStorage keyed by session_id), so a reload of
        // the confirmation page does not double-count revenue in Umami.
        if (!purchaseTrackedRef.current) {
          purchaseTrackedRef.current = true;
          const purchaseKey = `cbm_purchase_tracked_${sessionId}`;
          let alreadyTracked = false;
          try {
            alreadyTracked = window.sessionStorage.getItem(purchaseKey) === '1';
          } catch {
            // sessionStorage unavailable (e.g. private mode) — rely on the in-mount ref guard
          }
          if (!alreadyTracked) {
            trackEvent(ANALYTICS_EVENTS.PURCHASE, {
              revenue: data.order.total_amount,
              currency: 'CZK',
              items: data.order.items?.length ?? 0,
            });
            try {
              window.sessionStorage.setItem(purchaseKey, '1');
            } catch {
              // best-effort cross-refresh dedup; ignore storage failures
            }
          }
        }

        return true;
      }

      throw new Error('Neočekávaná odpověď od serveru');
    } catch (err) {
      console.error('Error fetching order:', err);
      if (run.cancelled) return true;
      setError(NOT_VERIFIED);
      setLoading(false);
      return true;
    }
  }, [sessionId, clearCart]);

  // Polling pro čekání na webhook
  useEffect(() => {
    if (!sessionId) {
      setError('Chybí identifikátor platby. Zkontroluj adresu stránky.');
      setLoading(false);
      return;
    }

    const run: PollingRun = { cancelled: false, failures: 0 };
    let attempts = 0;
    const maxAttempts = 30;

    const poll = async () => {
      const done = await fetchOrder(run);
      if (done) return;
      attempts++;

      if (attempts < maxAttempts) {
        pollingRef.current = setTimeout(poll, 1000);
      } else {
        setError('Platba proběhla v pořádku, jen její zpracování trvá déle než obvykle. Neplať prosím znovu. Zkus to za chvíli, a když to nepomůže, napiš na cestybezmapy@gmail.com.');
        setLoading(false);
      }
    };

    // eslint-disable-next-line @typescript-eslint/no-floating-promises -- pre-existing fire-and-forget async function call inside useEffect (useEffect callbacks can't be async)
    poll();

    return () => {
      run.cancelled = true;
      if (pollingRef.current) {
        clearTimeout(pollingRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, attempt]);

  // Automatické scroll na vrchol
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  // Tlačítka ke stažení jsou i hluboko pod hláškou, která by jinak zůstala mimo obrazovku
  useEffect(() => {
    if (downloadError) downloadErrorRef.current?.scrollIntoView({ block: 'center' });
  }, [downloadError]);

  // Stažení PDF
  const handleDownload = useCallback(async (productId: string | undefined) => {
    setIsDownloading(true);
    setDownloadError(null);

    try {
      const { data, error: fnError } = (await supabaseWithoutSession.functions.invoke('get-download-url', {
        body: { token: downloadToken },
        timeout: FUNCTION_TIMEOUT_MS,
      })) as { data: GetDownloadUrlResponse; error: unknown };

      if (fnError) {
        throw new Error(await getFunctionErrorMessage(fnError, 'Nepodařilo se získat odkaz ke stažení'));
      }

      const download = data.downloads?.find(d => d.product_id === productId);
      if (download) {
        window.open(download.download_url, '_blank');
      } else {
        setDownloadError(SOME_PDF_MISSING);
      }
    } catch (err) {
      console.error('Download error:', err);
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- '||' intentional: empty-string message must fall through to fallback (?? would change behavior)
      setDownloadError((err as { message?: string }).message || 'Nepodařilo se stáhnout soubor');
    } finally {
      setIsDownloading(false);
    }
  }, [downloadToken]);

  // Stažení všech PDF
  const handleDownloadAll = useCallback(async () => {
    setIsDownloading(true);
    setDownloadError(null);

    try {
      const { data, error: fnError } = (await supabaseWithoutSession.functions.invoke('get-download-url', {
        body: { token: downloadToken },
        timeout: FUNCTION_TIMEOUT_MS,
      })) as { data: GetDownloadUrlResponse; error: unknown };

      if (fnError) {
        throw new Error(await getFunctionErrorMessage(fnError, 'Nepodařilo se získat odkazy ke stažení'));
      }

      if (data.incomplete) setDownloadError(SOME_PDF_MISSING);
      if (data.downloads && data.downloads.length > 0) {
        for (const download of data.downloads) {
          window.open(download.download_url, '_blank');
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
    } catch (err) {
      console.error('Download error:', err);
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- '||' intentional: empty-string message must fall through to fallback (?? would change behavior)
      setDownloadError((err as { message?: string }).message || 'Nepodařilo se stáhnout soubory');
    } finally {
      setIsDownloading(false);
    }
  }, [downloadToken]);

  const handleContinueShopping = useCallback(() => {
    // eslint-disable-next-line @typescript-eslint/no-floating-promises -- pre-existing fire-and-forget navigation (react-router NavigateFunction returns void | Promise<void>)
    navigate(ROUTES.TRAVEL_GUIDES);
  }, [navigate]);

  const handleRetry = useCallback(() => {
    // Tlačítko zmizí, zaměření by jinak spadlo na začátek stránky
    statusRef.current?.focus();
    setError(null);
    setLoading(true);
    setAttempt(n => n + 1);
  }, []);

  if (loading || (error && !order)) {
    return (
      <Layout>
        <PageTitle title="Potvrzení objednávky" noindex />
        <div className="min-h-screen bg-white flex flex-col items-center justify-center">
          {/* Oba obaly jsou na stránce vždy: čtečka ohlásí jen změnu obsahu už existující oblasti */}
          <div role="status" ref={statusRef} tabIndex={-1} className="outline-hidden">{loading && <LoadingState />}</div>
          <div role="alert">{!loading && <ErrorState message={error} />}</div>
          {!loading && (
            <Button onClick={handleRetry} variant="green" size="md">
              Zkusit znovu
            </Button>
          )}
        </div>
      </Layout>
    );
  }

  // Formátování data
  const orderDate = order?.created_at
    ? new Date(order.created_at).toLocaleDateString('cs-CZ', {
        day: 'numeric',
        month: 'long',
        year: 'numeric'
      })
    : new Date().toLocaleDateString('cs-CZ', {
        day: 'numeric',
        month: 'long',
        year: 'numeric'
      });

  const pdfCount = order?.items?.filter(item => item.has_pdf).length ?? 0;

  return (
    <Layout>
      <PageTitle title="Potvrzení objednávky" noindex />
      <div className="min-h-screen bg-white">
        {/* Tentýž prvek jako při čekání (první v obalu), takže čtečka změnu ohlásí */}
        <div role="status" ref={statusRef} tabIndex={-1} className="outline-hidden"><p className="sr-only">Objednávka je připravená.</p></div>
        {/* Hero Success Section */}
        <section className="py-12 lg:py-20 px-4 sm:px-6 lg:px-8">
          <div className="max-w-4xl mx-auto text-center">

            {/* Success Icon */}
            <div className="w-20 h-20 sm:w-24 sm:h-24 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-8">
              <svg className="w-10 h-10 sm:w-12 sm:h-12 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </div>

            {/* Success Message */}
            <h1 className="text-3xl sm:text-4xl lg:text-5xl font-bold text-black mb-4">
              Děkujeme za objednávku!
            </h1>

            <p className="text-lg sm:text-xl text-gray-700 mb-2">
              {/* eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- '||' intentional: empty-string first name must fall through to fallback (?? would change behavior) */}
              Ahoj {order?.customer_name?.split(' ')[0] || 'cestovateli'}! Tvá objednávka byla úspěšně zpracována.
            </p>

            <p className="text-base text-gray-600 mb-8">
              Potvrzení jsme ti poslali na e-mail {order?.customer_email}.
            </p>

            {/* Order ID */}
            <div className="inline-flex items-center bg-green-50 border border-green-200 rounded-lg px-4 py-2 mb-8">
              <span className="text-sm text-gray-600 mr-2">ID objednávky:</span>
              <span className="font-mono text-sm font-bold text-green-800">{order?.id?.substring(0, 8)}</span>
            </div>

            {/* Download CTA */}
            {pdfCount > 0 && downloadToken && (
              <div className="mt-4">
                <Button
                  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pre-existing async handler passed directly to onClick; fire-and-forget is the original behavior
                  onClick={handleDownloadAll}
                  variant="green"
                  size="lg"
                  disabled={isDownloading}
                  className="px-8"
                >
                  {isDownloading ? (
                    <div className="flex items-center gap-2">
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                      Stahuji...
                    </div>
                  ) : (
                    <>
                      <svg className="w-5 h-5 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                      </svg>
                      Stáhnout {pdfCount === 1 ? 'průvodce' : 'průvodce'} ({pdfCount})
                    </>
                  )}
                </Button>
                <p className="text-xs text-gray-500 mt-2">
                  Odkaz je platný 7 dní od nákupu
                </p>
              </div>
            )}

            {/* Chyba při stažení (např. vypršený odkaz); obal je na stránce vždy, viz výš */}
            <div role="alert" ref={downloadErrorRef}>
              {downloadError && (
                <p className="mt-4 text-sm text-red-600">
                  {downloadError}
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Order Details Section */}
        <section className="pb-12 lg:pb-20 px-4 sm:px-6 lg:px-8">
          <div className="max-w-4xl mx-auto">
            <div className="grid lg:grid-cols-2 gap-8 lg:gap-12">

              {/* Left - Download Info */}
              <div className="card-base p-6 lg:p-8">
                <h2 className="text-xl font-bold text-green-800 mb-6">
                  Tvé průvodce
                </h2>

                {pdfCount > 0 && downloadToken ? (
                  <>
                    <div className="flex items-center gap-3 p-4 mb-6 bg-green-50 border border-green-200 rounded-lg">
                      <svg className="w-6 h-6 text-green-600 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <p className="text-sm text-green-800">
                        Tvé PDF průvodce jsou připraveny ke stažení!
                      </p>
                    </div>

                    <div className="space-y-4">
                      {order?.items?.filter(item => item.has_pdf).map((item) => (
                        <div key={item.id} className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 bg-green-100 rounded-lg flex items-center justify-center">
                              <svg className="w-5 h-5 text-green-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                              </svg>
                            </div>
                            <span className="text-sm font-medium text-black">{item.title}</span>
                          </div>
                          <button
                            // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pre-existing inline arrow returning a fire-and-forget async handleDownload() call into a void-typed onClick slot
                            onClick={() => handleDownload(item.id)}
                            disabled={isDownloading}
                            aria-label={`Stáhnout ${item.title}`}
                            className="text-green-700 hover:text-green-800 disabled:opacity-50"
                          >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                            </svg>
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="text-gray-600">
                    {/* Token chybí, když PDF přibylo až po nákupu nebo když už byl po vypršení smazaný; odkaz z e-mailu pak také nepomůže */}
                    {pdfCount > 0
                      ? 'Průvodce odsud stáhnout nejde. Napiš prosím na cestybezmapy@gmail.com, spolu to vyřešíme.'
                      : 'Tvá objednávka neobsahuje žádné PDF soubory ke stažení.'}
                  </p>
                )}

                {/* Support Info */}
                <div className="mt-8 p-4 bg-gray-50 rounded-lg">
                  <h3 className="font-medium text-black mb-2">Potřebuješ pomoct?</h3>
                  <p className="text-sm text-gray-600 mb-3">
                    Pokud máš jakékoli dotazy k objednávce, neváhej se ozvat.
                  </p>
                  <div className="flex items-center text-sm text-green-700">
                    <svg className="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 4.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                    </svg>
                    cestybezmapy@gmail.com
                  </div>
                </div>
              </div>

              {/* Right - Order Summary */}
              <div className="card-base p-6 lg:p-8">
                <h2 className="text-xl font-bold text-black mb-6">
                  Souhrn objednávky
                </h2>

                {/* Order Info */}
                <div className="mb-6 pb-4 border-b border-gray-200">
                  <div className="flex justify-between text-sm text-gray-600 mb-1">
                    <span>Datum objednávky:</span>
                    <span>{orderDate}</span>
                  </div>
                  <div className="flex justify-between text-sm text-gray-600">
                    <span>E-mail:</span>
                    <span>{order?.customer_email}</span>
                  </div>
                </div>

                {/* Order Items */}
                <div className="space-y-1 mb-6">
                  {order?.items?.map((item) => (
                    <OrderItem
                      key={item.id}
                      item={item}
                      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pre-existing async handleDownload passed into a void-typed onDownload slot; fire-and-forget is the original behavior
                      onDownload={downloadToken ? handleDownload : null}
                      isDownloading={isDownloading}
                    />
                  ))}
                </div>

                {/* Total */}
                <div className="pt-4 border-t border-gray-200">
                  <div className="flex justify-between text-lg font-bold text-black mb-2">
                    <span>Celkem zaplaceno:</span>
                    <span className="text-green-800">{order?.total_amount?.toLocaleString()} Kč</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-col sm:flex-row gap-4 justify-center mt-12">
              <Button
                onClick={handleContinueShopping}
                variant="secondary"
                size="lg"
                className="px-8"
              >
                Prozkoumat další průvodce
              </Button>
            </div>
          </div>
        </section>
      </div>
    </Layout>
  );
});

OrderConfirmation.displayName = 'OrderConfirmation';

export default OrderConfirmation;
