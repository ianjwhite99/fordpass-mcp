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
  headers?: Headers;
  /** Another origin that a form on this page may end up at. */
  formTarget?: string;
  /** The page's headline, when it differs from the title. */
  heading?: string;
  /** Goes under the headline. */
  lede?: string | Html;
  /** Room for two columns, and the drawing beside the headline. */
  wide?: boolean;
}

/** A pickup in outline. Our own drawing: Ford's logo and pictures are Ford's. */
const TRUCK = html`<svg class="truck" viewBox="0 0 480 170" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="M17 111V64q0-5 5-5H157L167 25q3-9 13-10 50-5 100 0 9 1 16 7L349 60q66-1 98 5 12 2 14 9h3q4 0 5 5l2 29M56 128H66M145 133H358M66 128C68 107 76 95 92 95H120C136 95 145 108 146 133M357 133C358 108 367 95 383 95H411C427 95 436 108 437 133"/>
<path d="M175 59 182 31q1-6 8-6 24-2 48-2V59ZM250 23q14 0 26 2 7 1 12 5l39 34q2 3-2 3H308q-5 0-8-4t-8-4H250Z"/>
<path fill="var(--navy)" d="M311 49h14q6 0 6 6v6q0 5-5 5H315q-5 0-5-5V50q0-1 1-1ZM166 139H350l-5 6H171Z"/>
<path d="M17 69h7q4 0 4 4v22q0 4-4 4H17M56 111H10q-4 0-4 4v9q0 4 4 4H56ZM437 133l34-3q6-1 6-6V112q0-4-4-4H443M461 75H441q-6 0-6 6v13q0 6 6 6H463"/>
<g stroke-width="1.4"><path d="M160 59V133M167 59V125q0 5 5 5H237q5 0 5-5V23M247 23V125q0 5 5 5H331q5 0 5-5L339 66"/>
<path d="M28 83H160M167 83H337M341 83 435 85M61 128C63 103 74 90 91 90H121C138 90 150 104 151 133M352 133C353 104 365 90 382 90H412C429 90 441 104 442 133M173 120H330M22 64H156M349 65q58-1 94 6M461 74l3 34M463 83h6M463 91h7M464 99h7"/>
<path d="M181 72h17v5H181ZM254 72h17v5H254ZM461 82H446q-4 0-4 4v3q0 4 4 4H462M453 115h13v7H452ZM14 119H48"/></g>
<g id="w"><circle cx="106" cy="134" r="32"/><circle cx="106" cy="134" r="22"/><g transform="translate(106 134)" stroke-width="1.4"><circle r="5"/><path d="M-2 -5L-4 -20M2 -5L4 -20M3 -4L15 -13M5 -1L19 -7M5 1L19 7M3 4L15 13M2 5L4 20M-2 5L-4 20M-3 4L-15 13M-5 1L-19 7M-5 -1L-19 -7M-3 -4L-15 -13"/></g></g><use href="#w" x="291"/>
<path d="M2 167H478" opacity=".45"/>
</svg>`;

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
<title>${title} · FordPass MCP</title>
<link rel="stylesheet" href="/style.css">
</head>
<body${options.wide && html` class="wide"`}>
<p class="banner">Unofficial. Not made by, affiliated with or endorsed by Ford Motor Company.</p>
<header><a href="/">FordPass MCP</a></header>
<main>
<div class="hero"><div>
<h1>${options.heading ?? title}</h1>
${options.lede && html`<p>${options.lede}</p>`}
</div>${options.wide && TRUCK}</div>
<div class="sheet">
${body}
</div>
</main>
<footer><p><a href="/source">Source code</a></p>Ford and FordPass are trademarks of Ford Motor Company, used here only to say what this works with.</footer>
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
  --navy: light-dark(#00095b, #050d33);
  --on-navy: #ffffff;
  --soft-navy: #c3d3f7;
  --paper: light-dark(#f1f4f9, #0a1022);
  --card: light-dark(#ffffff, #131b33);
  --ink: light-dark(#0b1537, #e8edfa);
  --quiet: light-dark(#55607c, #a3afcb);
  --line: light-dark(#dae1ed, #2a3556);
  --accent: light-dark(#0b5fd8, #7fb0ff);
  --on-accent: light-dark(#ffffff, #051030);
  --tint: light-dark(#e6effd, #1b2a52);
  --warn: light-dark(#8a4b00, #f5bd6b);
  --warn-bg: light-dark(#fff4e0, #33280f);
  --bad: light-dark(#b3221a, #ffa097);
  --bad-bg: light-dark(#fdeceb, #3a1a1c);
  --good: light-dark(#12683a, #7fd8a3);
  --good-bg: light-dark(#e2f5ea, #12321f);
  font: 1rem/1.55 ui-sans-serif, system-ui, sans-serif;
}
* { box-sizing: border-box; }
body { --width: 42rem; --edge: max(1.25rem, (100% - var(--width)) / 2); margin: 0; background: var(--paper); color: var(--ink); min-height: 100dvh; display: flex; flex-direction: column; }
body.wide { --width: 68rem; }
.banner { margin: 0; max-width: none; padding: .4rem 1.25rem; background: var(--tint); color: var(--ink); font-size: .8125rem; line-height: 1.4; text-align: center; }
header { background: var(--navy); color: var(--on-navy); padding: 1.25rem var(--edge) 0; font-weight: 650; letter-spacing: -.01em; }
header a { color: inherit; text-decoration: none; }
.hero { background: var(--navy); color: var(--on-navy); padding: 2.25rem var(--edge) 3.75rem; display: flex; gap: 2rem 3rem; align-items: center; justify-content: space-between; }
.hero > div { min-width: 0; overflow-wrap: anywhere; }
.hero p { margin: 0; color: var(--soft-navy); max-width: 54ch; }
.hero a { color: inherit; }
.truck { display: none; flex: 0 1 26rem; min-width: 0; color: #8db4ff; }
.sheet { background: var(--paper); border-radius: 1.75rem 1.75rem 0 0; margin-top: -1.75rem; padding: 1.75rem var(--edge) 1rem; }
footer p { margin: 0 0 .5rem; }
footer { margin-top: auto; padding: 1.5rem var(--edge); color: var(--quiet); font-size: .8125rem; }
h1 { font-size: clamp(1.75rem, 6vw, 2.5rem); line-height: 1.12; letter-spacing: -.025em; margin: 0 0 .75rem; text-wrap: balance; }
h2 { font-size: 1.2rem; line-height: 1.3; letter-spacing: -.012em; margin: 0 0 .6rem; }
h3 { font-size: 1.05rem; line-height: 1.35; margin: 0 0 .5rem; }
p { margin: 0 0 1rem; max-width: 62ch; }
a { color: var(--accent); }
section, ol.steps > li { background: var(--card); border: 1px solid var(--line); border-radius: 1.25rem; padding: 1.35rem; margin: 0 0 1rem; }
.quiet { color: var(--quiet); }
.small { font-size: .875rem; }
.pill { display: inline-block; border-radius: 99px; padding: .15rem .65rem; font-size: .8125rem; font-weight: 600; background: var(--tint); }
.pill.good { background: var(--good-bg); color: var(--good); } .pill.bad { background: var(--bad-bg); color: var(--bad); } .pill.warn { background: var(--warn-bg); color: var(--warn); }
.notice { border-color: transparent; background: var(--warn-bg); }
.message { border-radius: 1rem; padding: .8rem 1.1rem; max-width: none; font-weight: 550; }
.message.error { background: var(--bad-bg); color: var(--bad); } .message.done { background: var(--good-bg); color: var(--good); }
label { display: block; font-weight: 600; margin-bottom: .35rem; }
select, textarea {
  width: 100%; font: inherit; color: inherit; background: var(--paper); border: 1px solid var(--quiet); border-radius: .85rem; padding: .65rem .85rem; margin-bottom: 1rem;
}
textarea { min-height: 6rem; resize: vertical; font: .875rem/1.5 ui-monospace, monospace; }
button, .button {
  display: inline-block; font: inherit; font-weight: 600; min-height: 2.75rem; padding: .55rem 1.35rem; border-radius: 99px; border: 1px solid var(--accent);
  background: var(--accent); color: var(--on-accent); cursor: pointer; text-decoration: none; text-align: center;
}
button.plain, .button.plain { background: transparent; color: var(--accent); }
button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
button:hover, .button:hover { filter: brightness(1.1); }
button.plain:hover, .button.plain:hover { background: var(--tint); filter: none; }
button.danger:hover { background: var(--bad-bg); filter: none; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
header :focus-visible { outline-color: var(--on-navy); }
.actions { display: flex; flex-wrap: wrap; gap: .75rem; }
.actions.wide > * { flex: 1 1 10rem; }
ul.rows { list-style: none; margin: 0 0 1rem; padding: 0; }
ul.rows > li { display: flex; flex-wrap: wrap; gap: .5rem 1rem; margin: 0; align-items: center; justify-content: space-between; padding-block: .8rem; border-top: 1px solid var(--line); }
ul.rows > li:first-child { border-top: 0; }
ul.rows > li > div { flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
.check { display: flex; gap: .75rem; align-items: center; font-weight: 400; margin: 0; padding-block: .5rem; min-height: 2.75rem; cursor: pointer; }
.check input { width: 1.2rem; height: 1.2rem; accent-color: var(--accent); flex: none; }
.inline { display: flex; flex-wrap: wrap; gap: .35rem .75rem; align-items: center; }
.inline label { flex: 1 0 100%; margin: 0; }
.inline select { flex: 1 1 12rem; width: auto; margin: 0; }
.secret { display: block; user-select: all; font: .95rem/1.5 ui-monospace, monospace; overflow-wrap: anywhere; background: var(--paper); border: 1px solid var(--line); border-radius: .85rem; padding: .75rem .9rem; margin-bottom: 1rem; }
pre.secret { margin-top: 0; white-space: pre-wrap; }
ol, ul { padding-left: 1.3rem; margin: 0 0 1rem; } li { margin-bottom: .6rem; } ol li::marker { font-weight: 650; color: var(--quiet); }
ol.steps { list-style: none; padding: 0; margin: 0; counter-reset: step; }
ol.steps > li { counter-increment: step; }
ol.steps > li > h3 { display: flex; gap: .75rem; align-items: center; margin-bottom: .75rem; }
ol.steps > li > h3::before {
  content: counter(step); flex: none; width: 2rem; height: 2rem; border-radius: 50%; display: grid; place-items: center; font-size: 1rem; background: var(--navy); color: var(--on-navy);
}
ol.steps > li > :last-child, ol.steps form > :last-child, section > :last-child, section form > :last-child, section dd:last-child { margin-bottom: 0; }
textarea + .small { margin-top: -.5rem; }
dl { margin: 0; } dl.modes-help { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 1rem 1.5rem; } dl.modes-help dd { margin-bottom: 0; } dt { font-weight: 650; } dd { margin: .15rem 0 1rem; }
kbd { font: 600 .85em ui-monospace, monospace; border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 5px; padding: .1em .4em; background: var(--paper); }
.keys { white-space: nowrap; }
code { font: .9em ui-monospace, monospace; overflow-wrap: anywhere; }
details { margin-top: 1rem; }
summary { cursor: pointer; font-weight: 600; padding-block: .6rem; color: var(--accent); }
summary.bad { color: var(--bad); }
details form { margin-top: .5rem; }
figure { margin: 0 0 1.25rem; }
figcaption { margin-top: .5rem; color: var(--quiet); font-size: .875rem; }
.panel { background: #1f2024; color: #d5d7de; border-radius: .85rem; padding-bottom: 3.4rem; font: .8125rem/1.4 ui-sans-serif, system-ui, sans-serif; overflow: hidden; }
.panel p, .panel ul { margin: 0; padding: 0; list-style: none; max-width: none; }
.panel .tabs { display: flex; gap: 1.1rem; padding: 0 .9rem; background: #2a2b30; white-space: nowrap; }
.panel .tabs span { padding-block: .5rem; border-bottom: 2px solid transparent; }
.panel .tabs .on { color: #a8c7fa; border-color: #a8c7fa; }
.panel li { display: flex; justify-content: space-between; gap: 1rem; margin: 0; padding: .35rem .9rem; border-top: 1px solid #33353b; font-family: ui-monospace, monospace; }
.panel .hit { position: relative; background: #2d3f63; color: #ff9d95; font-weight: 600; }
.panel .menu { position: absolute; left: 6.5rem; top: 1.5rem; display: flex; background: #35373e; color: #f1f2f5; border-radius: .5rem; box-shadow: 0 6px 18px #0009; font: 500 .8125rem/1.4 ui-sans-serif, system-ui, sans-serif; }
.panel .menu span { padding: .45rem .9rem; }
.panel .menu .on { background: #a8c7fa; color: #0b1a3a; border-radius: 0 .5rem .5rem 0; }
.code { padding: 0; overflow: hidden; }
.code pre { margin: 0; padding: 1rem 0; overflow-x: auto; font: .8125rem/1.6 ui-monospace, monospace; tab-size: 2; }
.code code { display: block; width: max-content; min-width: 100%; font: inherit; overflow-wrap: normal; counter-reset: line; }
.code a { display: block; padding-right: 1.25rem; color: inherit; text-decoration: none; counter-increment: line; }
.code a::before { content: counter(line); display: inline-block; width: 3.5rem; margin-right: 1rem; text-align: right; color: var(--quiet); }
.code a:target { background: var(--warn-bg); }
.files { columns: 18rem; column-gap: 2rem; }
.files ul { list-style: none; padding: 0; margin: 0 0 1.25rem; }
.files li { margin: 0; break-inside: avoid; }
.files li a { display: block; padding-block: .45rem; font: .9rem/1.4 ui-monospace, monospace; overflow-wrap: anywhere; }
.files h3 { margin: 0 0 .2rem; color: var(--quiet); font-size: .875rem; break-after: avoid; }
dl.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 1rem 1.5rem; margin-bottom: 1rem; } dl.facts dd { margin-bottom: 0; overflow-wrap: anywhere; }
fieldset { border: 0; margin: 1.25rem 0; padding: 0; min-width: 0; }
legend { padding: 0; font-weight: 650; color: var(--quiet); font-size: .875rem; }
.choice { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; justify-content: space-between; padding-block: .7rem; border-bottom: 1px solid var(--line); }
.choice > div:first-child { flex: 1 1 14rem; }
.choice .pill { margin-left: .2rem; white-space: nowrap; }
.modes { display: flex; flex: 0 0 auto; background: var(--paper); border: 1px solid var(--line); border-radius: 99px; padding: 3px; }
.modes label { position: relative; margin: 0; min-width: 4.6rem; padding: .5rem .75rem; border-radius: 99px; text-align: center; font-size: .9375rem; line-height: 1.4; cursor: pointer; }
.modes input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.modes label:hover { background: var(--tint); }
.modes label:has(:checked) { background: var(--accent); color: var(--on-accent); }
.modes label:has([value=off]:checked) { background: var(--quiet); color: var(--card); }
.modes label:has(:focus-visible) { outline: 3px solid var(--accent); outline-offset: 2px; }
.picker { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0 0 1.25rem; }
.picker legend { margin-bottom: .6rem; }
.picker label { position: relative; display: flex; align-items: center; min-height: 2.75rem; margin: 0; padding: .4rem 1rem; border: 1px solid var(--line); border-radius: 99px; background: var(--paper); font-size: .9375rem; cursor: pointer; }
.picker input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.picker label:hover { background: var(--tint); }
.picker label:has(:checked) { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.picker label:has(:focus-visible) { outline: 3px solid var(--accent); outline-offset: 2px; }
.agent h4 { margin: 1.5rem 0 .5rem; }
.agent li > .secret { margin: .5rem 0 0; }
.agent > :last-child { margin-bottom: 0; }
@media (forced-colors: active) { .modes label:has(:checked), .picker label:has(:checked) { outline: 2px solid; } }
@media (min-width: 60rem) {
  .truck { display: block; }
  .columns { display: grid; gap: 0 1.25rem; align-items: start; }
  .sign-in { grid-template-columns: minmax(0, 1fr) 20rem; }
  .sign-in > :first-child { grid-area: 1 / 2; }
  .settings { grid-template: auto 1fr / 23rem minmax(0, 1fr); }
  .settings > .main { grid-area: 1 / 2 / span 2; }
}
`;
