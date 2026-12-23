/** The pages at /source, which show the code that this Worker was built from. The static files next to them hold a copy for Git at /source.git. */
import type { Env } from "./env";
import { type Html, html, page, redirect } from "./html";

/** What scripts/publish-source.mjs wrote. */
interface Source {
  commit: string;
  /** Whether the files were changed after that commit. */
  changed: boolean;
  files: string[];
}

/** It never changes within a version, so it is read once. */
let source: Source | undefined;

const load = async (env: Env): Promise<Source> => (source ??= (await (await env.ASSETS.fetch(`${env.PUBLIC_ORIGIN}/source.json`)).json()) as Source);

/** Where `git clone` gets the code. */
const REPOSITORY = "https://github.com/ianjwhite99/fordpass-mcp.git";

/** Where to look first, and why. */
const HIGHLIGHTS: [string, string][] = [
  ["src/user.ts", "What is stored about a user, and who can open Ford's tokens"],
  ["src/crypto.ts", "The encryption"],
  ["src/ford/api.ts", "Everything that is sent to a vehicle"],
  ["docs/how-it-works.md", "The design and its limits, in words"],
];

export async function sourcePage(path: string, env: Env): Promise<Response> {
  // Git's own requests find static files first. This is for a person who opens the repository's address.
  if (/^\/source(\.git)?\/?$/.test(path) && path !== "/source") return redirect("/source");
  const s = await load(env);
  if (path === "/source") return overview(s, env);
  const name = path.slice("/source/".length);
  if (!s.files.includes(name)) return page("Page not found", html`<p>There is no such file.</p><p><a class="button plain" href="/source">See all files</a></p>`, { status: 404 });
  // The free plan allows 10 ms of CPU time a request, which a page with thousands of links could exceed.
  if (name === "package-lock.json") return redirect(`/source-text/${name}.txt`);
  const text = await (await env.ASSETS.fetch(`${env.PUBLIC_ORIGIN}/source-text/${name}.txt`)).text();
  return page(name, html`
<p><a href="/source">All files</a></p>
<section class="code"><pre tabindex="0" aria-label="${name}"><code>${lines(text)}</code></pre></section>`, { wide: true });
}

/** Each line links to itself. */
const lines = (text: string): Html[] => text.replace(/\n$/, "").split("\n").map((line, i) => html`<a id="L${i + 1}" href="#L${i + 1}">${line || " "}</a>`);

function overview(s: Source, env: Env): Response {
  const { id, timestamp } = env.VERSION;
  const folders = Map.groupBy(s.files, (name) => name.slice(0, name.lastIndexOf("/") + 1));
  return page("Source code", html`
<section>
<h2>Running now</h2>
<dl class="facts">
<div><dt>Deployed</dt><dd class="quiet">${deployed(timestamp)}</dd></div>
<div><dt>Built from commit</dt><dd class="quiet"><code>${s.commit.slice(0, 12)}</code>${s.changed && ", with changes that weren't committed"}</dd></div>
${id && html`<div><dt>Cloudflare version</dt><dd class="quiet"><code>${id}</code></dd></div>`}
</dl>
<p class="quiet">The build that deploys this server also puts these files here. A page can't prove that, though: whoever runs a server could show other code than it runs. To be sure, run your own copy.</p>
</section>
<section>
<h2>Get a copy</h2>
<code class="secret">git clone ${REPOSITORY}</code>
<p>Then follow the <a href="/source/docs/deploy.md">deployment guide</a>. It is free to use and change under the <a href="/source/LICENSE">Apache 2.0 license</a>.</p>
</section>
<section>
<h2>Where to look first</h2>
<ul class="rows">${HIGHLIGHTS.filter(([name]) => s.files.includes(name)).map(([name, why]) => html`<li><div><a href="/source/${name}"><code>${name}</code></a><br><span class="quiet small">${why}</span></div></li>`)}</ul>
</section>
<section>
<h2>All files</h2>
<div class="files">${[...folders].map(([folder, names]) => html`<h3>${folder || "Top folder"}</h3>
<ul>${names.map((name) => html`<li><a href="/source/${name}">${name.slice(folder.length)}</a></li>`)}</ul>`)}</div>
</section>`, { lede: "This is the code that this server was built from.", wide: true });
}

function deployed(timestamp: string): string {
  const at = new Date(timestamp);
  return Number.isNaN(at.getTime()) ? "Unknown" : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
