/**
 * One page in, its words out. Two ways in:
 *
 * 1. A Lambda Function URL (or API Gateway HTTP API) POST whose body is the
 *    raw image bytes. Lambda gives the body as base64. The answer is an HTTP
 *    response with a JSON body.
 * 2. A direct `Invoke` with `{ "image": "<base64>" }`. The answer is the JSON
 *    result itself, and a failure fails the invocation.
 *
 * The image bytes go to Tesseract from memory; nothing touches the disk.
 */
import { parseTsv, type PageLayout } from "./tsv";

export interface Recognizer {
  recognizeTsv(image: Uint8Array): string;
}

export interface Result extends PageLayout {
  /** Which engine read the page, so a caller can tell when to read it again. */
  engine: string;
  /** Milliseconds Tesseract took. */
  ms: number;
}

interface HttpEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext: { http: { method: string } };
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** A failure the caller caused, so HTTP answers it with a 4xx. */
export class BadRequestError extends Error {
  override name = "BadRequestError";
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

const isHttpEvent = (event: unknown): event is HttpEvent =>
  typeof event === "object" &&
  event !== null &&
  "requestContext" in event &&
  typeof (event as { requestContext?: { http?: unknown } }).requestContext
    ?.http === "object";

const json = (statusCode: number, body: unknown): HttpResponse => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** Lambda's synchronous payload limit is 6 MB, and base64 adds a third, so
 * a page image above this cannot arrive anyway. A 200 DPI page JPEG is about
 * 200 KB. */
const MAX_IMAGE_BYTES = 4_500_000;

const decodeBase64 = (b64: string) => {
  const bytes = Buffer.from(b64, "base64");
  if (bytes.byteLength === 0) throw new BadRequestError("the image is empty");
  if (bytes.byteLength > MAX_IMAGE_BYTES)
    throw new BadRequestError("the image is too large", 413);
  return bytes;
};

export const recognize = (
  engine: Recognizer,
  engineName: string,
  image: Uint8Array,
) => {
  const started = performance.now();
  const tsv = engine.recognizeTsv(image);
  const ms = Math.round(performance.now() - started);
  const result: Result = { engine: engineName, ms, ...parseTsv(tsv) };
  return result;
};

const handleHttp = (
  engine: Recognizer,
  engineName: string,
  event: HttpEvent,
) => {
  if (event.requestContext.http.method !== "POST")
    return json(405, { error: "use POST with the image as the body" });
  if (!event.body) return json(400, { error: "the image is empty" });
  try {
    const image = event.isBase64Encoded
      ? decodeBase64(event.body)
      : Buffer.from(event.body, "binary");
    return json(200, recognize(engine, engineName, image));
  } catch (err) {
    if (err instanceof BadRequestError)
      return json(err.statusCode, { error: err.message });
    // Leptonica could not decode it: the caller sent something that is not
    // an image. Anything else is our fault.
    if (err instanceof Error && err.message.includes("could not decode"))
      return json(422, { error: err.message });
    console.error(err);
    return json(500, { error: "recognition failed" });
  }
};

const handleInvoke = (
  engine: Recognizer,
  engineName: string,
  event: unknown,
) => {
  const image =
    typeof event === "object" && event !== null && "image" in event
      ? event.image
      : undefined;
  if (typeof image !== "string")
    throw new BadRequestError('send { "image": "<base64>" }');
  return recognize(engine, engineName, decodeBase64(image));
};

export const handle = (
  engine: Recognizer,
  engineName: string,
  event: unknown,
) =>
  isHttpEvent(event)
    ? handleHttp(engine, engineName, event)
    : handleInvoke(engine, engineName, event);
