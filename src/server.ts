/**
 * A plain HTTP server for the same engine: for local runs, and for a host
 * that routes HTTP to a container (Cloudflare Containers, ECS, Fly).
 *
 *   POST /recognize   body: the image bytes   → 200 JSON result
 *   GET  /health                              → 200 "ok"
 *
 * One engine reads one page at a time, and Tesseract's call is synchronous,
 * so the server reads one page at a time too; others wait their turn. Run
 * one container for each vCPU you want busy.
 */
import { Result, TaggedError } from "better-result";
import {
  httpErrorOf,
  logIfServerError,
  recognize,
  type Recognizer,
} from "./handler";

const MAX_IMAGE_BYTES = 20_000_000;

/** The request body could not be read: the client went away. */
export class BodyReadError extends TaggedError("BodyReadError")<{
  cause: unknown;
  message: string;
}> {}

const readBody = (req: Request) =>
  Result.tryPromise({
    try: async () => new Uint8Array(await req.arrayBuffer()),
    catch: (cause) =>
      new BodyReadError({ cause, message: "could not read the request body" }),
  });

const recognizeRequest = async (engine: Recognizer, req: Request) => {
  const body = await readBody(req);
  if (body.isErr())
    return Response.json({ error: body.error.message }, { status: 400 });
  const recognized = recognize(engine, body.value);
  return recognized.match({
    ok: (value) => Response.json(value),
    err: (err) => {
      logIfServerError(err);
      const { status, message } = httpErrorOf(err);
      return Response.json({ error: message }, { status });
    },
  });
};

export const serve = (engine: Recognizer, port: number) =>
  Bun.serve({
    port,
    maxRequestBodySize: MAX_IMAGE_BYTES,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/health") return new Response("ok");
      if (pathname !== "/recognize")
        return Response.json({ error: "not found" }, { status: 404 });
      if (req.method !== "POST")
        return Response.json(
          { error: "use POST with the image as the body" },
          { status: 405 },
        );
      return recognizeRequest(engine, req);
    },
  });
