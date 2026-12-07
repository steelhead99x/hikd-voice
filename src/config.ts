import { readFileSync } from "node:fs";
import { loadNameBlacklist } from "./assistant/screening.ts";
import { signedCalendarBearer, type CalendarConfig } from "./calendar/client.ts";
import { parseNumberBindings } from "./templates/index.ts";
import { DEFAULT_MOQ_PROJECT, DEFAULT_MOQ_RELAY_URL, relayJwtFromEnv } from "./transport/moq-relay.ts";
import type { RecordingConfig } from "./voice/recording.ts";

function secretFromEnv(env: Env, inlineKey: string, fileKey: string): string | undefined {
  const inline = env[inlineKey]?.trim();
  if (inline) return inline;
  const file = env[fileKey]?.trim();
  if (!file) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text || undefined;
}

/**
 * Configuration, from environment variables only. See .env.example for every key.
 * Nothing here has a real default for a secret, a phone number or a hostname.
 */

export type LlmProvider = "openai-compatible" | "xai" | "anthropic";
export type TelephonyEncoding = "PCMU" | "PCMA" | "L16";

export interface EndpointConfig {
  /** Base URL of an OpenAI-compatible API, ending in /v1. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Extra headers on every request (e.g. Cloudflare Access service-token headers). */
  headers: Record<string, string>;
}

export interface Config {
  recording?: RecordingConfig;
  port: number;
  host: string;
  /** Public wss:// URL Telnyx connects to for media (this server, or a proxy in front of it). */
  publicMediaUrl: string;
  telnyx: {
    apiKey: string;
    publicKey: string;
    apiBase: string;
    encoding: TelephonyEncoding;
    sampleRate: 8000 | 16000;
    l16BigEndian: boolean;
    verifyStreamSignature: boolean;
  };
  security: {
    streamTokenSecret: string;
    streamTokenTtlSec: number;
    strictSingleUse: boolean;
    allowedNumbers: Set<string>;
    webhookToleranceSec: number;
    callsPerMinutePerCaller: number;
    maxConcurrentCalls: number;
    maxCallSeconds: number;
  };
  stt: EndpointConfig & { language?: string; sampleRate?: 8000 | 16000 };
  tts: EndpointConfig & { voice: string; sampleRate: number; format: "wav" | "pcm" };
  llm: {
    provider: LlmProvider;
    openaiCompatible?: EndpointConfig;
    reasoningEffort?: "none" | "low" | "medium" | "high";
    xai?: { apiKey: string; model: string; reasoningEffort: "low" | "medium" | "high" | "xhigh" };
    /** Claude through the Mastra model router. No temperature is sent: API version 2026-10-21 rejects it. */
    anthropic?: { apiKey: string; model: string };
  };
  agent: {
    name: string;
    instructions?: string;
    greeting?: string;
    publicWork?: string;
    bookingPageSpoken?: string;
  };
  turn: {
    vadMarginDb: number;
    vadMinDbfs: number;
    startSpeechMs: number;
    endSilenceMs: number;
    bargeInMs: number;
    maxUtteranceMs: number;
  };
  moqMirror?: { url: string; token?: string; prefix: string };
  /** When set, POST /moq/offer is enabled and must send this as x-moq-offer-secret. */
  moqOfferSecret?: string;
  /** Outbound moq.pro / moq-relay URL. The process dials out; no inbound tunnel is required. */
  moqRelay?: { url: string; jwt?: string; project?: string };
  /** Root secret for rind track encryption. Never send this to moq.pro or commit it. */
  e2eeRootSecret?: string;
  /** Comma-separated caller-name blacklist (also CALLER_NAME_BLACKLIST_FILE). Not stored in the repo. */
  callerNameBlacklist: string[];
  frameworks?: { numberBindingsRaw?: string; pipecatAgent?: { url: string; token: string; model: string } };
  gpu?: { id?: "gaming-001" | "alienware"; framework?: "mastra" | "pipecat"; keepWarmMs: number; pipecatSharedCore?: boolean };
  templates: { dirs: string[]; numberBindings: Map<string, string>; defaultId: string };
  /** Global tool allowlist, intersected with each template's tool list. */
  allowedTools: Set<string>;
  memory: { dbUrl: string; dbAuthToken?: string; hashSecret: string; embedder?: EndpointConfig; observerModel?: EndpointConfig };
  calendar?: CalendarConfig;
  numberLookup: { enabled: boolean; ttlHours: number };
  feeder?: { url: string; targets: Set<string>; allowedCallers: Set<string>; authHeader?: string; authValue?: string };
  notes?: { url: string; authHeader?: string; authValue?: string };
  contacts?: { url: string; authHeader?: string; authValue?: string };
  logLevel: "debug" | "info" | "warn" | "error";
  logTranscripts: boolean;
}


