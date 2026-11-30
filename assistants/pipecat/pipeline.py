"""
Pipecat assistant (A) for 661 Meeting Watch and 747 Night Operator.

This is a documented runner, not a live deploy. It must stay behavior-identical
to the Mastra hikd-voice assistant (B): same calendar URLs, same tools, same
shielding, name-first greeting, and the env-only caller-name blacklist.

Export the shared core first:

    npx tsx scripts/export-assistant-core.ts > assistants/pipecat/core-manifest.json

Wire that manifest into a Pipecat LLM context and call the same HTTPS booking
and notes endpoints. Do not change Telnyx routing from this file.
"""
from __future__ import annotations

import json
from pathlib import Path

from screening import BLACKLIST_DEFLECTION, is_blacklisted_name, parse_name_blacklist_text


def load_manifest(path: Path | None = None) -> dict:
    manifest_path = path or Path(__file__).with_name("core-manifest.json")
    return json.loads(manifest_path.read_text())


def persona_for_number(manifest: dict, e164: str) -> dict:
    for persona in manifest["personas"]:
        if persona["e164"] == e164:
            return persona
    raise KeyError(e164)


def screen_caller(name: str, blacklist_text: str) -> dict:
    blacklist = parse_name_blacklist_text(blacklist_text)
    blocked = is_blacklisted_name(name, blacklist)
    return {
        "nameCollected": bool(name.strip()),
        "blacklisted": blocked,
        "deflection": BLACKLIST_DEFLECTION if blocked else None,
        "maySpeakOwnerName": bool(name.strip()) and not blocked,
        "mayBook": bool(name.strip()) and not blocked,
    }


if __name__ == "__main__":
    print("Pipecat assistant uses the shared core. Export core-manifest.json and keep screening.py in lockstep with src/assistant/screening.ts.")
