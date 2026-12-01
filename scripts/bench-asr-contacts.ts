/** Benchmark an OpenAI-compatible speech recognizer on synthetic telephone audio. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createChain } from "../src/audio/chain.ts";
import { loadAudioCore } from "../src/audio/core.ts";
import { decodeWav, encodeWav } from "../src/audio/wav.ts";
import { TelephonyCodec } from "../src/telnyx/codec.ts";

type Mode = "unprompted" | "generic" | "hint" | "decoy";
interface Fixture {
  key: string;
  name?: string | null;
  number?: string | null;
  spelling?: string;
  word?: string;
  decoy?: string;
}

const { values } = parseArgs({ options: {
  fixtures: { type: "string" },
  "base-url": { type: "string" },
  model: { type: "string" },
  mode: { type: "string", multiple: true },
} });
const fixtureDir = values.fixtures;
const model = values.model;
if (!fixtureDir || !values["base-url"] || !model) {
  throw new Error("Specify --fixtures DIR --base-url URL --model ID [--mode unprompted|generic|hint|decoy]");
}
const endpoint = new URL(values["base-url"].replace(/\/$/, "") + "/audio/transcriptions");
if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  throw new Error("--base-url must be an HTTP(S) API root without credentials, a query, or a fragment");
}
const modes = values.mode ?? ["unprompted"];
const validModes = new Set<string>(["unprompted", "generic", "hint", "decoy"]);
if (modes.some((mode) => !validModes.has(mode))) throw new Error("Unknown benchmark mode");
const fixtures = JSON.parse(readFileSync(join(fixtureDir, "cases.json"), "utf8")) as Fixture[];
if (!Array.isArray(fixtures) || !fixtures.length || fixtures.some(({ key }) => !/^[a-z0-9_]+$/.test(key))) {
  throw new Error("Invalid fixture manifest");
}
if ((modes.includes("hint") || modes.includes("decoy")) && fixtures.some((caseInfo) => !caseInfo.word || !caseInfo.decoy)) {
  throw new Error("Hint and decoy modes require spelling fixtures");
}

const core = await loadAudioCore();
const codec = new TelephonyCodec(core, "PCMU", 8000);
const clips = fixtures.map((fixture) => {
  const wav = decodeWav(readFileSync(join(fixtureDir, fixture.key + ".wav")));
  if (wav.sampleRate !== 8000 || wav.channels !== 1) throw new Error("Fixture must be mono 8 kHz PCM: " + fixture.key);
  const resample = createChain(core, 8000, 16000);
  try {
    const pcm = resample.process(codec.decode(codec.encode(wav.pcm)));
    return { ...fixture, wav: new Blob([new Uint8Array(encodeWav(pcm, 16000))], { type: "audio/wav" }) };
  } finally {
    resample.free();
  }
});

const digitWords: Readonly<Record<string, string>> = {
  o: "0", oh: "0", zero: "0", one: "1", two: "2", three: "3", four: "4",
  five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};
const genericPrompt = "Telephone conversation. Write the spoken words exactly. When the caller spells a name letter by letter, retain each letter. Preserve all spoken digits and do not fill in missing digits.";
const headers: HeadersInit = process.env.ASR_BENCH_API_KEY ? { authorization: "Bearer " + process.env.ASR_BENCH_API_KEY } : {};

function words(text: string): string[] {
  return text.toLowerCase().normalize("NFKD").replace(/\p{M}|[’']/gu, "").match(/[a-z0-9]+/g) ?? [];
}

function containsWords(text: string, expected: string): boolean {
  return (" " + words(text).join(" ") + " ").includes(" " + words(expected).join(" ") + " ");
}

function containsNumber(text: string, expected: string): boolean {
  const digits = words(text).map((word) => /^\d+$/.test(word) ? word : digitWords[word] ?? " ").join("").split(/\s+/);
  return digits.includes(expected) || digits.includes("1" + expected);
}

function literalSpellings(text: string): string[] {
  const pairedLetters = [...text.matchAll(/\b([a-z])\W+as\W+in\W+[a-z]+/gi)].map((match) => match[1]).join("");
  const groups = text.match(/\b(?:[a-z][ ,.;:/-]+)+[a-z]\b/gi) ?? [];
  return [pairedLetters, ...groups.map((group) => group.replace(/[^a-z]/gi, ""))].map((value) => value.toUpperCase());
}

async function measure(clip: typeof clips[number], mode: Mode, scored: boolean) {
  const form = new FormData();
  form.set("file", clip.wav, "phone.wav");
  form.set("model", model!);
  form.set("response_format", "json");
  form.set("language", "en");
  form.set("temperature", "0");
  if (mode === "generic") form.set("prompt", genericPrompt);
  if (mode === "hint" || mode === "decoy") {
    const hint = mode === "hint" ? clip.word : clip.decoy;
    form.set("prompt", genericPrompt + " Possible names from the conversation include " + hint + ".");
  }

  const start = performance.now();
  try {
    const response = await fetch(endpoint, { method: "POST", headers, body: form, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const body = await response.json() as { text?: unknown };
    if (typeof body.text !== "string" || !body.text.trim()) throw new Error("Empty transcription");
    const text = body.text.trim();
    const ms = Math.round((performance.now() - start) * 10) / 10;
    return {
      key: clip.key, mode, scored, ms, text,
      name: clip.name ? containsWords(text, clip.name) : null,
      phone: clip.number ? containsNumber(text, clip.number) : null,
      spell: clip.spelling ? literalSpellings(text).includes(clip.spelling) : null,
      hintWord: clip.word ? containsWords(text, clip.word) : null,
      decoyWord: clip.decoy ? containsWords(text, clip.decoy) : null,
    };
  } catch (error) {
    process.exitCode = 1;
    return { key: clip.key, mode, scored, error: error instanceof Error ? error.message : String(error) };
  }
}

function score(values: (boolean | null)[]) {
  const applicable = values.filter((value): value is boolean => value !== null);
  return applicable.length ? { exact: applicable.filter(Boolean).length, total: applicable.length } : null;
}

for (const mode of modes as Mode[]) {
  console.log(JSON.stringify(await measure(clips[0]!, mode, false)));
  const successful = [];
  for (const clip of clips) {
    const result = await measure(clip, mode, true);
    console.log(JSON.stringify(result));
    if (result.ms !== undefined) successful.push(result);
  }
  const timings = successful.map(({ ms }) => ms).sort((a, b) => a - b);
  const low = timings[Math.floor((timings.length - 1) / 2)];
  const high = timings[Math.floor(timings.length / 2)];
  console.error(JSON.stringify({
    model, mode, completed: successful.length, clips: clips.length,
    names: score(successful.map(({ name }) => name)),
    numbers: score(successful.map(({ phone }) => phone)),
    spellings: score(successful.map(({ spell }) => spell)),
    medianMs: low !== undefined && high !== undefined ? (low + high) / 2 : null,
  }));
}
