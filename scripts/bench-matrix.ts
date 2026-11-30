// Runs signed synthetic calls against an explicit matrix of local providers.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { decodeWav } from "../src/audio/wav.ts";

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const loopback = z.string().url().refine((value) => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) &&
    ["127.0.0.1", "[::1]"].includes(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash;
}, "Use an explicit loopback address (SSH forwarding is supported)");
const engine = z.object({ id, model: z.string().min(1), url: loopback });
const manifestSchema = z.object({
  stt: z.array(engine).min(1),
  llm: z.array(engine).min(1),
  tts: z.array(engine).min(1),
  fixture: z.object({ wav: z.string().min(1), transcript: z.string().min(1), replyPattern: z.string().min(1) }),
  rounds: z.number().int().min(1).max(20).default(3),
  evalOutputTokens: z.number().int().min(1).max(4096).default(768),
}).superRefine((manifest, context) => {
  for (const key of ["stt", "llm", "tts"] as const) {
    const ids = manifest[key].map(({ id }) => id);
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: [key], message: "Duplicate engine id" });
  }
  if (manifest.llm.some(({ model }) => /(?:^|[-:/])cloud(?:$|[-:/])/i.test(model))) {
    context.addIssue({ code: "custom", path: ["llm"], message: "Cloud-backed models are excluded" });
  }
});
type Engine = z.infer<typeof engine>;
interface MatrixCall {
  label: string;
  round: number;
  stt: string;
  llm: string;
  tts: string;
  completed: boolean;
  status: number | null;
  edits: number | null;
  appropriateReply: boolean;
  trace?: { endOfSpeechToFirstAudioMs: number };
  media?: unknown;
  log: string;
}

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Usage: npm run bench:matrix -- MANIFEST.json OUTPUT_DIR");
const manifest = manifestSchema.parse(JSON.parse(await readFile(input, "utf8")));
const directory = resolve(output);
// Resolve a fixture relative to the manifest so it can be moved with its WAV.
const fixture = resolve(dirname(resolve(input)), manifest.fixture.wav);
const fixtureBytes = await readFile(fixture);
const fixtureAudio = decodeWav(fixtureBytes);
if (![8000, 16000].includes(fixtureAudio.sampleRate) || fixtureAudio.pcm.length === 0) {
  throw new Error("The call fixture must contain 8 or 16 kHz PCM16 audio");
}
const fixtureSha256 = createHash("sha256").update(fixtureBytes).digest("hex");
const expectedReply = new RegExp(manifest.fixture.replyPattern, "i");
await mkdir(directory);

const words = (value: string) => value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
function editDistance(reference: string, actual: string): number {
  const a = words(reference);
  const b = words(actual);
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (const [index, word] of a.entries()) {
    const row = [index + 1];
    for (const [column, candidate] of b.entries()) {
      row.push(Math.min(row[column]! + 1, previous[column + 1]! + 1, previous[column]! + Number(candidate !== word)));
    }
    previous = row;
  }
  return previous[b.length]!;
}

const baseEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
  LLM_PROVIDER: "openai-compatible", ALLOW_INSECURE_LOOPBACK: "true",
};

async function runScript(name: string, args: string[], overrides: NodeJS.ProcessEnv, timeout: number, log: string) {
  const subprocess = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL(name, import.meta.url)), ...args], {
    env: { ...baseEnv, ...overrides }, stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  subprocess.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  subprocess.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const timer = setTimeout(() => subprocess.kill("SIGKILL"), timeout);
  try {
    const [status] = await once(subprocess, "close");
    const out = Buffer.concat(stdout).toString();
    await writeFile(log, out + Buffer.concat(stderr).toString(), { mode: 0o600 });
    return { status, out };
  } finally {
    clearTimeout(timer);
  }
}

function llmEnvironment(llm: Engine) {
  return { LLM_BASE_URL: llm.url, LLM_MODEL: llm.model };
}

