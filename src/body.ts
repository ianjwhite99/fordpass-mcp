/**
 * The body as text, or null as soon as it is longer than `max` bytes. It counts what arrives, so a
 * missing or false Content-Length makes no difference.
 */
export async function readBody(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  // Leaving the loop early cancels the rest.
  for await (const chunk of request.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