export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

function req(env: Env, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new ConfigError(`missing required env ${key}`);
  return v;
}

function num(env: Env, key: string, dflt: number): number {
  const v = env[key];
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ConfigError(`env ${key} must be a number`);
  return n;
}

function bool(env: Env, key: string, dflt: boolean): boolean {
  const v = env[key]?.toLowerCase();
  if (v === undefined || v === "") return dflt;
  return v === "1" || v === "true" || v === "yes";
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Model endpoints must be TLS unless they are on loopback and ALLOW_INSECURE_LOOPBACK=true. */
export function assertSecureUrl(raw: string, key: string, allowLoopbackHttp: boolean, schemes = ["https:"]): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`env ${key} is not a URL`);
  }
  if (schemes.includes(u.protocol)) return raw.replace(/\/+$/, "");
  const insecure = u.protocol === "http:" || u.protocol === "ws:";
  if (insecure && allowLoopbackHttp && LOOPBACK.has(u.hostname)) return raw.replace(/\/+$/, "");
  throw new ConfigError(`env ${key} must use ${schemes.join(" or ")} (got ${u.protocol})`);
}

function accessHeaders(env: Env, prefix: string): Record<string, string> {
  const id = env[`${prefix}_CF_ACCESS_CLIENT_ID`] ?? env.CF_ACCESS_CLIENT_ID;
  const secret = env[`${prefix}_CF_ACCESS_CLIENT_SECRET`] ?? env.CF_ACCESS_CLIENT_SECRET;
  if (!id && !secret) return {};
  if (!id || !secret) throw new ConfigError(`set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (${prefix})`);
  return { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
}

function endpoint(env: Env, prefix: string, allowLoopback: boolean, modelDefault?: string): EndpointConfig {
  return {
    baseUrl: assertSecureUrl(req(env, `${prefix}_BASE_URL`), `${prefix}_BASE_URL`, allowLoopback),
    apiKey: env[`${prefix}_API_KEY`] || undefined,
    model: env[`${prefix}_MODEL`] || modelDefault || req(env, `${prefix}_MODEL`),
    headers: accessHeaders(env, prefix),
  };
}

function calendarConfig(env: Env, allowLoopback: boolean): CalendarConfig | undefined {
  const requireAuth = bool(env, "CALENDAR_REQUIRE_AUTH", false);
  const client = env.CALENDAR_JWT_CLIENT_ID?.trim();
  const file = env.CALENDAR_JWT_PRIVATE_JWK_FILE?.trim();
  const authHeader = env.CALENDAR_AUTH_HEADER?.trim() || undefined;
  const authValue = env.CALENDAR_AUTH_VALUE?.trim() || undefined;
  const signed = Boolean(client || file);
  if (!env.CALENDAR_SLOTS_URL && !env.CALENDAR_BOOK_URL && !signed && !requireAuth && !authHeader && !authValue) return undefined;
  const slotsUrl = assertSecureUrl(req(env, "CALENDAR_SLOTS_URL"), "CALENDAR_SLOTS_URL", allowLoopback);
  const bookUrl = assertSecureUrl(req(env, "CALENDAR_BOOK_URL"), "CALENDAR_BOOK_URL", allowLoopback);
  if (!signed) {
    if ((requireAuth || authHeader || authValue) && (!authHeader || !authValue)) {
      throw new ConfigError("set both CALENDAR_AUTH_HEADER and CALENDAR_AUTH_VALUE or configure signed calendar JWT authentication");
    }
    return { slotsUrl, bookUrl, authHeader, authValue };
  }
  if (!client || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(client) || !file) {
    throw new ConfigError("set a valid CALENDAR_JWT_CLIENT_ID and CALENDAR_JWT_PRIVATE_JWK_FILE");
  }
  if (authHeader || authValue) {
    throw new ConfigError("choose either signed calendar JWT or static calendar authentication");
  }
  const audience = new URL(slotsUrl).origin;
  if (!audience.startsWith("https://") || audience !== new URL(bookUrl).origin) {
    throw new ConfigError("calendar JWT endpoints must share an HTTPS origin");
  }
  try {
    return { slotsUrl, bookUrl, signedBearer: signedCalendarBearer(readFileSync(file, "utf8"), client, audience) };
  } catch {
    throw new ConfigError("CALENDAR_JWT_PRIVATE_JWK_FILE must contain a readable Ed25519 private JWK");
  }
}

export function loadConfig(env: Env = process.env): Config {
  const gpuOutbound = env.GPU_ID === "gaming-001" || env.GPU_ID === "alienware";
  const allowLoopback = bool(env, "ALLOW_INSECURE_LOOPBACK", false);
  const encoding = (env.TELNYX_STREAM_CODEC ?? "PCMU").toUpperCase() as TelephonyEncoding;
  if (!["PCMU", "PCMA", "L16"].includes(encoding)) throw new ConfigError("TELNYX_STREAM_CODEC must be PCMU, PCMA or L16");
  const sampleRate = encoding === "L16" ? 16000 : 8000;
  const provider = (env.LLM_PROVIDER ?? "openai-compatible") as LlmProvider;
  if (provider !== "openai-compatible" && provider !== "xai" && provider !== "anthropic") {
    throw new ConfigError("LLM_PROVIDER must be openai-compatible, xai or anthropic");
  }
  const localEffort = env.LLM_REASONING_EFFORT?.trim() || undefined;
  if (localEffort !== undefined && localEffort !== "none" && localEffort !== "low" && localEffort !== "medium" && localEffort !== "high") {
    throw new ConfigError("LLM_REASONING_EFFORT must be none, low, medium or high");
  }
  const effort = (env.XAI_REASONING_EFFORT ?? "xhigh") as "low" | "medium" | "high" | "xhigh";
  if (!["low", "medium", "high", "xhigh"].includes(effort)) throw new ConfigError("XAI_REASONING_EFFORT must be low, medium, high or xhigh");
  const secret = gpuOutbound
    ? (env.STREAM_TOKEN_SECRET?.trim() || "gpu-outbound-unused-stream-token-32ch")
    : req(env, "STREAM_TOKEN_SECRET");
  if (secret.length < 32) throw new ConfigError("STREAM_TOKEN_SECRET must be at least 32 characters");
  const allowed = (env.ALLOWED_NUMBERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const n of allowed) if (!/^\+\d{6,15}$/.test(n)) throw new ConfigError("ALLOWED_NUMBERS must be comma-separated E.164 numbers");

  const ttsFormat = env.TTS_FORMAT ?? "wav";
  const sttSampleRate = num(env, "STT_SAMPLE_RATE", 16000);
  if (sttSampleRate !== 8000 && sttSampleRate !== 16000) throw new ConfigError("STT_SAMPLE_RATE must be 8000 or 16000");
  if (ttsFormat !== "wav" && ttsFormat !== "pcm") throw new ConfigError("TTS_FORMAT must be wav or pcm");
  const moqUrl = env.MOQ_MIRROR_URL?.trim();
  const feederUrl = env.FEEDER_URL?.trim();
  const feederCallers = (env.FEEDER_ALLOWED_CALLERS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const feederTargets = (env.FEEDER_TARGETS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (feederUrl && (!feederCallers.length || feederCallers.some((caller) => !/^\+[1-9]\d{5,14}$/.test(caller)))) {
    throw new ConfigError("FEEDER_URL requires FEEDER_ALLOWED_CALLERS with valid E.164 numbers");
  }
  if (feederUrl && (!feederTargets.length || feederTargets.some((target) => !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(target)))) {
    throw new ConfigError("FEEDER_URL requires FEEDER_TARGETS with valid target IDs");
  }
  const recordingGateway = env.RECORDING_MAILER_URL?.trim();
  const recording = env.RECORDING_SPOOL_DIR?.trim() ? {
    spoolDir: req(env, "RECORDING_SPOOL_DIR"),
    accountId: recordingGateway ? undefined : req(env, "RECORDING_CF_ACCOUNT_ID"),
    gatewayUrl: recordingGateway ? assertSecureUrl(recordingGateway, "RECORDING_MAILER_URL", allowLoopback) : undefined,
    token: recordingGateway ? secretFromEnv(env, "RECORDING_MAILER_TOKEN", "RECORDING_MAILER_TOKEN_FILE") :
      secretFromEnv(env, "RECORDING_CF_API_TOKEN", "RECORDING_CF_API_TOKEN_FILE"),
    from: req(env, "RECORDING_EMAIL_FROM"),
    to: req(env, "RECORDING_EMAIL_TO"),
    ffmpeg: env.RECORDING_FFMPEG_PATH?.trim() || undefined,
  } : undefined;
  if (recording && (!recording.token || (!recording.gatewayUrl && !/^[a-f0-9]{32}$/i.test(recording.accountId ?? "")) ||
      ![recording.from, recording.to].every((email) => /^[^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+$/.test(email)))) {
    throw new ConfigError("Recording delivery requires valid sender, recipient, Cloudflare account and sending token");
  }
  if (recording && num(env, "MAX_CALL_SECONDS", 600) > 900) {
    throw new ConfigError("MAX_CALL_SECONDS must be at most 900 for recording attachments");
  }
  return {
    ...(recording?.token ? { recording: { ...recording, token: recording.token } } : {}),
    port: num(env, "PORT", 8787),
    host: env.HOST ?? "0.0.0.0",
    publicMediaUrl: gpuOutbound
      ? (env.PUBLIC_MEDIA_URL?.trim()
        ? assertSecureUrl(env.PUBLIC_MEDIA_URL, "PUBLIC_MEDIA_URL", allowLoopback, ["wss:"])
        : "wss://127.0.0.1/gpu-outbound-unused")
      : assertSecureUrl(req(env, "PUBLIC_MEDIA_URL"), "PUBLIC_MEDIA_URL", allowLoopback, ["wss:"]),
    telnyx: {
      apiKey: gpuOutbound ? (env.TELNYX_API_KEY?.trim() || "gpu-outbound-unused") : req(env, "TELNYX_API_KEY"),
      publicKey: gpuOutbound ? (env.TELNYX_PUBLIC_KEY?.trim() || "gpu-outbound-unused") : req(env, "TELNYX_PUBLIC_KEY"),
      apiBase: assertSecureUrl(env.TELNYX_API_BASE ?? "https://api.telnyx.com/v2", "TELNYX_API_BASE", allowLoopback),
      encoding,
      sampleRate,
      l16BigEndian: (env.TELNYX_L16_ENDIAN ?? "be") !== "le",
      verifyStreamSignature: bool(env, "TELNYX_VERIFY_STREAM_SIGNATURE", false),
    },
    security: {
      streamTokenSecret: secret,
      streamTokenTtlSec: num(env, "STREAM_TOKEN_TTL_SEC", 30),
      strictSingleUse: bool(env, "STREAM_TOKEN_STRICT_SINGLE_USE", false),
      allowedNumbers: new Set(allowed),
      webhookToleranceSec: num(env, "WEBHOOK_TOLERANCE_SEC", 300),
      callsPerMinutePerCaller: num(env, "CALLS_PER_MINUTE_PER_CALLER", 3),
      maxConcurrentCalls: num(env, "MAX_CONCURRENT_CALLS", 4),
      maxCallSeconds: num(env, "MAX_CALL_SECONDS", 600),
    },
    stt: { ...endpoint(env, "STT", allowLoopback), language: env.STT_LANGUAGE || undefined, sampleRate: sttSampleRate },
    tts: {
      ...endpoint(env, "TTS", allowLoopback),
      voice: env.TTS_VOICE ?? "af_heart",
      sampleRate: num(env, "TTS_SAMPLE_RATE", 24000),
      format: ttsFormat,
    },
    llm: {
      provider,
      openaiCompatible: provider === "openai-compatible" ? endpoint(env, "LLM", allowLoopback) : undefined,
      reasoningEffort: provider === "openai-compatible" ? localEffort : undefined,
      xai:
        provider === "xai"
          ? { apiKey: req(env, "XAI_API_KEY"), model: env.XAI_MODEL ?? "grok-4.7", reasoningEffort: effort }
          : undefined,
      anthropic:
        provider === "anthropic"
          ? { apiKey: req(env, "ANTHROPIC_API_KEY"), model: env.ANTHROPIC_MODEL?.trim() || "claude-haiku-5-5" }
          : undefined,
    },
    agent: {
      name: env.AGENT_NAME ?? "Phone assistant",
      instructions: env.AGENT_INSTRUCTIONS || undefined,
      greeting: env.AGENT_GREETING || undefined,
      publicWork: env.AGENT_PUBLIC_WORK?.trim() || undefined,
      bookingPageSpoken: env.BOOKING_PAGE_SPOKEN?.trim() || undefined,
    },
    turn: {
      vadMarginDb: num(env, "VAD_MARGIN_DB", 9),
      vadMinDbfs: num(env, "VAD_MIN_DBFS", -45),
      startSpeechMs: num(env, "TURN_START_SPEECH_MS", 120),
      endSilenceMs: num(env, "TURN_END_SILENCE_MS", 420),
      bargeInMs: num(env, "BARGE_IN_MS", 250),
      maxUtteranceMs: num(env, "MAX_UTTERANCE_MS", 30_000),
    },
    moqMirror: moqUrl
      ? {
          url: assertSecureUrl(moqUrl, "MOQ_MIRROR_URL", allowLoopback),
          token: env.MOQ_MIRROR_TOKEN || undefined,
          prefix: env.MOQ_MIRROR_PREFIX ?? "phone",
        }
      : undefined,
    moqOfferSecret: env.MOQ_OFFER_SECRET?.trim() || undefined,
    moqRelay: (() => {
      const jwt = relayJwtFromEnv(env);
      const project = env.MOQ_PRO_PROJECT?.trim() || DEFAULT_MOQ_PROJECT;
      const url = env.MOQ_RELAY_URL?.trim() || (jwt ? `https://cdn.moq.pro/${project}` : DEFAULT_MOQ_RELAY_URL);
      return { url, jwt, project };
    })(),
    e2eeRootSecret: secretFromEnv(env, "E2EE_ROOT_SECRET", "E2EE_ROOT_SECRET_FILE"),
    callerNameBlacklist: loadNameBlacklist(env, env.CALLER_NAME_BLACKLIST_FILE
      ? (path) => readFileSync(path, "utf8")
      : undefined),
    frameworks: {
      numberBindingsRaw: env.NUMBER_FRAMEWORKS?.trim() || undefined,
      pipecatAgent: env.PIPECAT_AGENT_URL ? (() => {
        const url = new URL(env.PIPECAT_AGENT_URL);
        if (url.protocol !== "ws:" || !LOOPBACK.has(url.hostname) || url.username || url.password || url.search || url.hash) {
          throw new ConfigError("PIPECAT_AGENT_URL must be a loopback WebSocket URL");
        }
        const token = secretFromEnv(env, "PIPECAT_AGENT_TOKEN", "PIPECAT_AGENT_TOKEN_FILE");
        if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new ConfigError("PIPECAT_AGENT_TOKEN must be a strong base64url credential");
        if (provider !== "openai-compatible") throw new ConfigError("Paired Pipecat requires an OpenAI-compatible model");
        return { url: url.toString(), token, model: req(env, "LLM_MODEL") };
      })() : undefined,
    },
    gpu: {
      id: env.GPU_ID === "alienware" || env.GPU_ID === "gaming-001" ? env.GPU_ID : undefined,
      framework: env.GPU_FRAMEWORK === "pipecat" || env.GPU_FRAMEWORK === "mastra" ? env.GPU_FRAMEWORK : undefined,
      keepWarmMs: num(env, "KEEP_WARM_MS", 30_000),
      pipecatSharedCore: bool(env, "PIPECAT_SHARED_CORE", false),
    },
    templates: {
      dirs: (env.TEMPLATE_DIRS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      numberBindings: parseNumberBindings(env.NUMBER_TEMPLATES),
      defaultId: env.DEFAULT_TEMPLATE ?? "job-assistant",
    },
    allowedTools: new Set(
      (env.ALLOWED_TOOLS ?? "get_available_times,book_meeting,take_message,area_code_info,caller_lookup,caller_profile,end_call,feed_once,feed_every,feed_cancel,watch_yard")
        .split(",").map((s) => s.trim()).filter(Boolean),
    ),
    memory: {
      dbUrl: env.MEMORY_DB_URL ?? "file:./data/memory.db",
      dbAuthToken: env.MEMORY_DB_AUTH_TOKEN || undefined,
      hashSecret: (() => {
        const s = req(env, "MEMORY_HASH_SECRET");
        if (s.length < 32) throw new ConfigError("MEMORY_HASH_SECRET must be at least 32 characters");
        return s;
      })(),
      embedder: env.EMBED_BASE_URL ? endpoint(env, "EMBED", allowLoopback) : undefined,
      observerModel: env.OBSERVER_BASE_URL ? endpoint(env, "OBSERVER", allowLoopback) : undefined,
    },
    calendar: calendarConfig(env, allowLoopback),
    numberLookup: { enabled: bool(env, "CALLER_LOOKUP_ENABLED", false), ttlHours: num(env, "CALLER_LOOKUP_TTL_HOURS", 168) },
    feeder: feederUrl ? {
      url: assertSecureUrl(feederUrl, "FEEDER_URL", allowLoopback),
      allowedCallers: new Set(feederCallers),
      targets: new Set(feederTargets),
      authHeader: env.FEEDER_AUTH_HEADER || undefined,
      authValue: env.FEEDER_AUTH_VALUE || undefined,
    } : undefined,
    notes: env.NOTES_WEBHOOK_URL
      ? { url: assertSecureUrl(env.NOTES_WEBHOOK_URL, "NOTES_WEBHOOK_URL", allowLoopback), authHeader: env.NOTES_AUTH_HEADER || undefined, authValue: env.NOTES_AUTH_VALUE || undefined }
      : undefined,
    contacts: env.CONTACTS_LOOKUP_URL
      ? { url: assertSecureUrl(env.CONTACTS_LOOKUP_URL, "CONTACTS_LOOKUP_URL", allowLoopback), authHeader: env.CONTACTS_AUTH_HEADER || undefined, authValue: env.CONTACTS_AUTH_VALUE || undefined }
      : undefined,
    logLevel: (env.LOG_LEVEL as Config["logLevel"]) ?? "info",
    logTranscripts: bool(env, "LOG_TRANSCRIPTS", false),
  };
}

