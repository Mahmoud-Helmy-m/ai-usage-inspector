// Reading another tool's JSON settings file before adding or removing our hook. Such a file
// may have been saved by an editor that writes a byte-order mark (Windows PowerShell 5.1,
// Notepad), or hand-edited into invalid JSON. Neither may be treated as empty: writing our
// hook back would replace everything else the user keeps in it.
import fs from "node:fs";

/** Text without a leading UTF-8 byte-order mark. */
export const stripBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/**
 * The JSON object in `file`: {} when the file is missing or blank, null when it holds
 * anything but a JSON object (the caller must then leave the file alone).
 */
export function readJsonObject(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return {};
    return null;
  }
  text = stripBom(text);
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
