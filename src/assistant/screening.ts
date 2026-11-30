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
  if (!name || /\b(?:calling|looking|trying|interested|here|with|from|selling|hiring|busy|fine|good|sorry|not|and|or)\b/i.test(name)) return undefined;
  return name;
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
