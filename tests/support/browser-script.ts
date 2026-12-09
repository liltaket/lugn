import { readFileSync } from 'node:fs';
import { runInContext, type Context } from 'node:vm';

const root = new URL('../../', import.meta.url);
const sources = new Map<string, string>();

/** The text of a browser script, by its path from the repository root. */
export function browserSource(path: string): string {
  let source = sources.get(path);
  if (source === undefined) {
    source = readFileSync(new URL(path, root), 'utf8');
    sources.set(path, source);
  }
  return source;
}

/**
 * Runs a browser script (`web/app.js`, `src/ui/display.js`, ...) in a vm
 * context under its own file name, so v8 coverage counts it. Scripts run
 * this way in one context share their top-level declarations, like
 * classic `<script>` tags on one page; run a prelude with its own call
 * instead of concatenating it in front of the file.
 */
export function runBrowserScript(context: Context, path: string): unknown {
  return runInContext(browserSource(path), context, {
    filename: new URL(path, root).href,
  });
}
