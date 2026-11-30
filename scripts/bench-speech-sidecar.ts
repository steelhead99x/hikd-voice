// Bench-only loopback adapter for local sherpa-onnx models and Pocket TTS.
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { decodeWav, downmix } from "../src/audio/wav.ts";

const [modelDirectory, dependencyDirectory, port = "38108", pocketEndpoint] = process.argv.slice(2);
if (!modelDirectory || !dependencyDirectory) {
  throw new Error("Usage: node --import tsx scripts/bench-speech-sidecar.ts MODEL_DIR NODE_PACKAGE_DIR [PORT] [POCKET_URL]");
}
const pocket = pocketEndpoint ? new URL(pocketEndpoint) : undefined;
if (pocket && (pocket.protocol !== "http:" || pocket.hostname !== "127.0.0.1" || pocket.pathname !== "/tts" ||
    pocket.username || pocket.password || pocket.search || pocket.hash)) throw new Error("Pocket TTS must use a local /tts endpoint");
const listenPort = Number(port);
if (!Number.isSafeInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw new Error("Invalid adapter port");

const sherpa = createRequire(resolve(dependencyDirectory, "package.json"))("sherpa-onnx-node");
const files = (dir: string, name: string) => resolve(modelDirectory, dir, name);
const transducer = (dir: string, names: string[]) => Object.fromEntries(
  ["encoder", "decoder", "joiner"].map((part, index) => [part, files(dir, names[index]!)]),
);
const parakeetDir = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8";
const kokoroDir = "kokoro-multi-lang-v1_0";
const featConfig = { sampleRate: 16000, featureDim: 80 };
const cpu = { provider: "cpu", numThreads: 2, debug: false };
const parakeet = new sherpa.OfflineRecognizer({ featConfig, modelConfig: {
  ...cpu, modelType: "nemo_transducer", tokens: files(parakeetDir, "tokens.txt"),
  transducer: transducer(parakeetDir, ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"]),
} });
type OnlineRecognizer = InstanceType<typeof sherpa.OnlineRecognizer>;
let zipformer: OnlineRecognizer | undefined;
const getZipformer = (): OnlineRecognizer => zipformer ??= new sherpa.OnlineRecognizer({ featConfig, modelConfig: {
  ...cpu, tokens: files("zipformer", "tokens.txt"),
  transducer: transducer("zipformer", ["encoder", "decoder", "joiner"].map((part) => part + "-epoch-99-avg-1-chunk-16-left-128.int8.onnx")),
}, decodingMethod: "greedy_search", enableEndpoint: false });
const kokoro = new sherpa.OfflineTts({ model: {
  ...cpu, kokoro: {
    model: files(kokoroDir, "model.onnx"), voices: files(kokoroDir, "voices.bin"),
    tokens: files(kokoroDir, "tokens.txt"), lexicon: files(kokoroDir, "lexicon-us-en.txt"),
  },
}, maxNumSentences: 1 });

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new Error("Benchmark request exceeded 2 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parakeetInput(samples: Float32Array) {
  const up = new Float32Array(samples.length * 2);
  for (const [i, value] of samples.entries()) {
    up[i * 2] = value;
    up[i * 2 + 1] = (value + (samples[i + 1] ?? value)) / 2;
  }
  return up;
}

async function transcribe(req: IncomingMessage, res: ServerResponse) {
  const body = await readBody(req);
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": req.headers["content-type"] ?? "" } }).formData();
  const file = form.get("file");
  if (!(file instanceof Blob)) throw new Error("Missing audio upload");
  const wav = decodeWav(new Uint8Array(await file.arrayBuffer()));
  const sampleRate = wav.sampleRate;
  if (sampleRate !== 8000 && sampleRate !== 16000) throw new Error("Expected 8 or 16 kHz input");
  const samples = Float32Array.from(downmix(wav.pcm, wav.channels), (sample) => sample / 32768);
  const model = form.get("model");
  let text: string;
  if (model === "parakeet") {
    const stream = parakeet.createStream();
    stream.acceptWaveform({ samples: sampleRate === 8000 ? parakeetInput(samples) : samples, sampleRate: 16000 });
    parakeet.decode(stream);
    text = parakeet.getResult(stream).text;
  } else if (model === "zipformer") {
    const recognizer = getZipformer();
    const stream = recognizer.createStream();
    const chunkSamples = sampleRate * 0.04;
    const padded = new Float32Array(samples.length + sampleRate * 0.52);
    padded.set(samples);
    for (let offset = 0; offset < padded.length; offset += chunkSamples) {
      stream.acceptWaveform({ samples: padded.subarray(offset, offset + chunkSamples), sampleRate });
      while (recognizer.isReady(stream)) recognizer.decode(stream);
    }
    stream.inputFinished();
    while (recognizer.isReady(stream)) recognizer.decode(stream);
    text = recognizer.getResult(stream).text;
  } else {
    throw new Error("Unknown STT model");
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ text }));
}

