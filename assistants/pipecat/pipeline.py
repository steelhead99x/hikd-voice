#!/usr/bin/env python3
"""
Live Pipecat assistant (A) for 661 and 747.

Transport: local WebSocket (JSON {type, pcm, sampleRate}) from src/gpu/pipecat-bridge.ts,
which is already on the decrypted side of the MoQ track. Screening and booking stay
in lockstep with src/assistant/screening.ts and the uc.hikd.ai calendar URLs in
core-manifest.json.

  PIPECAT_ECHO=1      # tests: echo audio, apply screening on text frames
  PIPECAT_PORT=7860
  CALLER_NAME_BLACKLIST=  # env only, never from the repo
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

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


async def handle(ws, state: ScreeningState, echo: bool):
    async for raw in ws:
        if isinstance(raw, bytes):
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        typ = msg.get("type")
        if typ == "audio" and echo:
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
        await handle(ws, ScreeningState(blacklist), echo)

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
