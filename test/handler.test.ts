import { describe, expect, test } from "bun:test";
import { BadRequestError, handle, type HttpResponse } from "../src/handler";

const TSV = [
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
  "1\t1\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t",
  "4\t1\t1\t1\t1\t0\t10\t10\t50\t10\t-1\t",
  "5\t1\t1\t1\t1\t1\t10\t10\t50\t10\t91\tHello",
].join("\n");

const seen: Uint8Array[] = [];
const engine = {
  recognizeTsv(image: Uint8Array) {
    seen.push(image);
    if (image[0] === 0) throw new Error("Leptonica could not decode the image");
    return TSV;
  },
};
const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

const http = (method: string, body: string | null, isBase64Encoded = true) =>
  handle(engine, "test", {
    body,
    isBase64Encoded,
    requestContext: { http: { method } },
  }) as HttpResponse;

describe("a Function URL request", () => {
  test("reads the base64 body as image bytes and answers JSON", () => {
    const res = http("POST", image.toString("base64"));
    expect(res.statusCode).toBe(200);
    expect(seen.at(-1)).toEqual(new Uint8Array(image));
    const body = JSON.parse(res.body);
    expect(body.engine).toBe("test");
    expect(body.words[0].text).toBe("Hello");
  });

  test("answers 405 to a method other than POST", () => {
    expect(http("GET", null).statusCode).toBe(405);
  });

  test("answers 400 to an empty body", () => {
    expect(http("POST", "").statusCode).toBe(400);
  });

  test("answers 422 when the bytes are not an image", () => {
    expect(
      http("POST", Buffer.from([0, 1, 2]).toString("base64")).statusCode,
    ).toBe(422);
  });
});

describe("a direct invoke", () => {
  test("reads { image } and returns the result itself", () => {
    const out = handle(engine, "test", { image: image.toString("base64") });
    expect(out).toMatchObject({ engine: "test", width: 100, height: 100 });
  });

  test("an event with no image is a bad request", () => {
    expect(() => handle(engine, "test", { key: "x" })).toThrow(BadRequestError);
  });
});
