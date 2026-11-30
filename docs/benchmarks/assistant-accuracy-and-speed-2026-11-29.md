# Assistant accuracy and reply speed on gaming-001

November 29, 2026. Local Qwen3 4B Instruct 2507 on GPU 1, speech recognition and synthesis on GPU 0. Existing model services stayed running. All input audio and tool records in this benchmark were synthetic.

## Spoken results

Each call had to play a name-first greeting, acknowledge Alex, defer a private recruiter question, describe the owner’s configured public work, and answer a capabilities question. After each timing window, the scoring pass transcribed actual outbound audio. The test ran one and four simultaneous calls per assistant, with both assistants active in each group.

| Assistant | Passed calls | Checks passed | Name reply, four calls | Private reply, four calls | Public work, four calls | Model capabilities, four calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Mastra | 5/5 | 25/25 | 508 ms | 404 ms | 504 ms | 496 ms |
| Python speech frontend with shared core | 5/5 | 25/25 | 518 ms | 431 ms | 575 ms | 494 ms |

Values are medians from end of caller speech to first audible reply. The new name-only acknowledgment uses the name already detected by the input rules. The prior Mastra name-reply median on the same box was 949 ms at four calls per assistant. The new time is 46% lower in this comparison. An earlier run of the expanded suite took 3.45 s median for the broad Mastra capabilities reply. The compact read-only prompt took 0.50 s median. The capabilities check still invokes the language model. Caller requests which could use tools retain the full context and normal turn budget.

The public-work prompt was a new spoken case. Before the fix, zero of ten calls delivered the requested public description. The candidate passes it using the configured public text after name collection. Recruiter privacy remains separate. These are sampled scenario results rather than a general accuracy estimate.

## Text results

The Qwen3 4B baseline at `7a4a0e9` passed 9/15 of the original cases and 9/15 of the alternate wording. The candidate passed 15/15 on each. End-to-end per-turn p95 was 375 ms on the original prompts and 370 ms on the alternate wording. The evaluator distinguishes an uncertain delivery from a claim that a message was sent.

## Tool writes

Calendar and callback tests use disposable receivers. The tests check exact booking and callback fields, a distinct idempotency key per operation, silence of the receivers before the caller confirms, and the spoken outcome after the response. The Python frontend uses the same checked Node tool path when `PIPECAT_SHARED_CORE=true`.

The production calendar returned 24 available slots. The nine on the public booking page each matched the assistant API's slot ID and Unix start time. A request for a nonexistent slot returned 409. Successful bookings were exercised with a disposable receiver. Production note delivery and long-history embedding still need independent checks. The benchmark host had no production embedder configured.

A controlled Telnyx call to the Job Assistant on 213 heard the revised name-first greeting, introduced the synthetic caller and asked for the next available meeting time. The assistant spoke the first two complete openings, Monday November 30 at 7:45 a.m. and 8:15 a.m. Pacific. First reply audio arrived 875 ms after the lookup fixture ended. The capture window truncated the third option. Recording was disabled, and the call did not reserve a slot.

[Earlier mixed relay and direct benchmarks](shared-gpu-voice-2026-11-29.md)
