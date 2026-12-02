/**
 * Runs the custom-runtime loop against a fake Lambda Runtime API: it serves
 * three events, then holds the third `next` call open, as Lambda does while the
 * environment waits.
 */
import { afterAll, expect, test } from "bun:test";
import { Result, TaggedError } from "better-result";
import { runLambda } from "../src/runtime";

class NegativeError extends TaggedError("NegativeError")<{ message: string }> {}

const events = [
  { id: "req-1", event: { n: 2 } },
  { id: "req-2", event: { n: -1 } },
  { id: "req-3", event: { n: 0 } },
];
const posted: { path: string; body: unknown; errorType: string | null }[] = [];
let allPosted: () => void;
const done = new Promise<void>((resolve) => {
  allPosted = resolve;
});

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/2018-06-01/runtime/invocation/next") {
      const next = events.shift();
      if (!next) return new Promise<Response>(() => {});
      return Response.json(next.event, {
        headers: { "lambda-runtime-aws-request-id": next.id },
      });
    }
    posted.push({
      path: pathname,
      body: await req.json(),
      errorType: req.headers.get("lambda-runtime-function-error-type"),
    });
    if (posted.length === 3) allPosted();
    return new Response(null, { status: 202 });
  },
});
afterAll(() => server.stop(true));

test("posts each result or error back under its request id", async () => {
  void runLambda(`localhost:${server.port}`, () =>
    Result.ok((event: unknown) => {
      const n = (event as { n: number }).n;
      if (n === 0) throw new Error("a defect");
      return n < 0
        ? Result.err(new NegativeError({ message: "n must not be negative" }))
        : Result.ok({ doubled: n * 2 });
    }),
  );
  await done;
  expect(posted).toEqual([
    {
      path: "/2018-06-01/runtime/invocation/req-1/response",
      body: { doubled: 4 },
      errorType: null,
    },
    {
      path: "/2018-06-01/runtime/invocation/req-2/error",
      body: {
        errorType: "NegativeError",
        errorMessage: "n must not be negative",
      },
      errorType: "Unhandled",
    },
    {
      path: "/2018-06-01/runtime/invocation/req-3/error",
      body: { errorType: "HandlerDefectError", errorMessage: "a defect" },
      errorType: "Unhandled",
    },
  ]);
});
