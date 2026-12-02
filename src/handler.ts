/**
 * One page in, its words out. Two ways in:
 *
 * 1. A Lambda Function URL (or API Gateway HTTP API) POST whose body is the
 *    raw image bytes. Lambda gives the body as base64. The answer is an HTTP
 *    response with a JSON body, also for a failure.
 * 2. A direct `Invoke` with `{ "image": "<base64>" }`. The answer is the JSON
 *    result itself, and a failure fails the invocation.
 *
 * The image bytes go to Tesseract from memory; nothing touches the disk.
 */
import { matchError, Result, TaggedError } from "better-result";
import type { RecognizeTsvError } from "./tesseract";
import { parseTsv, type PageLayout, type TsvParseError } from "./tsv";

export interface Recognizer {
  readonly name: string;
  recognizeTsv(image: Uint8Array): Result<string, RecognizeTsvError>;
}

export interface Recognized extends PageLayout {
  /** Which engine read the page, so a caller can tell when to read it again. */
  engine: string;
  /** Milliseconds Tesseract took. */
  ms: number;
}

/** The request carries no image where one must be. */
export class MissingImageError extends TaggedError("MissingImageError")<{
  message: string;
}> {}

export class ImageTooLargeError extends TaggedError("ImageTooLargeError")<{
  bytes: number;
  limit: number;
  message: string;
}> {
  constructor(args: { bytes: number; limit: number }) {
    super({
      ...args,
      message: `the image is ${args.bytes} bytes; the limit is ${args.limit}`,
    });
  }
}

export type HandlerError =
  MissingImageError | ImageTooLargeError | RecognizeTsvError | TsvParseError;

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * The HTTP status and the text a caller sees for each failure. A failure the
 * caller caused gets a 4xx and our message; any other gets a 500 and a fixed
 * message, because its text can name engine details.
 */
export const httpErrorOf = (err: HandlerError) =>
  matchError(err, {
    MissingImageError: (e) => ({ status: 400, message: e.message }),
    EmptyImageError: (e) => ({ status: 400, message: e.message }),
    ImageTooLargeError: (e) => ({ status: 413, message: e.message }),
    ImageDecodeError: (e) => ({ status: 422, message: e.message }),
    RecognizeError: () => ({ status: 500, message: "recognition failed" }),
    FfiCallError: () => ({ status: 500, message: "recognition failed" }),
    TsvParseError: () => ({ status: 500, message: "recognition failed" }),
  });

/** Logs a failure that is ours, not the caller's. */
export const logIfServerError = (err: HandlerError) => {
  const { status } = httpErrorOf(err);
  if (status >= 500) console.error(err);
};

interface HttpEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext: { http: { method: string } };
}

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const isHttpEvent = (event: unknown): event is HttpEvent => {
  if (!isObject(event) || !("requestContext" in event)) return false;
  const context = event.requestContext;
  const http = isObject(context) && "http" in context ? context.http : null;
  const hasMethod =
    isObject(http) && "method" in http && typeof http.method === "string";
  const body = "body" in event ? event.body : undefined;
  const hasValidBody =
    body === undefined || body === null || typeof body === "string";
  return hasMethod && hasValidBody;
};

const json = (statusCode: number, body: unknown): HttpResponse => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** Lambda's synchronous payload limit is 6 MB, and base64 adds a third, so
 * a page image above this cannot arrive anyway. A 200 DPI page JPEG is about
 * 200 KB. */
const MAX_IMAGE_BYTES = 4_500_000;

const checkedImage = (bytes: Buffer) => {
  if (bytes.byteLength === 0)
    return Result.err(new MissingImageError({ message: "the image is empty" }));
  return bytes.byteLength > MAX_IMAGE_BYTES
    ? Result.err(
        new ImageTooLargeError({
          bytes: bytes.byteLength,
          limit: MAX_IMAGE_BYTES,
        }),
      )
    : Result.ok(bytes);
};

export const recognize = (engine: Recognizer, image: Uint8Array) =>
  Result.gen(function* () {
    const started = performance.now();
    const tsv = yield* engine.recognizeTsv(image);
    const ms = Math.round(performance.now() - started);
    const layout = yield* parseTsv(tsv);
    const recognized: Recognized = { engine: engine.name, ms, ...layout };
    return Result.ok(recognized);
  });

const handleHttp = (engine: Recognizer, event: HttpEvent) => {
  if (event.requestContext.http.method !== "POST")
    return json(405, { error: "use POST with the image as the body" });
  const body = event.body ?? "";
  const bytes = Buffer.from(body, event.isBase64Encoded ? "base64" : "binary");
  const recognized = checkedImage(bytes).andThen((image) =>
    recognize(engine, image),
  );
  return recognized.match({
    ok: (value) => json(200, value),
    err: (err) => {
      logIfServerError(err);
      const { status, message } = httpErrorOf(err);
      return json(status, { error: message });
    },
  });
};

const handleInvoke = (engine: Recognizer, event: unknown) => {
  const image = isObject(event) && "image" in event ? event.image : undefined;
  if (typeof image !== "string")
    return Result.err(
      new MissingImageError({ message: 'send { "image": "<base64>" }' }),
    );
  return checkedImage(Buffer.from(image, "base64")).andThen((bytes) =>
    recognize(engine, bytes),
  );
};

/**
 * Answers one Lambda event. An HTTP event always succeeds: a failure is a
 * response with an error status. A direct invoke returns its failure, so the
 * runtime fails the invocation.
 */
export const handle = (engine: Recognizer, event: unknown) =>
  isHttpEvent(event)
    ? Result.ok(handleHttp(engine, event))
    : handleInvoke(engine, event);
