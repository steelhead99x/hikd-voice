/**
 * Start a Mastra (@mastra/core Agent + tools) call session on a MoQ transport.
 * Audio is already decrypted by the transport.
 */
import { createCallAgent, llmProviderOptions } from "../agent/index.ts";
import { createPipecatTurnAgent } from "../agent/pipecat.ts";
import type { AssistantFramework } from "../assistant/frameworks.ts";
import { loadAudioCore } from "../audio/core.ts";
import { CalendarClient } from "../calendar/client.ts";
import type { Config } from "../config.ts";
import { createScreening } from "../assistant/screening.ts";
import { instructionVars } from "../assistant/core.ts";
import { areaCodeInfo, localTime, normalizeNanp } from "../lookup/area-code.ts";
import { createMemory, memoryOptions } from "../memory/index.ts";
import { jsonLogger, shortCallId, type Logger } from "../security/redact.ts";
import { CallSession } from "../session/call.ts";
import { TelephonyCodec } from "../telnyx/codec.ts";
import { fill, loadTemplates, pickRandom, renderInstructions, templateSearchDirs } from "../templates/index.ts";
import { buildTools } from "../tools/index.ts";
import type { TransportSession } from "../transport/types.ts";
import { OpenAICompatibleVoice } from "../voice/openai-compatible.ts";

const greetingCaches = new WeakMap<Config, Map<string, Promise<{ pcm: Int16Array; sampleRate: number }>>>();
const workerResources = new WeakMap<Config, ReturnType<typeof createResources>>();

function createResources(cfg: Config) {
  return {
    templates: loadTemplates(templateSearchDirs(cfg.templates.dirs)),
    memory: createMemory(cfg),
    calendar: cfg.calendar ? new CalendarClient(cfg.calendar) : undefined,
    voice: new OpenAICompatibleVoice({ listening: cfg.stt, speech: cfg.tts }),
  };
}

