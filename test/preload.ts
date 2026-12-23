import { afterAll, mock } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-test-home-"));
process.env.HOME = process.env.USERPROFILE = home;

// Bun's os.homedir() can retain the startup HOME even after process.env
// changes. Cover callers such as hostHome({}) that fall back to node:os.
const homedir = () => home;
mock.module("node:os", () => ({ ...os, homedir, default: { ...os, homedir } }));

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
