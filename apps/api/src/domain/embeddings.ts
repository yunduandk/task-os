import crypto from 'node:crypto';

export const DEFAULT_EMBED_DIMS = 32;
export const DEFAULT_EMBED_MODEL = 'fake-v1';

export function hashTextSha256Hex(s: string) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

// Deterministic, offline-safe embedding for MVP/testing.
// Replace with a real embedding model/provider later.
export function fakeEmbed(text: string, dims = DEFAULT_EMBED_DIMS): number[] {
  const h = crypto.createHash('sha256').update(text, 'utf8').digest();
  const out: number[] = [];
  for (let i = 0; i < dims; i++) {
    const b = h[i % h.length]!;
    // Map byte 0..255 to [-1, 1].
    out.push(b / 127.5 - 1);
  }
  return out;
}

export function cosineSimilarity(a: number[], b: number[]) {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

