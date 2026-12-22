// Addresses of the web pages that e-mails to customers link to.
function pageUrl(path: string, token: string): string {
  const url = new URL(path, Deno.env.get("SITE_URL") || "https://cestybezmapy.cz");
  url.searchParams.set("token", token);
  return url.href;
}

export const buildDownloadUrl = (token: string): string => pageUrl("/stahnout", token);
export const buildReviewUrl = (token: string): string => pageUrl("/recenze/pridat", token);
