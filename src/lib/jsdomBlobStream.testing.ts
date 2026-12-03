/*
 * Test setup (vitest.config.ts `setupFiles`): gives jsdom's Blob the
 * `stream()` every browser has (WebKit since Safari 14.1) and jsdom 30 does
 * not implement.
 *
 * Shiki 4.6 ships its Oniguruma wasm gzipped inside `shiki/wasm` and unpacks
 * it with `new Blob([bytes]).stream().pipeThrough(new DecompressionStream(...))`.
 * Under `@vitest-environment jsdom`, `Blob` is jsdom's, so that call threw,
 * the highlighter never loaded, and every jsdom test that renders coloured
 * code failed (or left an unhandled rejection). In the app's WebView the call
 * works as written; this only brings jsdom up to it.
 *
 * It fills a gap and changes nothing that exists: under the node environment,
 * and in any jsdom that implements `stream()` itself, it does nothing.
 */
if (typeof Blob === 'function' && typeof Blob.prototype.stream !== 'function') {
  Object.defineProperty(Blob.prototype, 'stream', {
    configurable: true,
    writable: true,
    value: function stream(this: Blob): ReadableStream<Uint8Array> {
      const blob = this;
      return new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new Uint8Array(await blob.arrayBuffer()));
          controller.close();
        },
      });
    },
  });
}

export {};
