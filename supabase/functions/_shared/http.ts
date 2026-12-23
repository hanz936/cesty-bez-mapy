export function jsonResponse(
  body: unknown,
  status: number,
  cors: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extraHeaders },
  });
}

/**
 * Body of the request as an object. A broken body and JSON that is not an object read as {},
 * so the function refuses them with its own 400 for a missing field.
 */
export async function readJsonObject<T extends object>(req: Request): Promise<Partial<T>> {
  const body: unknown = await req.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Partial<T> : {};
}
