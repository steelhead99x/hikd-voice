#!/usr/bin/env python3
"""
Live Pipecat assistant (A) for 661 and 747.

Transport: local WebSocket (JSON {type, pcm, sampleRate}) from src/gpu/pipecat-bridge.ts,
which is already on the decrypted side of the MoQ track. Screening and booking stay
in lockstep with src/assistant/screening.ts and the uc.hikd.ai calendar URLs in
core-manifest.json.

  PIPECAT_ECHO=1      # tests: echo audio, apply screening on text frames
  PIPECAT_ECHO=0      # real STT/LLM/TTS against OpenAI-compatible loopback endpoints
  PIPECAT_PORT=7860
  CALLER_NAME_BLACKLIST=  # env only, never from the repo
"""
from __future__ import annotations

import asyncio
import audioop
import base64
import io
import json
import os
import re
import struct
import sys
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path
from websockets.exceptions import ConnectionClosed

try:
    from websockets.asyncio.server import serve
except ImportError:  # websockets<13
    from websockets.server import serve  # type: ignore

from screening import BLACKLIST_DEFLECTION, is_blacklisted_name, parse_name_blacklist_text

try:
    from pipecat.frames.frames import AudioRawFrame, EndFrame, TextFrame
    from pipecat.pipeline.pipeline import Pipeline
    from pipecat.pipeline.task import PipelineTask
    from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

    PIPECAT_AVAILABLE = True
except ImportError:
    PIPECAT_AVAILABLE = False
    AudioRawFrame = TextFrame = EndFrame = FrameProcessor = object  # type: ignore


def load_blacklist() -> list[str]:
    chunks: list[str] = []
    env = os.environ.get("CALLER_NAME_BLACKLIST", "")
    if env.strip():
        chunks.append(env)
    path = os.environ.get("CALLER_NAME_BLACKLIST_FILE", "")
    if path:
        chunks.append(Path(path).read_text())
    return parse_name_blacklist_text("\n".join(chunks))


def load_manifest() -> dict:
    path = Path(__file__).with_name("core-manifest.json")
    if not path.exists():
        return {"calendar": {}, "personas": []}
    return json.loads(path.read_text())


def persona_for(manifest: dict, to: str | None) -> dict:
    personas = manifest.get("personas") or []
    if to:
        for p in personas:
            if p.get("e164") == to:
                return p
    return personas[0] if personas else {
        "greeting": "Hi, this is the assistant on this line. May I have your name?",
        "instructions": "Get the caller's name first. Do not say KD or Kyle until you have it.",
    }


def log_event(**fields: object) -> None:
    print(json.dumps(fields, default=str), flush=True)


class ScreeningState:
    def __init__(self, blacklist: list[str]):
        self.blacklist = blacklist
        self.name = ""
        self.blacklisted = False

    def record(self, name: str) -> dict:
        self.name = name.strip()
        self.blacklisted = is_blacklisted_name(self.name, self.blacklist) if self.name else False
        return {
            "nameCollected": bool(self.name),
            "blacklisted": self.blacklisted,
            "deflection": BLACKLIST_DEFLECTION if self.blacklisted else None,
            "maySpeakOwnerName": bool(self.name) and not self.blacklisted,
            "mayBook": bool(self.name) and not self.blacklisted,
        }


if PIPECAT_AVAILABLE:

    class ScreeningProcessor(FrameProcessor):
        def __init__(self, state: ScreeningState):
            super().__init__()
            self.state = state

        async def process_frame(self, frame, direction: FrameDirection):  # type: ignore[override]
            await super().process_frame(frame, direction)
            if isinstance(frame, TextFrame) and frame.text.startswith("name:"):
                result = self.state.record(frame.text.split(":", 1)[1])
                await self.push_frame(TextFrame(json.dumps(result)), direction)
                return
            if self.state.blacklisted and isinstance(frame, TextFrame):
                await self.push_frame(TextFrame(BLACKLIST_DEFLECTION), direction)
                return
            await self.push_frame(frame, direction)


def _b64_pcm(pcm: bytes) -> str:
    return base64.b64encode(pcm).decode("ascii")


def _pcm_b64(b64: str) -> bytes:
    return base64.b64decode(b64)


