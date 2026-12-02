/**
 * Runs the real engine on the fixture page. Needs libtesseract and the eng +
 * msa data installed (the Docker image has them); it is skipped otherwise.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  EmptyImageError,
  EngineInitError,
  ImageDecodeError,
  TesseractEngine,
} from "../src/tesseract";
import { parseTsv } from "../src/tsv";

const fixture = readFileSync(new URL("./fixtures/page.jpg", import.meta.url));
const probe = TesseractEngine.create();
const isNativeAvailable = probe.isOk();
if (probe.isOk()) probe.value[Symbol.dispose]();

describe.skipIf(!isNativeAvailable)("TesseractEngine", () => {
  test("reads the words and their boxes from an image in memory", () => {
    using engine = TesseractEngine.create().unwrap();
    expect(engine.name).toMatch(/^tesseract@5\.\d+\.\d+\/eng\+msa\/psm3$/);
    const page = parseTsv(engine.recognizeTsv(fixture).unwrap()).unwrap();
    const text = page.words.map((w) => w.text).join(" ");
    expect(text).toContain("Acme Medical Centre");
    expect(text).toContain("RM 345.50");
    expect(text).toContain("Bayaran rawatan pesakit luar");
    // The fixture draws the total on the last line, at y = 470 of 700.
    const total = page.words.find((w) => w.text === "345.50");
    expect(total?.box[1]).toBeGreaterThan(0.6);
    expect(total?.box[3]).toBeLessThan(0.75);
  });

  test("one engine reads many pages, and a bad image does not break it", () => {
    using engine = TesseractEngine.create().unwrap();
    const bad = engine.recognizeTsv(new Uint8Array([1, 2, 3]));
    expect(bad.isErr() && ImageDecodeError.is(bad.error)).toBe(true);
    const empty = engine.recognizeTsv(new Uint8Array());
    expect(empty.isErr() && EmptyImageError.is(empty.error)).toBe(true);
    for (let i = 0; i < 3; i++)
      expect(
        parseTsv(engine.recognizeTsv(fixture).unwrap()).unwrap().words.length,
      ).toBeGreaterThan(10);
  });

  test("a language with no data is an EngineInitError", () => {
    const out = TesseractEngine.create({ languages: "xxx" });
    expect(out.isErr() && EngineInitError.is(out.error)).toBe(true);
  });
});
