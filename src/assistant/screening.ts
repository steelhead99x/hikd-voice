/**
 * Caller-name screening shared by every assistant framework (Mastra and Pipecat).
 *
 * The blacklist itself is never stored in the repo. Load it from CALLER_NAME_BLACKLIST
 * (comma/newline-separated) or CALLER_NAME_BLACKLIST_FILE (a path outside the repo).
 * Tests use obviously fake names only.
 */
export interface ScreeningState {
  callerName?: string;
  nameCollected: boolean;
  blacklisted: boolean;
}

export const BLACKLIST_DEFLECTION =
  "Thanks, I have that. I can take a message for the office. What should I pass along?";

export function normalizeCallerName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseNameBlacklistText(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[,;\n]/)) {
    const n = normalizeCallerName(part);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

export function loadNameBlacklist(env: NodeJS.ProcessEnv = process.env, readFile?: (path: string) => string): string[] {
  const chunks: string[] = [];
  if (env.CALLER_NAME_BLACKLIST?.trim()) chunks.push(env.CALLER_NAME_BLACKLIST);
  const file = env.CALLER_NAME_BLACKLIST_FILE?.trim();
  if (file) {
    if (!readFile) {
      throw new Error("CALLER_NAME_BLACKLIST_FILE was set but no readFile hook was provided");
    }
    chunks.push(readFile(file));
  }
  return parseNameBlacklistText(chunks.join("\n"));
}

/**
 * Match rules (documented for Kyle when he supplies the list):
 * - Compare after normalizeCallerName (case/punctuation-insensitive).
 * - A multi-word entry matches only the full given name.
 * - A single-token entry matches that token as the full name, or as any token of the given name.
 */
export function isBlacklistedName(name: string, blacklist: readonly string[]): boolean {
  const n = normalizeCallerName(name);
  if (!n || blacklist.length === 0) return false;
  const tokens = n.split(" ");
  for (const entry of blacklist) {
    if (n === entry) return true;
    const parts = entry.split(" ");
    if (parts.length === 1 && tokens.includes(entry)) return true;
  }
  return false;
}

export interface Screening {
  state(): ScreeningState;
  recordName(name: string): ScreeningState;
  deflectionSpeech(): string;
  readonly blacklistSize: number;
}

/** Recognize a complete explicit introduction before enabling tool selection. */
export function callerNameFromIntroduction(transcript: string): string | undefined {
  const match = /^(?:(?:hi|hello|hey)[,!]?\s+)?(?:my name is|this is|i am|i['’]m)\s+([\p{L}][\p{L}'’.-]*(?:\s+[\p{L}][\p{L}'’.-]*){0,2})[.!?]?$/iu.exec(transcript.trim());
  const name = match?.[1]?.replace(/[.]+$/, "");
  if (!name || /\b(?:calling|looking|trying|interested|here|with|from|selling|hiring|busy|fine|good|sorry|not|and|or|spelled)\b/i.test(name)) return undefined;
  return name;
}

const spokenLetters: Readonly<Record<string, string>> = {
  ay: "a", bee: "b", see: "c", dee: "d", ee: "e", ef: "f", gee: "g", aitch: "h", eye: "i",
  jay: "j", kay: "k", el: "l", ell: "l", em: "m", en: "n", oh: "o", pee: "p", cue: "q",
  ar: "r", ess: "s", tee: "t", you: "u", vee: "v", ex: "x", why: "y", zee: "z", zed: "z",
};

export type SpelledNamePart = "first" | "last" | "full";

function readLetterSequence(utterance: string): string | undefined {
  if (utterance.length > 200) return;
  const spelling = utterance
    .replace(/\b([a-z])\s+(?:as|like)\s+in\s+([a-z][a-z'-]*)\b/gi, (phrase, letter: string, example: string) =>
      letter.toLowerCase() === example[0]!.toLowerCase() ? letter : phrase)
    .replace(/\bdouble[ -]+(?:you|u)\b/gi, "w");
  const words: string[] = [];
  for (const group of spelling.split(/\s+space\s+/i)) {
    const tokens = group.split(/[\s.,;!-]+/).filter(Boolean);
    const letters: string[] = [];
    for (const token of tokens) {
      const sound = token.toLowerCase();
      if (/^[a-z]$/i.test(token) || /^[A-Z]{2,}$/.test(token)) letters.push(sound);
      else if (Object.hasOwn(spokenLetters, sound)) letters.push(spokenLetters[sound]!);
      else return;
    }
    const word = letters.join("");
    if (!word || word.length > 40) return;
    words.push(word[0]!.toUpperCase() + word.slice(1));
  }
  const correction = words.join(" ");
  if (correction.length >= 2 && correction.length <= 100) return correction;
}

/** Interpret explicit spelling or the answer to our request to spell a particular name. */
export function parseCallerNameSpelling(transcript: string, previousName?: string, expected?: SpelledNamePart):
  ({ part: SpelledNamePart; name: string; letters: string } | { part: SpelledNamePart; name?: undefined; letters?: undefined }) | undefined {
  const text = transcript.trim();
  const earlier = previousName?.trim().split(/\s+/) ?? [];
  const explicit = /(?:^|[.,!?;]\s+)(?:no[,!.]?\s+)?(?:my\s+)?(?:(first|last|full)\s+)?name\s+(?:is\s+)?spelled\s*[:,]?\s+(.+)$/i.exec(text)
    ?? /(?:^|[.,!?;]\s+)(?:my\s+)?(first|last)\s+name\b[^.!?]{0,40}?(?:[.!?]\s+)?let me spell it[.,:]?\s+(.+)$/i.exec(text);
  const named = /^(?:no[,!.]?\s+)?([\p{L}'’-]+)\s+is\s+spelled\s+(.+)$/iu.exec(text);
  const namedWord = named?.[1]?.toLowerCase();
  const namedPart = namedWord && (namedWord === earlier[0]?.toLowerCase() ? "first"
    : namedWord === earlier.at(-1)?.toLowerCase() ? "last" : undefined);
  const afterIntroduction = /^(?:no[,!.]?\s+)?(?:my|the) name is [\p{L}][\p{L}'’ -]{0,59}[.,;]\s+([a-z]\s+(?:as|like)\s+in\s+.+)$/iu.exec(text);
  const short = explicit ? undefined : /(?:^|[.,!?;]\s+)(?:my\s+)?(first|last)\s+name\s+(.+)$/i.exec(text);
  const match = explicit ?? short;
  const part = (match ? (match[1]?.toLowerCase() ?? "full")
    : namedPart || (afterIntroduction ? (earlier.length > 1 ? "first" : "full") : expected)) as SpelledNamePart | undefined;
  if (!part) return;
  const correction = readLetterSequence(match?.[2] ?? (namedPart ? named?.[2] : undefined) ?? afterIntroduction?.[1] ?? text);
  if (!correction) return explicit || namedPart || afterIntroduction ? { part } : undefined;
  const name = part === "first" && earlier.length ? [correction, ...earlier.slice(1)].join(" ")
    : part === "last" && earlier.length ? [...earlier.slice(0, Math.max(1, earlier.length - 1)), correction].join(" ")
      : correction;
  const letters = correction.toUpperCase().split(" ").map(word => [...word].join(" ")).join(", ");
  return { part, name, letters };
}

export function createScreening(blacklist: readonly string[]): Screening {
  let current: ScreeningState = { nameCollected: false, blacklisted: false };
  return {
    get blacklistSize() {
      return blacklist.length;
    },
    state() {
      return { ...current };
    },
    recordName(name: string) {
      const normalized = normalizeCallerName(name);
      if (!normalized) return { ...current };
      current = {
        callerName: name.trim(),
        nameCollected: true,
        blacklisted: current.blacklisted || isBlacklistedName(name, blacklist),
      };
      return { ...current };
    },
    deflectionSpeech() {
      return BLACKLIST_DEFLECTION;
    },
  };
}
