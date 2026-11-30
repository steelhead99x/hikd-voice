# Four-role verification · November 29, 2026

The carrier emulator signed a separate call for each template and sent synthetic
8 kHz PCMU audio over the media socket. The phone service sent 16 kHz audio to
Parakeet. Kokoro synthesized service replies and the Night Operator reply from
Nemotron. A separate Parakeet pass transcribed the returned PCM. Each call
covered one role-specific request.

The initial Job Assistant run timed out when Nemotron repeated serialized tool
directives on a request with no calendar backend. Ranch Desk asked for extra
feeder details despite the unavailable backend. Meeting Watch's initial reply
included model narration about memory. The fixes give clear fallback replies
for unavailable calendar and feeder requests and bound generated speech,
including filtering serialized tool directives and the observed memory
narration. Meeting Watch now handles an explicit first-turn meeting-join
problem with a short intake prompt.

The local suite includes 53 passing tests. The signed audio runs cover routing,
barge-in, transcription, and audible reply. Separate workflow tests exercise
the confirmation readbacks and receiver contract with synthetic data.

| Role | Local workflow exercised | Live dependency |
| --- | --- | --- |
| Job Assistant | Offered calendar slots, confirmed booking and the competing-slot conflict | Disposable calendar and carrier routing |
| Ranch Desk | Yard-status allowlist, one feeding, recurring schedule and cancellation | Device simulator or commissioned feeder and carrier routing |
| Night Operator | Urgent note submission, idempotency key and dropped acknowledgment | Inbox delivery and carrier routing |
| Meeting Watch | Confirmed meeting-support note and callback intake | Inbox delivery, authenticated meeting join and carrier routing |

The previously verified MoQ Pro session ran a standalone Pipecat bot with local
models. Per-role PTSN and live carrier routes still require integration.

## Returned audio

| Role | First audio after estimated end of speech | Independent transcription |
| --- | ---: | --- |
| Job Assistant | 2,480 ms | The calendar is unavailable right now. Would you like to live a message? |
| Ranch Desk | 2,201 ms | The feeder is unavailable right now. Would you like to live a message? |
| Night Operator | 2,683 ms | I understand this is urgent. I can help you leave a message. Please provide your name, callback number, and a reason for the call. |
| Meeting Watch | 2,579 ms | I can take a message about the meeting. What is the meeting name and your callback number? |

The independent transcription rendered “leave” as “live” on two replies.