function cachedGreeting(cfg: Config, voice: OpenAICompatibleVoice, greeting: string, speaker: string) {
  let cache = greetingCaches.get(cfg);
  if (!cache) greetingCaches.set(cfg, cache = new Map());
  const key = JSON.stringify([speaker, greeting]);
  const cached = cache.get(key);
  if (cached) return cached;
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  const entries = cache;
  const pending = voice.synthesizePcm(greeting, undefined, speaker).then(audio => {
    if (!audio.pcm.length) throw new Error("Greeting TTS returned no audio");
    if (audio.pcm.byteLength > 512 * 1024 && entries.get(key) === pending) entries.delete(key);
    return audio;
  }).catch(error => {
    if (entries.get(key) === pending) entries.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

export async function startVoiceMoqSession(opts: {
  cfg: Config;
  transport: TransportSession;
  templateId?: string;
  log?: Logger;
  onEnded?: () => void;
  transcriptInput?: boolean;
  framework?: AssistantFramework;
}): Promise<CallSession> {
  const cfg = opts.cfg;
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: false });
  let resources = workerResources.get(cfg);
  if (!resources) workerResources.set(cfg, resources = createResources(cfg));
  const { templates, memory, calendar, voice } = resources;
  const to = opts.transport.meta.to;
  const id = opts.templateId || (to && cfg.templates.numberBindings.get(to)) || cfg.templates.defaultId;
  const t = templates.get(id);
  if (!t) throw new Error(`unknown template ${id}`);
  const core = await loadAudioCore();
  const codec = new TelephonyCodec(core, cfg.telnyx.encoding, cfg.telnyx.sampleRate, cfg.telnyx.l16BigEndian);
  const caller = opts.transport.meta.from
    ? normalizeNanp(opts.transport.meta.from) ?? (/^\+\d{6,15}$/.test(opts.transport.meta.from) ? opts.transport.meta.from : undefined)
    : undefined;
  const thread = `call_${crypto.randomUUID()}`;
  const voiceName = pickRandom(t.voices) ?? cfg.tts.voice;
  const agentName = t.agentName ?? pickRandom(["Alex", "Sam", "Jordan", "Taylor", "Casey"])!;
  const area = caller ? areaCodeInfo(caller) : undefined;
  const ctxLines = [
    area ? `Caller's area code is in ${area.regionName}${area.city ? ` (${area.city})` : ""}; their local time is about ${localTime(area.timeZone)} (${area.timeZone}).` : "Caller's location is unknown.",
    `Owner's time zone: ${t.businessTimeZone}. It is ${localTime(t.businessTimeZone)} there.`,
  ];
  const vars = instructionVars({ agentName, ownerName: t.ownerName, ownerShort: t.ownerShort, maxTurnWords: t.maxTurnWords });
  if (cfg.agent.bookingPageSpoken) vars.bookingPageSpoken = cfg.agent.bookingPageSpoken;
  let session: CallSession | undefined;
  const screening = createScreening(cfg.callerNameBlacklist);
  const { tools, completeConfirmation, preferredTool } = buildTools(
    {
      template: t,
      callerE164: caller,
      callerKey: thread,
      log: (message, fields) => log("warn", message, { call: shortCallId(opts.transport.meta.callId), ...fields }),
      calendar,
      notes: cfg.notes,
      feeder: cfg.feeder,
      profile: async () => ctxLines.join("\n"),
      endCall: () => session?.requestHangup(),
      readBookingProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
      readFeederProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
      readMessageProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
      screening,
    },
    cfg.allowedTools,
  );
  const instructions = renderInstructions(t, vars, ctxLines.join("\n"));
  const nativePipecat = cfg.frameworks?.pipecatAgent;
  const sharedHistoryLimit = nativePipecat ? t.memory.lastMessages : undefined;
  if (opts.framework === "pipecat" && !nativePipecat) throw new Error("Native Pipecat requires an agent worker");
  const agent = opts.framework === "pipecat" && nativePipecat
    ? createPipecatTurnAgent(nativePipecat, instructions, tools)
    : createCallAgent({ cfg, name: agentName, instructions, tools, memory: sharedHistoryLimit ? undefined : memory });
  const greeting = fill(t.greeting, { ...vars, callerFirstNameComma: "," });
  // Templates may include a caller-name placeholder. Cache only greetings with no caller data.
  const greetingAudio = t.greeting.includes("callerFirstName") ? undefined : () => cachedGreeting(cfg, voice, greeting, voiceName);
  session = new CallSession({
    cfg,
    core,
    codec,
    agent,
    sharedHistoryLimit,
    voice,
    completeConfirmation,
    preferredTool,
    memory: { thread, resource: thread, options: memoryOptions(t.memory, cfg) },
    providerOptions: llmProviderOptions(cfg),
    screening,
    speaker: voiceName,
    greeting,
    greetingAudio,
    closing: fill(t.closing, vars),
    maxCallSeconds: Math.min(t.maxCallSeconds, cfg.security.maxCallSeconds),
    maxTurnWords: t.maxTurnWords,
    naturalConversation: t.naturalConversation,
    hangup: () => {
      void opts.transport.sendHangup("assistant_hangup").catch(() => {}).finally(() => {
        session?.end();
        opts.onEnded?.();
      });
    },
    log: (level, msg, fields) => log(level, msg, { call: shortCallId(opts.transport.meta.callId), ...fields }),
    onTurn: (timing) => log("info", "turn latency", { call: shortCallId(opts.transport.meta.callId), ...timing }),
    tap: {
      agent: (pcm) => {
        void opts.transport.sendAudio({ pcm16: pcm, sampleRate: codec.sampleRate, timestampMs: Date.now() }).catch(() => {
          session?.end();
          opts.onEnded?.();
        });
      },
    },
  });

  if (!opts.transcriptInput) {
    opts.transport.onAudio((frame) => session?.onPcm16(frame.pcm16));
    opts.transport.onEnded(() => {
      session?.end();
      opts.onEnded?.();
    });
  }
  session.start();
  return session;
}
