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
import { recognize, type Recognizer } from "./handler";

const MAX_IMAGE_BYTES = 20_000_000;

export const serve = (engine: Recognizer, engineName: string, port: number) =>
  Bun.serve({
    port,
    maxRequestBodySize: MAX_IMAGE_BYTES,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/health") return new Response("ok");
      if (pathname !== "/recognize")
        return Response.json({ error: "not found" }, { status: 404 });
      if (req.method !== "POST")
        return Response.json(
          { error: "use POST with the image as the body" },
          { status: 405 },
        );
      const image = new Uint8Array(await req.arrayBuffer());
      if (image.byteLength === 0)
        return Response.json({ error: "the image is empty" }, { status: 400 });
      try {
        return Response.json(recognize(engine, engineName, image));
      } catch (err) {
        if (err instanceof Error && err.message.includes("could not decode"))
          return Response.json({ error: err.message }, { status: 422 });
        console.error(err);
        return Response.json({ error: "recognition failed" }, { status: 500 });
      }
    },
  });
