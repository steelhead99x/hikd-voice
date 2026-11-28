#!/usr/bin/env python3
"""Loopback-only speech endpoints for a local demo with PocketSphinx and eSpeak NG."""
import argparse
import io
import json
import subprocess
import wave
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from pocketsphinx import Decoder

MAX_BODY = 2 * 1024 * 1024


class SpeechHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BODY:
                self.send_error(413)
                return
            body = self.rfile.read(length)
            if self.path == "/v1/audio/transcriptions":
                self.transcribe(body)
            elif self.path == "/v1/audio/speech":
                self.speak(body)
            else:
                self.send_error(404)
        except (ValueError, EOFError, wave.Error, subprocess.SubprocessError):
            self.send_error(400, "Invalid speech request")

    def transcribe(self, body):
        content_type = self.headers["Content-Type"]
        form = BytesParser(policy=policy.default).parsebytes(
            ("Content-Type: " + content_type + "\r\n\r\n").encode() + body
        )
        audio = next((p.get_payload(decode=True) for p in form.iter_parts()
                      if p.get_param("name", header="Content-Disposition") == "file"), None)
        if audio is None:
            raise ValueError("audio required")
        with wave.open(io.BytesIO(audio)) as wav:
            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 16000):
                raise ValueError("expected mono PCM16 at 16 kHz")
            samples = wav.readframes(wav.getnframes())
        decoder = Decoder(samprate=16000)
        decoder.start_utt()
        decoder.process_raw(samples, full_utt=True)
        decoder.end_utt()
        hypothesis = decoder.hyp()
        self.respond("application/json", json.dumps({"text": hypothesis.hypstr if hypothesis else ""}).encode())

    def speak(self, body):
        request = json.loads(body)
        text = request.get("input")
        if not isinstance(text, str) or not 0 < len(text) <= 1000:
            raise ValueError("invalid text")
        wav = subprocess.run(
            ["espeak-ng", "--stdout", "-v", "en-us", "--stdin"],
            input=text.encode(), stdout=subprocess.PIPE, check=True, timeout=10,
        ).stdout
        fmt = request.get("response_format", "wav")
        if fmt not in ("wav", "pcm"):
            raise ValueError("invalid audio format")
        data = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ar", "16000",
             "-ac", "1", "-f", "s16le" if fmt == "pcm" else "wav", "pipe:1"],
            input=wav, stdout=subprocess.PIPE, check=True, timeout=10,
        ).stdout
        self.respond("audio/pcm" if fmt == "pcm" else "audio/wav", data)

    def respond(self, content_type, data):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=44178)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), SpeechHandler) as server:
        server.serve_forever()