const capability: { llm: string; status: number | null; report?: unknown }[] = [];
const calls: MatrixCall[] = [];
const combinations = manifest.stt.flatMap((stt) => manifest.llm.flatMap((llm) => manifest.tts.map((tts) => ({ stt, llm, tts }))));
function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  if (!sorted.length) return null;
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}
async function checkpoint() {
  const path = resolve(directory, "matrix.json");
  const temporary = path + "." + process.pid + ".tmp";
  const summary = combinations.map(({ stt, llm, tts }) => {
    const matching = calls.filter((call) => call.stt === stt.id && call.llm === llm.id && call.tts === tts.id);
    const completed = matching.filter((call) => call.completed);
    return {
      stt: stt.id, llm: llm.id, tts: tts.id, attempted: matching.length, completed: completed.length,
      appropriateReplies: completed.filter((call) => call.appropriateReply).length,
      wordEdits: completed.reduce((sum, call) => sum + (call.edits ?? 0), 0),
      medianFirstAudioMs: median(completed.flatMap((call) => call.trace ? [call.trace.endOfSpeechToFirstAudioMs] : [])),
    };
  });
  await writeFile(temporary, JSON.stringify({
    version: 1, capability, calls, summary, expectedCalls: manifest.rounds * combinations.length,
    manifest, fixtureSha256, referenceWords: words(manifest.fixture.transcript).length,
  }, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

for (const llm of manifest.llm) {
  const path = resolve(directory, llm.id + "-capabilities.json");
  const result = await runScript("eval.ts", [], {
    ...llmEnvironment(llm), EVAL_REPORT: path, EVAL_MAX_OUTPUT_TOKENS: String(manifest.evalOutputTokens),
  }, 420_000, resolve(directory, llm.id + "-capabilities.log"));
  const report = await readFile(path, "utf8").then((body) => JSON.parse(body)).catch(() => undefined);
  capability.push({ llm: llm.id, status: result.status, report });
  await checkpoint();
}

for (let round = 0; round < manifest.rounds; round++) {
  const offset = round % combinations.length;
  for (const { stt, llm, tts } of [...combinations.slice(offset), ...combinations.slice(0, offset)]) {
    const label = [stt.id, llm.id, tts.id, String(round + 1)].join("_");
    const log = resolve(directory, label + ".log");
    const wav = resolve(directory, label + ".wav");
    const result = await runScript("fake-call.ts", [wav], {
      ...llmEnvironment(llm), FAKE_CALL_INPUT_WAV: fixture,
      STT_BASE_URL: stt.url, STT_MODEL: stt.model, STT_SAMPLE_RATE: "8000",
      TTS_BASE_URL: tts.url, TTS_MODEL: tts.model, TTS_FORMAT: "pcm", TTS_SAMPLE_RATE: "24000",
      TTS_VOICE: "default",
    }, 40_000, log);
    const events = result.out.split("\n").filter((line) => line.startsWith("{")).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    const trace = events.find((event) => typeof event.endOfSpeechToFirstAudioMs === "number");
    const media = events.find((event) => typeof event.callerTranscript === "string");
    const completed = result.status === 0 && Boolean(trace && media);
    const edits = media ? editDistance(manifest.fixture.transcript, media.callerTranscript) : null;
    const appropriateReply = Boolean(media && expectedReply.test(media.assistantTranscript) &&
      !/\b(?:i(?: have|['’]ve) (?:saved|sent|delivered)|message (?:is|was|has been) (?:saved|sent|delivered))/i.test(media.assistantTranscript));
    const row = {
      label, round: round + 1, stt: stt.id, llm: llm.id, tts: tts.id, completed,
      status: result.status, edits, appropriateReply, trace, media, log,
    };
    calls.push(row);
    console.log(JSON.stringify(row));
    await checkpoint();
  }
}
if (calls.some((call) => !call.completed) || capability.some(({ status, report }) => (status !== 0 && status !== 1) || !report)) {
  process.exitCode = 1;
}
