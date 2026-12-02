import { describe, expect, test } from "bun:test";
import { Result } from "better-result";
import {
  handle,
  ImageTooLargeError,
  MissingImageError,
  type HttpResponse,
  type Recognizer,
} from "../src/handler";
import { ImageDecodeError, RecognizeError } from "../src/tesseract";

const TSV = [
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
  "1\t1\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t",
  "4\t1\t1\t1\t1\t0\t10\t10\t50\t10\t-1\t",
  "5\t1\t1\t1\t1\t1\t10\t10\t50\t10\t91\tHello",
].join("\n");

const seen: Uint8Array[] = [];
/** A fake engine: byte 0 is not an image, byte 1 makes recognition fail. */
const engine: Recognizer = {
  name: "test",
  recognizeTsv(image) {
    seen.push(image);
    if (image[0] === 0)
      return Result.err(new ImageDecodeError({ bytes: image.byteLength }));
    if (image[0] === 1) return Result.err(new RecognizeError({ status: -1 }));
    return Result.ok(TSV);
  },
};
const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const b64 = (bytes: number[] | Buffer) => Buffer.from(bytes).toString("base64");

const http = (method: string, body: string | null): HttpResponse =>
  handle(engine, {
    body,
    isBase64Encoded: true,
    requestContext: { http: { method } },
  }).unwrap() as HttpResponse;

describe("a Function URL request", () => {
  test("reads the base64 body as image bytes and answers JSON", () => {
    const res = http("POST", b64(image));
    expect(res.statusCode).toBe(200);
    expect(seen.at(-1)).toEqual(new Uint8Array(image));
    const body = JSON.parse(res.body);
    expect(body.engine).toBe("test");
    expect(body.words[0].text).toBe("Hello");
  });

  test.each([
    ["a method other than POST", "GET", null, 405],
    ["an empty body", "POST", "", 400],
    ["bytes that are not an image", "POST", b64([0, 1, 2]), 422],
    [
      "an image larger than the limit",
      "POST",
      b64(Buffer.alloc(4_500_001, 0xff)),
      413,
    ],
  ])("answers %s with its status", (_, method, body, status) => {
    expect(http(method, body).statusCode).toBe(status);
  });

  test("hides the text of a failure that is ours", () => {
    const res = http("POST", b64([1, 2, 3]));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "recognition failed" });
  });
});

describe("a direct invoke", () => {
  test("reads { image } and returns the result itself", () => {
    const out = handle(engine, { image: b64(image) });
    expect(out.unwrap()).toMatchObject({
      engine: "test",
      width: 100,
      height: 100,
    });
  });

  test("an event with no image is a MissingImageError", () => {
    const out = handle(engine, { key: "x" });
    expect(out.isErr() && MissingImageError.is(out.error)).toBe(true);
  });

  test("an image above the limit is an ImageTooLargeError", () => {
    const out = handle(engine, { image: b64(Buffer.alloc(4_500_001, 0xff)) });
    expect(out.isErr() && ImageTooLargeError.is(out.error)).toBe(true);
  });
});
