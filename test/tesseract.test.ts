/**
 * Runs the real engine on the fixture page. Needs libtesseract and the eng +
 * msa data installed (the Docker image has them); it is skipped otherwise.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseTsv } from "../src/tsv";

const native = await import("../src/tesseract").catch(() => null);
const fixture = readFileSync(new URL("./fixtures/page.jpg", import.meta.url));

describe.skipIf(native === null)("TesseractEngine", () => {
  test("reads the words and their boxes from an image in memory", () => {
    if (!native) return;
    using engine = new native.TesseractEngine("eng+msa");
    const page = parseTsv(engine.recognizeTsv(fixture));
    const text = page.words.map((w) => w.text).join(" ");
    expect(text).toContain("Acme Medical Centre");
    expect(text).toContain("RM 345.50");
    expect(text).toContain("Bayaran rawatan pesakit luar");
    const total = page.words.find((w) => w.text === "345.50");
    // The fixture draws the total on the last line, at y = 470 of 700.
    expect(total?.box[1]).toBeGreaterThan(0.6);
    expect(total?.box[3]).toBeLessThan(0.75);
    expect(total?.box[2]).toBeGreaterThan(total?.box[0] ?? 1);
  });

  test("one engine reads many pages, and a bad image does not break it", () => {
    if (!native) return;
    using engine = new native.TesseractEngine("eng+msa");
    expect(() => engine.recognizeTsv(new Uint8Array([1, 2, 3]))).toThrow(
      "could not decode",
    );
    for (let i = 0; i < 3; i++)
      expect(
        parseTsv(engine.recognizeTsv(fixture)).words.length,
      ).toBeGreaterThan(10);
  });
});
