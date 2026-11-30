# Call recording email

Set the recording spool and mail settings on the voice worker that handles audio. The Telnyx-only service and both shared-core GPU workers use the same recorder. The standalone Python inference mode needs to switch to the shared core before it can use recording delivery.

The assistant asks permission to record and email the audio before saving any samples. A clear agreement starts both audio tracks. A decline or an unclear answer leaves the call unrecorded. A caller can say “stop recording” at any point. The permitted portion is emailed as a stereo Opus attachment. Caller audio is on the left and assistant audio is on the right.

## Runtime settings

- `RECORDING_SPOOL_DIR` is a private persistent directory on the voice host.
- `RECORDING_EMAIL_FROM` and `RECORDING_EMAIL_TO` select one sender and one recipient. They are set by deployment, never by the caller.
- Install FFmpeg with the `libopus` encoder. Set `RECORDING_FFMPEG_PATH` if the executable is outside the service's PATH.
- For Cloudflare Email Sending REST, set `RECORDING_CF_ACCOUNT_ID` and `RECORDING_CF_API_TOKEN_FILE` with a sending-only token.
- For the fixed-address Worker, set `RECORDING_MAILER_URL` and `RECORDING_MAILER_TOKEN_FILE`. Deploy `deploy/recording-mailer/worker.js` with a `send_email` binding called `RECORDING_EMAIL` restricted to the delivery address. Set `SENDER`, `RECIPIENT` and `AUTH_SHA256`. The last value is the SHA-256 hex digest of a 32-byte base64url token generated on the voice host. Store the token in a file readable only by the voice service.

Keep the maximum call duration at 900 seconds or lower with email attachments. The service encodes both channels into one Ogg Opus file. If encoding fails, the call stays in the private outbox for retry.

## Delivery status

The outbox keeps completed WAVs private until the mail service accepts them. A throttle returns the job to the queue. A rejected or uncertain send leaves the audio in the outbox with its delivery status. A sender crash during a send may leave a `.sending` file. Check the mail logs for its recording ID before retrying so a timeout does not produce a duplicate copy. Completed recordings finish spooling on graceful shutdown. An abrupt process loss can lose the current recording before it has reached the completed-call outbox.
