# hi-kd production overlay

Private-style overlay that sets the spoken name to KD and prefers the local Clara stand-in voice (`af_heart`). Calendar URLs and number bindings stay in environment variables, not in these files.

Point the service at this directory:

```
TEMPLATE_DIRS=./overlays/hikd
```

Documented production bindings (set in `NUMBER_TEMPLATES`, do not commit secrets):

```
NUMBER_TEMPLATES=+16285611999=ranch-desk,+12138741086=job-assistant,+16615420572=meeting-watch,+17472917012=night-operator
```

`ranch-desk` is an alias of the built-in `moq-pro` template (Ranch Desk).

Set the UC calendar this overlay is meant to use:

```
CALENDAR_SLOTS_URL=https://uc.hikd.ai/webhooks/telnyx/assistant/slots
CALENDAR_BOOK_URL=https://uc.hikd.ai/webhooks/telnyx/assistant/book
CALENDAR_AUTH_HEADER=
CALENDAR_AUTH_VALUE=
```

Auth headers stay in the environment. See `docs/reference/production-lines.md`.
