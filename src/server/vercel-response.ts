const CHUNK_BYTES = 64 * 1024;

/** Hono may deliver the entire JSON document in one chunk. Forward bytes on demand. */
export function streamResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  const init = { status: response.status, statusText: response.statusText, headers };
  if (!response.body) return new Response(null, init);

  const reader = response.body.getReader();
  let remaining: Uint8Array = new Uint8Array(0);
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!remaining.length) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          remaining = value;
        }
        controller.enqueue(remaining.subarray(0, CHUNK_BYTES));
        remaining = remaining.subarray(CHUNK_BYTES);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(body, init);
}
