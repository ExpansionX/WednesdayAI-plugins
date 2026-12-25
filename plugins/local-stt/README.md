# Local speech-to-text

Transcribes dictation and voice notes on your own hardware with NVIDIA Parakeet TDT v3, instead
of a cloud speech service.

The model runs in **wednesdayai-stt**, a small service of its own (a systemd user unit on Linux, a
launchd agent on macOS). It never loads into the gateway process, so its memory
stays out of the gateway (about 300 MB resident on Apple silicon), it keeps running across gateway restarts, and it can run on another
machine with a better GPU.

It uses the same engine and model as Orca: [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)
(MIT; Metal on Apple silicon, Vulkan or CPU on Linux) with handy-computer's Parakeet GGUF, pinned
by revision and SHA-256.

## Install

```sh
wednesdayai plugins install @wednesdayai/local-stt
wednesdayai gateway restart
wednesdayai stt install
wednesdayai gateway restart
```

`wednesdayai stt install`:

1. creates a random bearer token in `~/.openclaw/stt/token` (mode 600),
2. writes and starts the `wednesdayai-stt` unit, listening on `127.0.0.1:8178`,
3. adds `WEDNESDAYAI_STT_TOKEN` to `~/.openclaw/.env`, so the gateway can call it.

On its first start the service downloads the model (740 MB) and Silero VAD (1 MB) into `~/.openclaw/stt/models/`.
`wednesdayai stt status` says `loading` until it is ready, then names the compute backend.

Once the token is set, the gateway picks `local-stt` ahead of the cloud providers for buffered
audio (voice notes, batch dictation). To pin it explicitly, list it under `tools.media.audio.models`.

For live Dictate and Voice mode, make it the streaming speech-to-text provider:

```json5
{
  talk: {
    conversation: { enabled: true, sttProvider: "local-stt" },
  },
}
```

`talk.providers.local-stt` takes the same `baseUrl` and `apiKey` as below. Voice mode ends a
turn after `talk.conversation.endOfTurnSilenceMs` of silence (Silero VAD finds the pauses)
and hears words while you are still talking, so you can interrupt a reply;
Dictate shows text phrase by phrase and gives the whole take when you stop.

### Options

| Flag           | Default                |                                              |
| -------------- | ---------------------- | -------------------------------------------- |
| `--host`       | `127.0.0.1`            | Keep loopback; see below for other machines. |
| `--port`       | `8178`                 |                                              |
| `--model`      | `parakeet-tdt-0.6b-v3` | `parakeet-tdt-0.6b-v2` is English only.      |
| `--memory-max` | `3G`                   | systemd `MemoryMax` (Linux only).            |

When the service is not at the default address, set `models.providers.local-stt.baseUrl`:
`http://127.0.0.1:<port>/v1` for another port or an SSH tunnel, or `https://<proxy-host>/v1`
behind a TLS proxy. The token can also come from `models.providers.local-stt.apiKey`,
which takes a SecretRef.

The service speaks plain HTTP and WebSocket, so the token, your speech and the transcripts are
readable by anyone on the network path. To use it from another machine, keep it on loopback and
reach it through an SSH tunnel (`ssh -N -L 8178:127.0.0.1:8178 speech-box`, then the default
`baseUrl`), or put a TLS reverse proxy in front and point `baseUrl` at `https://…/v1`; realtime
then uses `wss://`. Do not bind it to a LAN address over plain HTTP.

`wednesdayai stt uninstall` stops and removes the unit; the model and token stay.

## Service API

- `GET /healthz`: `{ status: "loading" | "ready" | "failed", model, backend? }`, no token.
- `POST /v1/audio/transcriptions`: OpenAI-compatible multipart upload (`file`, `model`,
  optional `language`, `response_format=text`), bearer token required. Repeat a `vocabulary`
  field for each name or term to spell exactly. WAV is decoded directly; other formats
  (ogg, webm, mp3, m4a) need `ffmpeg` in `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin`.
- `WS /v1/realtime`: live transcription (`service/realtime.ts` documents the messages).
- `POST /v1/voices`: a multipart `file` of one person reading aloud, 15 seconds of speech or more.
  Returns `{ model, embedding, speechSeconds }`, the numbers their voice is known by. HTTP 422 with
  `code: "too_short"` or `"more_than_one_voice"` asks for another recording.

## Who is speaking

A live session can name the speaker of each line. The client sends the voices it knows
(from `/v1/voices`) as a `voices` message before any audio, and each finished turn then carries
`segments`: the words, and `known` (with the voice's id), `other` or `unsure`.

- Nothing is kept: the service forgets a recording once it has answered, and a session's voices
  when it closes. Whoever calls it stores the numbers, and only the numbers.
- The voice model (WeSpeaker CAM++, 29 MB, pinned by SHA-256) downloads on first use and runs on
  one CPU thread. Sessions that send no voices never load it.
- It is a hint, not a sign-in. On one-word lines about 9 in 100 of a known person's words are taken
  for someone else's. Two people closer together than 0.3 seconds, or talking over each other,
  land in one line.
- If the voice model can't load, every word still arrives, marked `unsure`.

## Not yet

The tidy-up pass, with your pronunciation dictionary and optional AI cleanup, comes next.
