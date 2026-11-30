/**
 * `@types/node`'s `Uint8Array` is generic over `ArrayBufferLike` (which includes `SharedArrayBuffer`),
 * so a plain `Uint8Array` no longer satisfies the Web/Workers APIs that want an `ArrayBuffer`-backed
 * value (`BufferSource`, `BlobPart`, `BodyInit`). `abuf` copies the bytes into a fresh `ArrayBuffer`,
 * which every one of those APIs accepts — keeping the call sites honest without loosening types.
 */
export function abuf(u: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(u.byteLength);
  new Uint8Array(out).set(u);
  return out;
}
