/** Shared handling for untrusted inbound HTTP: bounded bodies, secret checks and redelivery. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const MAX_BODY_BYTES = 64 * 1024;

/** The request body as text, or undefined when it is larger than `max` bytes. */
export async function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Compare a presented secret without leaking its length or a matching prefix through timing. */
export function secretEquals(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Remembers recently seen ids so a redelivered message is handled once. */
export class RecentIds {
  readonly #seen = new Set<string>();

  constructor(private readonly max = 5_000) {}

  /** True the first time an id is seen. */
  add(id: string): boolean {
    if (this.#seen.has(id)) return false;
    this.#seen.add(id);
    if (this.#seen.size > this.max) this.#seen.delete(this.#seen.values().next().value!);
    return true;
  }
}
