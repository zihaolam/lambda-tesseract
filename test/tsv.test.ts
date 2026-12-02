import { describe, expect, test } from "bun:test";
import { parseTsv, TsvParseError } from "../src/tsv";

const header =
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const row = (...cols: (string | number)[]) => cols.join("\t");
const tsv = (...rows: string[]) => [header, ...rows].join("\n") + "\n";
const line = (n: number) => row(4, 1, 1, 1, n, 0, 0, 0, 0, 0, -1, "");
const word = (text: string, conf: number, box = [0, 0, 10, 10]) =>
  row(5, 1, 1, 1, 1, 1, ...box, conf, text);

const page = row(1, 1, 0, 0, 0, 0, 0, 0, 1000, 2000, -1, "");

describe("parseTsv", () => {
  test("gives boxes as fractions of the page, rounded to 4 places", () => {
    const out = parseTsv(
      tsv(page, line(1), word("Total", 96.4, [100, 300, 333, 50])),
    ).unwrap();
    expect(out.width).toBe(1000);
    expect(out.height).toBe(2000);
    expect(out.words).toEqual([
      { text: "Total", box: [0.1, 0.15, 0.433, 0.175], conf: 96, line: 0 },
    ]);
    expect(out.meanConfidence).toBeCloseTo(96.4);
  });

  test("counts every line, also a line with no kept word", () => {
    const out = parseTsv(
      tsv(
        page,
        line(1),
        word(" ", 90),
        line(2),
        word("b", 80),
        line(3),
        word("c", 70),
      ),
    ).unwrap();
    expect(out.words.map((w) => [w.text, w.line])).toEqual([
      ["b", 1],
      ["c", 2],
    ]);
    expect(out.meanConfidence).toBeCloseTo(75);
  });

  test("a page with no words has a null mean confidence", () => {
    expect(parseTsv(tsv(page)).unwrap().meanConfidence).toBeNull();
  });

  test.each([
    ["no page row", tsv()],
    ["a word before the page row", tsv(line(1), word("a", 90))],
    ["a short row", tsv(page, "5\t1\t1")],
  ])("%s is a TsvParseError", (_, input) => {
    const out = parseTsv(input);
    expect(out.isErr() && TsvParseError.is(out.error)).toBe(true);
  });
});
