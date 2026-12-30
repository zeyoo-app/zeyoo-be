# Video worker

Clipping campaigns need a second service beside the API: the video worker. It prepares
uploaded videos, runs "Find clips", renders previews and exports, and checks submitted clips.
The API only adds jobs to a queue in Postgres, so without a worker those jobs wait and brands
cannot publish a Clipping campaign with an uploaded video.

The [`Dockerfile`](../Dockerfile) builds the worker with ffmpeg, the caption fonts and the face
finder inside. The API does not need it.

## Deploying on Render

1. **Deploy the API first.** It runs the database migrations when it starts; the worker does not.
2. **New → Background Worker**, from the same repository and branch, in the API's region.
   - Language: **Docker**. Leave the Docker command empty; the image starts the worker.
   - Instance: see [Size](#size).
3. **Environment.** Give it every variable the API has (a shared environment group keeps the
   two in step), plus the ones below.
4. **Check the logs** for `Running video jobs, 1 at a time`, then add a video to a draft
   Clipping campaign. It should become ready within a minute or so.

Recurring background jobs are safe with both services up: each run is claimed in the
database, so only one of them does it.

## Settings

| Variable | Needed | What it does |
|---|---|---|
| `ELEVENLABS_API_KEY` | For "Find clips" | Speech to text with ElevenLabs Scribe |
| `WHISPER_BASE_URL`, `WHISPER_API_KEY`, `WHISPER_MODEL` | Instead of ElevenLabs | A Whisper server with the OpenAI transcription API; the URL ends in `/v1` |
| `SPEECH_PROVIDER` | No (`auto`) | `auto` takes whichever is set up, ElevenLabs first |
| `MEDIA_WORKER` | No (`auto`) | `auto` runs video jobs in the worker only; `off` pauses them |
| `MEDIA_WORKER_CONCURRENCY` | No (`1`) | Video jobs at a time, up to 8 |
| `FFMPEG_PATH`, `FFPROBE_PATH` | No | Only when they are not on the `PATH` |

Set the speech settings on **both** services: the API uses them to decide whether to offer
"Find clips". Without them clippers can still cut clips by hand. Picking the best moments
uses the same AI provider as the campaign brief assistant (`LLM_PROVIDER`).

## Size

Start with 1 CPU and 2 GB of memory; the check below renders full-quality clips within that.
Clips render one at a time, so a queue of them is worked through in order. If creators wait
too long, use more CPU first, then raise `MEDIA_WORKER_CONCURRENCY` along with the memory.

## Checking the image

```bash
docker build -t zeyoo-video-worker .
mkdir -p out && chmod 777 out
docker run --rm --cpus 1 --memory 2g -v "$PWD/scripts:/check:ro" -v "$PWD/out:/out" \
  zeyoo-video-worker node /check/check-video-worker.mjs
```

This renders two short clips with Arabic captions into `out/`, on the server size above.
