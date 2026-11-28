/**
 * Turn an LLM token stream into speakable chunks as early as possible: the first chunk is cut at
 * the first clause boundary after a few words so TTS can start while the model is still writing.
 */
export class SentenceChunker {
  #buf = "";
  #emitted = 0;

  constructor(private readonly opts: { firstMinWords?: number; maxChars?: number } = {}) {}

  push(text: string): string[] {
    this.#buf += text;
    const out: string[] = [];
    for (;;) {
      const cut = this.#findCut();
      if (cut < 0) break;
      const piece = clean(this.#buf.slice(0, cut));
      this.#buf = this.#buf.slice(cut);
      if (piece) {
        out.push(piece);
        this.#emitted++;
      }
    }
    return out;
  }

  flush(): string[] {
    const piece = clean(this.#buf);
    this.#buf = "";
    return piece ? [piece] : [];
  }

  #findCut(): number {
    const b = this.#buf;
    const sentence = /[.!?]+["')\]]?(\s+|$)/g;
    let sentenceEnd = -1;
    let m: RegExpExecArray | null;
    while ((m = sentence.exec(b))) {
      const end = m.index + m[0].length;
      // Need trailing whitespace to be sure it isn't "3.5" or "Dr." mid-stream.
      if (end === b.length && !/\s$/.test(m[0])) break;
      const before = b.slice(0, m.index);
      if (/\b(Mr|Mrs|Ms|Dr|St|vs|etc|e\.g|i\.e)$/i.test(before)) continue;
      if (/\d$/.test(before) && m[0].startsWith(".") && !/\s/.test(m[0])) continue;
      sentenceEnd = end;
      break;
    }
    if (this.#emitted === 0) {
      const re = /[,;:—–]\s/g;
      let c: RegExpExecArray | null;
      while ((c = re.exec(b))) {
        if (sentenceEnd >= 0 && c.index >= sentenceEnd) break;
        if (b.slice(0, c.index).trim().split(/\s+/).length >= (this.opts.firstMinWords ?? 4)) return c.index + 2;
      }
    }
    if (sentenceEnd >= 0) return sentenceEnd;
    const max = this.opts.maxChars ?? 220;
    if (b.length > max) {
      const space = b.lastIndexOf(" ", max);
      return space > 40 ? space + 1 : max;
    }
    return -1;
  }
}

/** Strip markdown and things TTS reads badly. */
export function clean(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_#`>|]+/g, "")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
