import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCREENS = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "screens");

// A real capture of a pane (`herdr pane read --source visible`), as text or
// with its styling ("ansi"). The machine's temp paths in them were swapped for
// neutral text of the same width; nothing else was touched.
export function screenFixture(name, format = "txt") {
  return readFileSync(join(SCREENS, `${name}.${format}`), "utf8");
}
