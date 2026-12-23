import { expect, test } from "bun:test";
import fs from "node:fs";
import os, { homedir } from "node:os";
import path from "node:path";
import { startTrace, traceDir } from "../src/lib/trace/index.js";

test("traces with an empty environment stay in the test home", () => {
  const home = process.env.HOME!;
  expect(path.dirname(home)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(home)).toStartWith("baton-test-home-");
  expect(process.env.USERPROFILE).toBe(home);
  expect(os.homedir()).toBe(home);
  expect(homedir()).toBe(home);
  const dir = path.join(home, ".baton", "traces");
  expect(traceDir()).toBe(dir);
  expect(traceDir({})).toBe(dir);

  const trace = startTrace({ task: "home isolation" }, {});
  trace.finish("success");
  const file = path.join(dir, trace.id + ".jsonl");
  expect(fs.readFileSync(file, "utf8")).toContain('"run.end"');
  fs.unlinkSync(file);
});
