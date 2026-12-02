# lambda-tesseract

Native Tesseract (5.x, LSTM, English + Malay) on AWS Lambda, written in Bun.
Send one page image; get back each word, its box and its confidence.

- **Native, not WASM.** Bun calls `libtesseract` through `bun:ffi`. There is
  no addon to compile and no CLI to spawn.
- **The models load once for each Lambda environment**, in the init phase.
  Warm invocations reuse them. (A CLI run loads them again for each page:
  about 0.16 s.)
- **No temp files.** The image goes from memory to Leptonica (`pixReadMem`).
- **One image, two uses.** Inside Lambda it runs the Runtime API loop.
  Anywhere else it is an HTTP server (Cloudflare Containers, ECS, local).

## Speed

One thread, 200 DPI page JPEGs, 6 pages, the same machine:

| Engine                          | Time for each page | Model load       |
| ------------------------------- | ------------------ | ---------------- |
| Tesseract.js 7 (WASM)           | 0.91–2.06 s        | once (0.31 s)    |
| `tesseract` CLI, image on stdin | 0.66–1.14 s        | **on each page** |
| **this (`bun:ffi`, PSM 3)**     | **0.48–1.01 s**    | once (0.15 s)    |

## Bun on Lambda

Lambda has no managed Bun runtime. It runs any container image whose
process speaks the [Runtime API](https://docs.aws.amazon.com/lambda/latest/dg/runtimes-api.html).
`src/runtime.ts` is that loop. The image holds one executable, made with
`bun build --compile`, so a cold start does not transpile TypeScript.

## API

**Function URL** (or API Gateway HTTP API): `POST` the raw image as the body.

```bash
curl -X POST --data-binary @page.jpg -H 'content-type: image/jpeg' "$FUNCTION_URL"
```

**Direct invoke**: `{ "image": "<base64>" }`. The result is the payload.

**HTTP server** (outside Lambda): `POST /recognize` with the image as the
body; `GET /health`.

The answer:

```json
{
  "engine": "tesseract@5.3.0/eng+msa/psm3",
  "ms": 152,
  "width": 1654,
  "height": 700,
  "meanConfidence": 94.95,
  "words": [
    {
      "text": "Acme",
      "box": [0.0726, 0.1714, 0.1391, 0.2157],
      "conf": 97,
      "line": 0
    }
  ]
}
```

`box` is `[x0, y0, x1, y1]` as fractions of the image. `line` counts
Tesseract lines over the whole page, from 0. A line with no word still takes
a number. This is the same shape as `LayoutWord` in lawdify-insurance.

### Errors

Each failure is a `TaggedError` from
[`better-result`](https://github.com/dmmulroy/better-result), and each
fallible function returns a `Result` instead of throwing. `httpErrorOf` in
`src/handler.ts` maps each error to its status with an exhaustive
`matchError`, so a new error type does not compile until it has a status.

| Error                                             | HTTP | Cause                                                 |
| ------------------------------------------------- | ---- | ----------------------------------------------------- |
| `MissingImageError`, `EmptyImageError`            | 400  | No image, or an empty body                            |
| —                                                 | 405  | Not POST                                              |
| `ImageTooLargeError`                              | 413  | Above the payload limit                               |
| `ImageDecodeError`                                | 422  | Leptonica cannot read the bytes                       |
| `RecognizeError`, `FfiCallError`, `TsvParseError` | 500  | Our failure. The body says only "recognition failed". |

A direct invoke fails the invocation with `errorType` set to the error's
tag. A handler that throws is a defect: the runtime reports it as a
`HandlerDefectError`. If the engine cannot start (`LibraryLoadError`,
`EngineInitError`, `ConfigError`), the runtime posts it to `/init/error` and
exits.

## Settings

| Variable           | Default       | Meaning                                          |
| ------------------ | ------------- | ------------------------------------------------ |
| `TESSERACT_LANGS`  | `eng+msa`     | Languages joined by `+`                          |
| `TESSERACT_PSM`    | `3`           | Page segmentation: 3 auto, 4, 6 single block, 11 |
| `OMP_THREAD_LIMIT` | `1`           | Threads for one page. Keep it 1.                 |
| `TESSDATA_PREFIX`  | the library's | The tessdata directory                           |
| `PORT`             | `8080`        | The HTTP port, outside Lambda only               |

**PSM 3, not 6.** Tesseract.js keeps the C API's default, PSM 6 (one
block). On a test page PSM 6 lost a footnote paragraph that PSM 3 found.
PSM 3 is a little slower. If you compare with words that Tesseract.js read,
remember the difference.

## Build and deploy

```bash
docker buildx build --platform linux/arm64 -t lambda-tesseract .
```

Push the image to ECR and make a function from it:

- **Architecture** `arm64` (Graviton, about 20% cheaper).
- **Memory** 1769 MB. At this size Lambda gives one full vCPU, and one page
  uses one thread. More memory gives more vCPUs, which one page cannot use.
- **Timeout** 30 s. A page takes about 1 s.
- **Reserved concurrency**: set a cap, so a large bundle cannot take all of
  the account's concurrency.
- **Function URL** with `AWS_IAM` auth, and sign each request with SigV4.

## Develop

Needs Bun and the Tesseract libraries (`apt-get install tesseract-ocr
tesseract-ocr-eng tesseract-ocr-msa`).

```bash
bun install
bun test           # the engine test is skipped when libtesseract is missing
bun run typecheck
bun start          # HTTP server on :8080
```
