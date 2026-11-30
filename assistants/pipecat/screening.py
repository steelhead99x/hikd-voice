"""Caller-name screening for the Pipecat assistant. Keep in lockstep with src/assistant/screening.ts."""
from __future__ import annotations
import re
import unicodedata

BLACKLIST_DEFLECTION = (
    "Thanks, I have that. I can take a message for the office. What should I pass along?"
)

def normalize_caller_name(name: str) -> str:
    text = unicodedata.normalize("NFKC", name).lower()
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()

def parse_name_blacklist_text(text: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for part in re.split(r"[,;\n]", text):
        n = normalize_caller_name(part)
        if not n or n in seen:
            continue
        seen.add(n)
        out.append(n)
    return out

def is_blacklisted_name(name: str, blacklist: list[str]) -> bool:
    n = normalize_caller_name(name)
    if not n or not blacklist:
        return False
    tokens = n.split(" ")
    for entry in blacklist:
        if n == entry:
            return True
        if " " not in entry and entry in tokens:
            return True
    return False
