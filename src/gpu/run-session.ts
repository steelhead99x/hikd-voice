/**
 * Start a Mastra (@mastra/core Agent + tools) call session on a MoQ transport.
 * Audio is already decrypted by the transport.
 */
import { createCallAgent, llmProviderOptions } from "../agent/index.ts";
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

export async function startMastraMoqSession(opts: {
  cfg: Config;
  transport: TransportSession;
  templateId?: string;
  log?: Logger;
}): Promise<CallSession> {
  const cfg = opts.cfg;
  const log = opts.log ?? jsonLogger({ level: cfg.logLevel, logTranscripts: false });
  const templates = loadTemplates(templateSearchDirs(cfg.templates.dirs));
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
  let session: CallSession | undefined;
  const calendar = cfg.calendar ? new CalendarClient({ ...cfg.calendar }) : undefined;
  const { tools, completeConfirmation, preferredTool } = buildTools(
    {
      template: t,
      callerE164: caller,
      callerKey: thread,
      log: (message, fields) => log("warn", message, { call: shortCallId(opts.transport.meta.callId), ...fields }),
      calendar,
      notes: cfg.notes,
      profile: async () => ctxLines.join("\n"),
      endCall: () => session?.requestHangup(),
      readBookingProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
      readFeederProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
      readMessageProposal: (turn, text, onPlayed) => session?.queueConfirmationReadback(turn, text, onPlayed),
      screening: createScreening(cfg.callerNameBlacklist),
    },
    cfg.allowedTools,
  );
  const memory = createMemory(cfg);
  const agent = createCallAgent({ cfg, name: agentName, instructions: renderInstructions(t, vars, ctxLines.join("\n")), tools, memory });
  const voice = new OpenAICompatibleVoice({ listening: { ...cfg.stt, language: cfg.stt.language }, speech: { ...cfg.tts, voice: voiceName } });
  session = new CallSession({
    cfg,
    core,
    codec,
    agent,
    voice,
    completeConfirmation,
    preferredTool,
    memory: { thread, resource: thread, options: memoryOptions(t.memory, cfg) },
    providerOptions: llmProviderOptions(cfg),
    speaker: voiceName,
    greeting: fill(t.greeting, { ...vars, callerFirstNameComma: "," }),
    closing: fill(t.closing, vars),
    maxCallSeconds: Math.min(t.maxCallSeconds, cfg.security.maxCallSeconds),
    maxTurnWords: t.maxTurnWords,
    send: () => {},
    hangup: () => {
      void opts.transport.sendHangup("assistant_hangup");
    },
    log: (level, msg, fields) => log(level, msg, { call: shortCallId(opts.transport.meta.callId), ...fields }),
    onTurn: () => {},
    tap: {
      agent: (pcm) => {
        void opts.transport.sendAudio({ pcm16: pcm, sampleRate: codec.sampleRate, timestampMs: Date.now() });
      },
    },
  });

  opts.transport.onAudio((frame) => session?.onPcm16(frame.pcm16));
  opts.transport.onEnded(() => session?.end());
  session.start();
  return session;
}
