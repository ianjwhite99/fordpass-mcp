/** HTML with escaping by default, and the frame every page shares. No page runs any script. */

export class Html {
  constructor(readonly text: string) {}
}

type Part = Html | string | number | false | null | undefined | Part[];

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function render(part: Part): string {
  if (part instanceof Html) return part.text;
  if (Array.isArray(part)) return part.map(render).join("");
  if (part === false || part === null || part === undefined) return "";
  return String(part).replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/** Everything put into the template is escaped, unless it is `Html` already. */
export function html(strings: TemplateStringsArray, ...parts: Part[]): Html {
  return new Html(strings.reduce((out, s, i) => out + render(parts[i - 1]) + s));
}

export interface PageOptions {
  status?: number;
  /** Reload after this many seconds. */
  refreshS?: number;
  headers?: Headers;
  /** Another origin that a form on this page may end up at. */
  formTarget?: string;
}

export function page(title: string, body: Html, options: PageOptions = {}): Response {
  const headers = options.headers ?? new Headers();
  secure(headers, options.formTarget);
  headers.set("Content-Type", "text/html; charset=utf-8");
  const text = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
${options.refreshS !== undefined && html`<meta http-equiv="refresh" content="${options.refreshS}">`}
<title>${title} · FordPass MCP</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header><a href="/">FordPass MCP</a></header>
<main>
${body}
</main>
<footer>Unofficial. Not made, endorsed or supported by Ford.</footer>
</body>
</html>`;
  return new Response(text.text, { status: options.status ?? 200, headers });
}

export function redirect(to: string, headers = new Headers()): Response {
  secure(headers);
  headers.set("Location", to);
  return new Response(null, { status: 303, headers });
}

function secure(headers: Headers, formTarget = ""): void {
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", `default-src 'none'; style-src 'self'; form-action 'self' ${formTarget}; frame-ancestors 'none'; base-uri 'none'`);
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  // Not `no-referrer`: with that, browsers send `Origin: null` on the forms, whose Origin is checked.
  headers.set("Referrer-Policy", "same-origin");
  headers.set("Strict-Transport-Security", "max-age=31536000");
}

export const STYLE = `
:root {
  color-scheme: light dark;
  --paper: light-dark(#eef1f0, #101615);
  --card: light-dark(#ffffff, #18211f);
  --ink: light-dark(#14201e, #e4ebe9);
  --quiet: light-dark(#53625f, #9aaba7);
  --line: light-dark(#d3dbd9, #2c3936);
  --accent: light-dark(#0b5a5e, #6cc5c4);
  --on-accent: light-dark(#ffffff, #08201f);
  --warn: light-dark(#8a4b00, #f2b25c);
  --warn-bg: light-dark(#fff3df, #2e2413);
  --bad: light-dark(#a3231b, #ff9c93);
  --good: light-dark(#1c6b3a, #7fd49b);
  font: 1rem/1.55 ui-sans-serif, system-ui, sans-serif;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); min-height: 100dvh; display: flex; flex-direction: column; }
header, footer, main { width: 100%; max-width: 42rem; margin-inline: auto; padding-inline: 1.25rem; }
header { padding-block: 1.25rem; font-weight: 650; letter-spacing: -.01em; }
header a { color: inherit; text-decoration: none; }
footer { margin-top: auto; padding-block: 2rem 1.5rem; color: var(--quiet); font-size: .875rem; }
h1 { font-size: clamp(1.6rem, 6vw, 2.1rem); line-height: 1.15; letter-spacing: -.025em; margin: .75rem 0 1rem; text-wrap: balance; }
h2 { font-size: 1.1rem; letter-spacing: -.01em; margin: 0 0 .5rem; }
p { margin: 0 0 1rem; max-width: 62ch; }
a { color: var(--accent); }
section { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 1.25rem; margin-block: 1rem; }
.quiet { color: var(--quiet); }
.small { font-size: .875rem; }
.good { color: var(--good); } .bad { color: var(--bad); }
.notice { border-color: var(--warn); background: var(--warn-bg); }
.error { border: 1px solid var(--bad); border-radius: 8px; color: var(--bad); padding: .7rem .9rem; }
label { display: block; font-weight: 600; margin-bottom: .35rem; }
select, textarea {
  width: 100%; font: inherit; color: inherit; background: var(--paper); border: 1px solid var(--quiet); border-radius: 7px; padding: .65rem .75rem; margin-bottom: 1rem;
}
textarea { min-height: 6rem; resize: vertical; font: .875rem/1.5 ui-monospace, monospace; }
button, .button {
  display: inline-block; font: inherit; font-weight: 600; min-height: 2.75rem; padding: .55rem 1.1rem; border-radius: 7px; border: 1px solid var(--accent);
  background: var(--accent); color: var(--on-accent); cursor: pointer; text-decoration: none; text-align: center;
}
button.plain, .button.plain { background: transparent; color: var(--accent); border-color: var(--line); }
button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
button:hover, .button:hover { filter: brightness(1.08); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.actions { display: flex; flex-wrap: wrap; gap: .75rem; }
.actions.wide > * { flex: 1 1 10rem; }
ul.rows { list-style: none; margin: 0 0 1rem; padding: 0; }
ul.rows > li { display: flex; gap: 1rem; align-items: center; justify-content: space-between; padding-block: .8rem; border-top: 1px solid var(--line); }
ul.rows > li:first-child { border-top: 0; }
ul.rows > li > div { min-width: 0; overflow-wrap: anywhere; }
.check { display: flex; gap: .75rem; align-items: center; font-weight: 400; margin: 0; padding-block: .5rem; min-height: 2.75rem; cursor: pointer; }
.check input { width: 1.2rem; height: 1.2rem; accent-color: var(--accent); flex: none; }
.inline { display: flex; flex-wrap: wrap; gap: .35rem .75rem; align-items: center; margin-bottom: 1.25rem; }
.inline label { flex: 1 0 100%; margin: 0; }
.inline select { flex: 1 1 12rem; width: auto; margin: 0; }
.secret { display: block; user-select: all; font: .95rem/1.5 ui-monospace, monospace; overflow-wrap: anywhere; background: var(--paper); border: 1px solid var(--line); border-radius: 7px; padding: .75rem .9rem; margin-bottom: 1rem; }
.plate {
  border: 2px solid var(--quiet); border-radius: 8px; padding: .9rem 1rem; margin-block: 1.25rem; text-align: center;
  background: repeating-linear-gradient(90deg, transparent 0 2px, color-mix(in srgb, var(--quiet) 7%, transparent) 2px 3px);
}
.plate strong { display: block; font-size: 1.1rem; }
.plate span { font: 600 clamp(.95rem, 4.6vw, 1.25rem)/1.6 ui-monospace, monospace; letter-spacing: .12em; }
ol { padding-left: 1.3rem; } ol li { margin-bottom: .6rem; } ol li::marker { font-weight: 650; color: var(--quiet); }
ol.steps { list-style: none; padding: 0; margin: 0 0 1rem; counter-reset: step; }
ol.steps > li { counter-increment: step; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 1.25rem; margin-block: 1rem; }
ol.steps > li > h2 { display: flex; gap: .7rem; align-items: center; margin-bottom: .75rem; }
ol.steps > li > h2::before {
  content: counter(step); flex: none; width: 1.9rem; height: 1.9rem; border-radius: 50%; display: grid; place-items: center; font-size: 1rem;
  background: var(--accent); color: var(--on-accent);
}
ol.steps > li > :last-child, ol.steps form > :last-child { margin-bottom: 0; }
textarea + .small { margin-top: -.5rem; }
kbd { font: 600 .85em ui-monospace, monospace; border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 5px; padding: .1em .4em; background: var(--paper); }
.keys { white-space: nowrap; }
code { font: .9em ui-monospace, monospace; overflow-wrap: anywhere; }
details { margin-top: 1rem; }
summary { cursor: pointer; font-weight: 600; padding-block: .6rem; color: var(--accent); }
summary.bad { color: var(--bad); }
details form { margin-top: .5rem; }
section > :last-child, section form > :last-child, section ul.rows:last-child { margin-bottom: 0; }
.check + button { margin-top: .75rem; }
.after { margin-top: 1.25rem; }
`;
