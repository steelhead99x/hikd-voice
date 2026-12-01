# Speech recognition for caller names and callback numbers

November 30, 2026. The benchmark uses fictional callers and reserved 555-01xx numbers. Twelve eSpeak and twelve Kokoro clips cover six introductions with a callback, three names alone and three numbers alone per voice suite. Seven eSpeak clips add seeded pink noise and telephone band filtering. The nine separate Kokoro correction clips use either spoken letters or “A as in apple” cues. Every clip passes through the repository’s 8 kHz PCMU codec and is resampled to 16 kHz for transcription.

| Recognizer | Host and runtime | Clips completed | Exact names | Exact numbers | Median transcription |
| --- | --- | ---: | ---: | ---: | ---: |
| NVIDIA Parakeet TDT 0.6B v3 | gaming-001 CUDA ONNX service | 24/24 | 7/18 | 17/18 | 119 ms |
| Faster Whisper large-v3-turbo | Alienware CPU, CTranslate2 int8, four threads | 24/24 | 7/18 | 17/18 | 7.01 s |
| Faster Whisper large-v3-turbo | Alienware CUDA service | 0/12 | — | — | — |
| Qwen3-ASR-1.7B | gaming-002 RTX 5070, vLLM 0.34.0 BF16 | 24/24 | 8/18 | 18/18 | 377 ms |

The CUDA Whisper service returned out-of-memory errors on the 12 eSpeak clips. On the clean Kokoro subset Parakeet, CPU Whisper and Qwen scored 6/9, 6/9 and 5/9 exact names. On the eSpeak subset they scored 1/9, 1/9 and 3/9. API latency includes request and response time. The CPU Whisper run measured direct inference. Runs were sequential on different hardware, and they do not measure full-call latency or real callers.

| Explicit spelling corrections | Exact letter sequences | Median transcription |
| --- | ---: | ---: |
| Parakeet, unprompted | 7/9 | 152 ms |
| Qwen, unprompted | 8/9 | 351 ms |
| Qwen, generic transcription prompt | 8/9 | 340 ms |

Parakeet dropped the first letter of “N G U Y E N” and produced “I as in Alpha.” Qwen captured both correctly and instead returned “R as in Adam.” Qwen's generic prompt also left the contact scores at 8/18 names and 18/18 numbers. On the six clips that pronounce the name before spelling it, the correct name appeared in 4/6 unprompted Qwen transcripts and 6/6 with an oracle name hint. A deliberately wrong hint appeared in 5/6. Use a caller’s explicit spelling and a focused readback when the letters and cues disagree. Applying an unconfirmed name as a hotword can reinforce a recognition error.

The shared name correction parser processed the same transcripts with an earlier synthetic name for context. It recovered the 7 complete Parakeet spellings and 8 complete Qwen spellings. It requested targeted clarification for the remaining 2 Parakeet outputs and 1 Qwen output.

## NVIDIA streaming follow-up

On gaming-002, Nemotron Speech Streaming English 0.6B ran in BF16 on one RTX 5070 with Transformers 5.22.2 and PyTorch 2.14. The same 33 fixtures used the native streaming decoder and a final zero-padding flush. An initial run without the flush lost final letters in names such as Jared and Zoey. [NVIDIA model and streaming options](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b)

| Streaming setting | Nonempty transcripts | Exact names | Exact numbers | Exact spellings | Median finalization compute |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 160 ms | 32/33 | 6/18 | 17/18 | 4/9 | 53 ms |
| 560 ms | 33/33 | 7/18 | 14/18 | 4/9 | 61 ms |

Finalization compute measures the last real chunk through the zero-padding flush. Three small warm, paced samples finished 55–64 ms after audio ended. The first cold sample took 320 ms. These measurements cover the decoder. Call-level timing also includes the decision to end the turn, speech synthesis, relay transit and playout. Nemotron produced fewer exact contact fields than the live Parakeet path.

Further local streaming candidates include NVIDIA Nemotron 3.5 ASR Streaming 0.6B, which offers more languages and a 320 ms setting, and Voxtral Mini Realtime 4B, which can run behind vLLM’s realtime endpoint. Compare them on accent and noise variants, with pauses inside spelled names and numbers. Record exact contact accuracy and the time from the final phone packet to first audible reply. [NVIDIA model card](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b) · [vLLM realtime model support](https://docs.vllm.ai/en/stable/models/supported_models/)

## Reproduce

Install the repository's Node dependencies and make `espeak-ng` and `ffmpeg` available. Generate the first suite and run it against an existing local OpenAI-compatible recognizer. The URL is the API root, including `/v1`. Set `ASR_BENCH_API_KEY` if the local endpoint requires a bearer token.

```sh
python3 scripts/generate-asr-contact-fixtures.py /tmp/asr-espeak
node --import tsx scripts/bench-asr-contacts.ts \
  --fixtures /tmp/asr-espeak --base-url http://127.0.0.1:8000/v1 \
  --model YOUR_SERVED_MODEL_ID > /tmp/asr-espeak.jsonl
```

For the Kokoro sets, install `kokoro-onnx`, `onnxruntime` and `soundfile` in a Python environment. Provide a local [Kokoro ONNX checkpoint](https://huggingface.co/speaches-ai/Kokoro-82M-v1.0-ONNX) directory with `model.onnx` and `voices.bin`.

```sh
python3 scripts/generate-asr-contact-fixtures.py /tmp/asr-kokoro \
  --suite kokoro --kokoro-model "$KOKORO_MODEL_DIR"
python3 scripts/generate-asr-contact-fixtures.py /tmp/asr-spelling \
  --suite spelling --kokoro-model "$KOKORO_MODEL_DIR"
```

Rerun the same Node command with each fixture directory. Use repeatable `--mode unprompted --mode generic` options for the prompt comparison. On the spelling suite, `--mode hint` and `--mode decoy` use the correct and deliberately wrong word in the prompt for diagnostic runs. Each JSONL row includes the transcript and any applicable exact-match checks. The summary goes to stderr and excludes the first row for each mode, marked `scored: false`. Name matching ignores case and punctuation. Number matching accepts digits or number words, including “o” and “oh” within a numeric sequence. The spelling score checks the literal letter sequence. Compare unprompted runs first because caches can be warmer on later modes.

For the Qwen run, vLLM served `Qwen/Qwen3-ASR-1.7B` with eager execution, Triton attention, a 4,096-token model and batch limit, four maximum sequences and a 0.70 GPU memory limit. Install the runtime's audio dependencies and verify that it accepts a WAV upload before running the suite. The measured vLLM setup used SoundFile to decode WAV.