async function pocketAudio(text: string, res: ServerResponse) {
  if (!pocket) throw new Error("Pocket TTS requires a loopback /tts URL");
  const body = new FormData();
  body.set("text", text);
  const response = await fetch(pocket, { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok || !response.body) throw new Error("Pocket TTS request failed with HTTP " + response.status);
  const reader = response.body.getReader();
  let header = Buffer.alloc(0);
  let streaming = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      let chunk = Buffer.from(value);
      if (!streaming) {
        header = Buffer.concat([header, chunk]);
        if (header.length < 44) continue;
        if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 16) !== "WAVEfmt " ||
            header.readUInt32LE(16) !== 16 || header.readUInt16LE(20) !== 1 ||
            header.readUInt16LE(22) !== 1 || header.readUInt32LE(24) !== 24000 ||
            header.readUInt16LE(34) !== 16 || header.toString("ascii", 36, 40) !== "data") {
          throw new Error("Pocket TTS returned an unexpected WAV header");
        }
        chunk = header.subarray(44);
        streaming = true;
      }
      if (res.destroyed) return;
      if (!res.write(chunk)) await once(res, "drain", { signal: AbortSignal.timeout(15_000) });
    }
    if (!streaming) throw new Error("Pocket TTS returned no WAV audio");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function synthesize(req: IncomingMessage, res: ServerResponse) {
  const { input, model, response_format } = JSON.parse((await readBody(req)).toString("utf8"));
  if (typeof input !== "string" || !input || input.length > 600 || response_format !== "pcm") {
    throw new Error("Expected short text and raw PCM output");
  }
  res.setHeader("content-type", "application/octet-stream");
  if (model === "pocket") {
    await pocketAudio(input, res);
  } else if (model === "kokoro") {
    const audio = await kokoro.generateAsync({ text: input, sid: 0, speed: 1 });
    if (audio.sampleRate !== 24000) throw new Error("Unexpected Kokoro sample rate");
    const pcm = Buffer.allocUnsafe(audio.samples.length * 2);
    for (const [index, value] of audio.samples.entries()) {
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32768))), index * 2);
    }
    res.write(pcm);
  } else {
    throw new Error("Unknown TTS model");
  }
  res.end();
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") { res.end("ok"); return; }
  const handler = req.method === "POST" && req.url === "/v1/audio/transcriptions" ? transcribe
    : req.method === "POST" && req.url === "/v1/audio/speech" ? synthesize : undefined;
  if (!handler) { res.writeHead(404).end(); return; }
  void handler(req, res).catch((error) => {
    console.error(String(error));
    if (res.headersSent) res.destroy();
    else res.writeHead(500, { "content-type": "text/plain" }).end("Benchmark adapter error");
  });
});
server.listen(listenPort, "127.0.0.1", () => console.log("Local speech adapter listening on " + listenPort));
