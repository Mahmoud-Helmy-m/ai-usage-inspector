import "../test-support/isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readJsonObject, stripBom } from "../src/lib/jsonfile.mjs";
import { nodeSupported } from "../src/lib/sqlite.mjs";

const claude = await import("../src/providers/claude/index.mjs");
const cursor = await import("../src/providers/cursor/index.mjs");
const codex = await import("../src/providers/codex/index.mjs");
const agy = await import("../src/providers/antigravity/index.mjs");

const BOM = "﻿";
const home = () => os.homedir();
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

test("readJsonObject: BOM, blank, missing, invalid and non-object files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsonfile-"));
  const f = path.join(dir, "a.json");
  assert.deepEqual(readJsonObject(f), {}, "missing");
  write(f, `${BOM}{ "theme": "dark" }`);
  assert.deepEqual(readJsonObject(f), { theme: "dark" }, "a byte-order mark is not part of the JSON");
  write(f, " \n");
  assert.deepEqual(readJsonObject(f), {}, "blank");
  write(f, '{ "theme": "dark", }');
  assert.equal(readJsonObject(f), null, "a trailing comma is invalid");
  write(f, "[1]");
  assert.equal(readJsonObject(f), null, "an array is not a settings object");
  assert.equal(stripBom(`${BOM}x`), "x");
  fs.rmSync(dir, { recursive: true, force: true });
});

// PowerShell 5.1's Set-Content -Encoding utf8 and Notepad write a BOM; the installer used to
// read such a file as empty and replace it with only our hook.
test("claude install: a settings.json with a BOM keeps every setting", () => {
  const file = path.join(home(), ".claude", "settings.json");
  write(file, `${BOM}{ "theme": "dark", "model": "opus" }`);
  assert.equal(claude.install({ appPath: "/home/x/.ai-usage-inspector/app" }).action, "added");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.theme, "dark");
  assert.equal(s.model, "opus");
  assert.equal(s.hooks.Stop.length, 1);
  assert.equal(claude.uninstall({}).removed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { theme: "dark", model: "opus" });
  fs.rmSync(file);
});

test("claude install/uninstall: invalid settings are left exactly as they are", () => {
  const file = path.join(home(), ".claude", "settings.json");
  const text = '{ "theme": "dark", }';
  write(file, text);
  assert.equal(claude.install({ appPath: "/app" }).action, "unreadable");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  const r = claude.uninstall({});
  assert.equal(r.removed, 0);
  assert.equal(r.action, "unreadable");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  fs.rmSync(file);
});

test("claude uninstall: a file without our hook is not rewritten", () => {
  const file = path.join(home(), ".claude", "settings.json");
  const text = '{"theme":"dark"}';
  write(file, text);
  assert.equal(claude.uninstall({}).removed, 0);
  assert.equal(fs.readFileSync(file, "utf8"), text, "formatting kept, nothing written");
  fs.rmSync(file);
});

test("cursor install/uninstall: a BOM is read, invalid hooks.json is left alone", { skip: !nodeSupported() }, () => {
  const file = path.join(home(), ".cursor", "hooks.json");
  write(file, `${BOM}{ "version": 1, "hooks": { "beforeShellExecution": [{ "command": "./guard.sh" }] } }`);
  assert.equal(cursor.install({ appPath: "/app/.ai-usage-inspector/app" }).action, "added");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(s.hooks.beforeShellExecution, [{ command: "./guard.sh" }]);
  assert.equal(s.hooks.stop.length, 1);
  const text = '{ "version": 1, }';
  write(file, text);
  assert.equal(cursor.install({ appPath: "/app/.ai-usage-inspector/app" }).action, "unreadable");
  assert.equal(cursor.uninstall().action, "unreadable");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  fs.rmSync(file);
});

test("codex and agy installs read a hooks.json with a BOM", { skip: !nodeSupported() }, () => {
  const cx = path.join(process.env.CODEX_HOME, "hooks.json");
  write(cx, `${BOM}{ "hooks": {} }`);
  assert.doesNotThrow(() => codex.install({ appPath: "/app/.ai-usage-inspector/app" }));
  assert.ok(JSON.parse(fs.readFileSync(cx, "utf8")).hooks.Stop);
  const gf = agy.hooksFile();
  write(gf, `${BOM}{ "mine": { "Stop": [] } }`);
  assert.equal(agy.install({ appPath: "/app" }).action, "added");
  assert.deepEqual(JSON.parse(fs.readFileSync(gf, "utf8")).mine, { Stop: [] });
  fs.rmSync(cx);
  fs.rmSync(gf);
});