def _resample(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    if src_rate == dst_rate or not pcm:
        return pcm
    converted, _ = audioop.ratecv(pcm, 2, 1, src_rate, dst_rate, None)
    return converted


def _wav_bytes(pcm: bytes, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm)
    return buf.getvalue()


def _rms(pcm: bytes) -> float:
    if len(pcm) < 2:
        return 0.0
    return float(audioop.rms(pcm, 2))


def _http_json(url: str, payload: dict, api_key: str | None, timeout: float = 30.0, stream: bool = False):
    data = json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("content-type", "application/json")
    if api_key:
        req.add_header("authorization", f"Bearer {api_key}")
    return urllib.request.urlopen(req, timeout=timeout)


def transcribe(pcm: bytes, sample_rate: int) -> str:
    base = os.environ.get("STT_BASE_URL", "http://127.0.0.1:8710/v1").rstrip("/")
    model = os.environ.get("STT_MODEL", "whisper-1")
    key = os.environ.get("STT_API_KEY") or None
    wav = _wav_bytes(_resample(pcm, sample_rate, 16000), 16000)
    boundary = "----hikdPipecat"
    body = (
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n"
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n"
        f"Content-Type: audio/wav\r\n\r\n"
    ).encode() + wav + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(f"{base}/audio/transcriptions", data=body, method="POST")
    req.add_header("content-type", f"multipart/form-data; boundary={boundary}")
    if key:
        req.add_header("authorization", f"Bearer {key}")
    with urllib.request.urlopen(req, timeout=30) as res:
        out = json.loads(res.read().decode())
    return str(out.get("text") or "").strip()


def chat_reply(messages: list[dict]) -> str:
    base = os.environ.get("LLM_BASE_URL", "http://127.0.0.1:8080/v1").rstrip("/")
    model = os.environ.get("LLM_MODEL", "qwen3-4b-instruct-2507")
    key = os.environ.get("LLM_API_KEY") or "local"
    payload = {"model": model, "messages": messages, "temperature": 0.3, "max_tokens": 160, "stream": False}
    req = urllib.request.Request(f"{base}/chat/completions", data=json.dumps(payload).encode(), method="POST")
    req.add_header("content-type", "application/json")
    if key:
        req.add_header("authorization", f"Bearer {key}")
    with urllib.request.urlopen(req, timeout=60) as res:
        out = json.loads(res.read().decode())
    return str(out["choices"][0]["message"]["content"]).strip()


def synthesize(text: str) -> tuple[bytes, int]:
    base = os.environ.get("TTS_BASE_URL", "http://127.0.0.1:8711/v1").rstrip("/")
    model = os.environ.get("TTS_MODEL", "kokoro")
    voice = os.environ.get("TTS_VOICE", "af_heart")
    fmt = os.environ.get("TTS_FORMAT", "pcm")
    rate = int(os.environ.get("TTS_SAMPLE_RATE", "24000"))
    key = os.environ.get("TTS_API_KEY") or None
    payload = {"model": model, "input": text, "voice": voice, "response_format": fmt}
    req = urllib.request.Request(f"{base}/audio/speech", data=json.dumps(payload).encode(), method="POST")
    req.add_header("content-type", "application/json")
    if key:
        req.add_header("authorization", f"Bearer {key}")
    with urllib.request.urlopen(req, timeout=30) as res:
        raw = res.read()
        ctype = res.headers.get("content-type", "")
    if fmt == "pcm" and "json" not in ctype:
        return raw, rate
    if raw[:4] == b"RIFF":
        with wave.open(io.BytesIO(raw), "rb") as w:
            return w.readframes(w.getnframes()), w.getframerate()
    return raw, rate


def maybe_take_name(state: ScreeningState, text: str) -> None:
    if state.name or not text:
        return
    # First user turn after the greeting is usually the name if it is short.
    cleaned = text.strip().strip(".!?,")
    words = cleaned.split()
    if 1 <= len(words) <= 4 and not any(w.lower() in {"hi", "hello", "hey"} and len(words) == 1 for w in words):
        # "Hi, this is Sam" / "Sam" / "My name is Sam"
        lower = cleaned.lower()
        if lower.startswith("my name is "):
            cleaned = cleaned[11:]
        elif lower.startswith("this is "):
            cleaned = cleaned[8:]
        elif lower.startswith("i'm ") or lower.startswith("i am "):
            cleaned = cleaned.split(" ", 2)[-1] if lower.startswith("i am ") else cleaned[4:]
        if cleaned and not any(tok in lower for tok in ("looking", "interview", "meeting", "schedule", "kd", "kyle")):
            state.record(cleaned)


async def handle_echo(ws, state: ScreeningState):
    async for raw in ws:
        if isinstance(raw, bytes):
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        typ = msg.get("type")
        if typ == "audio":
            await ws.send(raw if isinstance(raw, str) else json.dumps(msg))
        elif typ == "text":
            text = str(msg.get("text") or "")
            if text.lower().startswith("name:"):
                result = state.record(text.split(":", 1)[1])
                await ws.send(json.dumps({"type": "text", "text": json.dumps(result)}))
            elif state.blacklisted:
                await ws.send(json.dumps({"type": "text", "text": BLACKLIST_DEFLECTION}))
            else:
                await ws.send(json.dumps({"type": "text", "text": text}))
        elif typ == "end":
            await ws.send(json.dumps({"type": "end"}))
            break


async def send_pcm(ws, pcm: bytes, sample_rate: int, out_rate: int):
    chunk = _resample(pcm, sample_rate, out_rate)
    # 20 ms frames
    frame = int(out_rate * 0.02) * 2
    if frame < 2:
        frame = len(chunk) or 2
    for i in range(0, len(chunk), frame):
        piece = chunk[i : i + frame]
        if piece:
            await ws.send(json.dumps({"type": "audio", "pcm": _b64_pcm(piece), "sampleRate": out_rate}))
            await asyncio.sleep(0)  # yield


greeting_audio: dict[str, asyncio.Task] = {}


async def synthesize_greeting(greeting: str) -> tuple[bytes, int]:
    pending = greeting_audio.get(greeting)
    if pending is None:
        if len(greeting_audio) >= 24:
            del greeting_audio[next(iter(greeting_audio))]
        pending = asyncio.create_task(asyncio.to_thread(synthesize, greeting))
        greeting_audio[greeting] = pending
    try:
        pcm, rate = await asyncio.shield(pending)
        if not pcm:
            raise ValueError("Greeting TTS returned no audio")
        if len(pcm) > 512 * 1024 and greeting_audio.get(greeting) is pending:
            del greeting_audio[greeting]
        return pcm, rate
    except Exception:
        if greeting_audio.get(greeting) is pending:
            del greeting_audio[greeting]
        raise


async def handle_live(ws, state: ScreeningState, manifest: dict):
    persona = persona_for(manifest, None)
    out_rate = 8000
    sample_rate = 8000
    buf = bytearray()
    voiced = False
    silence_ms = 0
    history: list[dict] = []
    greeted = False
    transcript_only = False
    last_voice_at = 0.0
    voice_run_ms = 0.0
    interrupt_sent = False
    audio_frames = 0
    privacy_rules = [(re.compile(rule["pattern"], re.IGNORECASE), rule["reply"])
                     for rule in manifest.get("recruiterPrivacy", [])]
    turn_end_ms = int(os.environ.get("TURN_END_SILENCE_MS", "260"))
    max_turn_ms = int(os.environ.get("TURN_MAX_UTTERANCE_MS", "15000"))
    barge_in_ms = 180
    energy = int(os.environ.get("PIPECAT_VAD_RMS", "250"))

    async def greet():
        nonlocal greeted, history
        if greeted:
            return
        greeting = persona.get("greeting") or "Hi, this is the assistant on this line. May I have your name?"
        instructions = persona.get("instructions") or ""
        history = [
            {"role": "system", "content": instructions},
            {"role": "assistant", "content": greeting},
        ]
        pcm, rate = await synthesize_greeting(greeting)
        await send_pcm(ws, pcm, rate, out_rate)
        greeted = True

    async def flush_turn():
        nonlocal buf, voiced, silence_ms, voice_run_ms, interrupt_sent
        if not buf:
            return
        pcm = bytes(buf)
        buf.clear()
        voiced = False
        silence_ms = 0
        voice_run_ms = 0
        interrupt_sent = False
        try:
            text = await asyncio.to_thread(transcribe, pcm, sample_rate)
        except Exception as exc:
            log_event(pipecat="stt_error", bytes=len(pcm), err=type(exc).__name__)
            return
        log_event(pipecat="stt", bytes=len(pcm), chars=len(text), empty=not bool(text))
        if not text:
            return
        if transcript_only:
            await ws.send(json.dumps({"type": "transcript", "text": text,
                                      "elapsedMs": round((time.monotonic() - last_voice_at) * 1000)}))
            return
        maybe_take_name(state, text)
        if state.blacklisted:
            reply = BLACKLIST_DEFLECTION
        else:
            try:
                turn = {"role": "user", "content": text}
                reply = next((reply for pattern, reply in privacy_rules if pattern.search(text)), None)
                if reply is None:
                    reply = await asyncio.to_thread(chat_reply, [*history, turn])
                history.extend((turn, {"role": "assistant", "content": reply}))
            except Exception as exc:
                log_event(pipecat="llm_error", err=type(exc).__name__)
                return
        try:
            pcm, rate = await asyncio.to_thread(synthesize, reply)
            await send_pcm(ws, pcm, rate, out_rate)
            log_event(pipecat="tts", chars=len(reply), pcm=len(pcm), rate=rate)
        except Exception as exc:
            log_event(pipecat="tts_error", err=type(exc).__name__)

    while True:
        try:
            raw = await asyncio.wait_for(ws.recv(), turn_end_ms / 1000.0 if voiced else None)
        except asyncio.TimeoutError:
            await flush_turn()
            continue
        except ConnectionClosed:
            break
        if isinstance(raw, bytes):
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        typ = msg.get("type")
        if typ == "start":
            persona = persona_for(manifest, msg.get("to"))
            if msg.get("sampleRate"):
                out_rate = int(msg["sampleRate"])
                sample_rate = out_rate
            log_event(pipecat="start", sampleRate=sample_rate, persona=persona.get("id") or persona.get("templateId") or persona.get("e164"))
            if msg.get("mode") == "transcript":
                transcript_only = True
                turn_end_ms = min(2000, max(80, int(msg.get("endSilenceMs", turn_end_ms))))
                barge_in_ms = min(1000, max(60, int(msg.get("bargeInMs", barge_in_ms))))
                greeted = True
                await ws.send(json.dumps({"type": "ready", "mode": "transcript"}))
                continue
            await greet()
            log_event(pipecat="greeted")
        elif typ == "audio":
            if not greeted:
                await greet()
            piece = _pcm_b64(str(msg.get("pcm") or ""))
            rate = int(msg.get("sampleRate") or sample_rate)
            if rate != sample_rate:
                piece = _resample(piece, rate, sample_rate)
            buf.extend(piece)
            audio_frames += 1
            dur_ms = 1000.0 * (len(piece) / 2) / max(sample_rate, 1)
            rms = _rms(piece)
            if rms >= energy:
                voice_run_ms += dur_ms
                voiced = voiced or not transcript_only or voice_run_ms >= 60
                silence_ms = 0
                last_voice_at = time.monotonic()
                if transcript_only and not interrupt_sent and voice_run_ms >= barge_in_ms:
                    await ws.send(json.dumps({"type": "speech_start"}))
                    interrupt_sent = True
            elif voiced:
                voice_run_ms = 0
                silence_ms += dur_ms
                if silence_ms >= turn_end_ms:
                    await flush_turn()
            else:
                voice_run_ms = 0
            if len(buf) >= sample_rate * 2 * max_turn_ms / 1000:
                if voiced:
                    await flush_turn()
                else:
                    del buf[:-int(sample_rate * 2 * 0.3)]
            if audio_frames in (1, 10, 50) or audio_frames % 200 == 0:
                log_event(pipecat="audio", frames=audio_frames, bytes=len(buf), rms=round(rms, 1), voiced=voiced, silenceMs=round(silence_ms, 1))
        elif typ == "end":
            log_event(pipecat="end", frames=audio_frames, buf=len(buf), voiced=voiced)
            await ws.send(json.dumps({"type": "end"}))
            break


async def main():
    host = os.environ.get("PIPECAT_HOST", "127.0.0.1")
    port = int(os.environ.get("PIPECAT_PORT", "7860"))
    echo = os.environ.get("PIPECAT_ECHO", "1") == "1"
    blacklist = load_blacklist()
    manifest = load_manifest()
    print(
        json.dumps(
            {
                "pipecat": "listening",
                "host": host,
                "port": port,
                "echo": echo,
                "pipecatAvailable": PIPECAT_AVAILABLE,
                "personas": [p.get("e164") for p in manifest.get("personas", [])],
            }
        ),
        flush=True,
    )

    async def handler(ws):
        if echo:
            await handle_echo(ws, ScreeningState(blacklist))
        else:
            await handle_live(ws, ScreeningState(blacklist), manifest)

    async with serve(handler, host, port) as server:
        sock = server.sockets[0] if getattr(server, "sockets", None) else None
        bound = sock.getsockname()[1] if sock else port
        print(json.dumps({"pipecat": "bound", "port": bound}), flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
