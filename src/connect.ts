/** How to add this server to each agent. The names of buttons and files are those in each app's own help pages. */
import { type Html, html } from "./html";

interface AgentGuide {
  id: string;
  name: string;
  /** `address` is the server's own address, ending in /mcp. */
  steps(address: string): Html;
}

const address = (text: string): Html => html`<code class="secret">${text}</code>`;
const json = (value: object): Html => html`<pre class="secret">${JSON.stringify(value, null, 2)}</pre>`;
const link = (url: string, text: string): Html => html`<a href="${url}" target="_blank" rel="noreferrer noopener">${text}</a>`;

/** For apps that aren't known to show the question of "Ask me" themselves. See docs/how-it-works.md. */
const asksInChat = html`<p class="quiet small"><strong>If you set a command to Ask me:</strong> this app may ask you in the chat instead of in a popup, and this site can't check that it did. For a command that should never be used, choose Off.</p>`;

/**
 * The desktop app would otherwise sign in through cursor.com, which forwards to another host. Chrome doesn't allow
 * that after our consent form. With an ID set, the app takes the answer on the user's computer. This ID is Cursor's own.
 */
const CURSOR_CLIENT_ID = "https://cursor.com/oauth/mcp-client.json";

export const AGENTS: AgentGuide[] = [
  {
    id: "claude", name: "Claude app",
    steps: (url) => html`<ol>
<li>Open ${link("https://claude.ai/customize/connectors", "Claude's connectors page")}.</li>
<li>Select <strong>Add</strong>, then <strong>Add custom connector</strong>.</li>
<li>Paste this address, select <strong>Continue</strong>, then <strong>Add</strong>.${address(url)}</li>
<li>Select <strong>Connect</strong>. This site opens.</li>
</ol>
<p class="quiet small">On a Team or Enterprise plan, an owner has to add it first. Then you only select Connect.</p>
<p class="quiet small"><strong>If you set a command to Ask me:</strong> Claude shows the question with buttons in your chat.</p>`,
  },
  {
    id: "claude-code", name: "Claude Code",
    steps: (url) => html`<p>Run these two commands in a terminal. The second one opens this site.</p>
${address(`claude mcp add --transport http --scope user fordpass ${url}`)}
${address("claude mcp login fordpass")}
<p class="quiet small"><strong>If you set a command to Ask me:</strong> Claude Code shows the question in your session.</p>`,
  },
  {
    id: "chatgpt", name: "ChatGPT",
    steps: (url) => html`<ol>
<li>Open ${link("https://chatgpt.com/plugins", "ChatGPT's plugins page")}.</li>
<li>Select the plus button, then <strong>Add custom MCP server</strong>.</li>
<li>Enter a name, such as FordPass, and paste this address as the <strong>Server URL</strong>.${address(url)}</li>
<li>Choose <strong>OAuth</strong> for authentication. Tick <strong>I understand and want to continue</strong>, then select <strong>Create as a plugin</strong>.</li>
<li>Install the new plugin and connect it. This site opens.</li>
<li>In a chat, type <kbd>@</kbd> and choose the plugin.</li>
</ol>
<p class="quiet small">OpenAI lists this for Business, Enterprise and Edu plans, on the web only. On Business, an admin or owner has to add it.</p>
${asksInChat}`,
  },
  {
    id: "codex", name: "Codex",
    steps: (url) => html`<p>Run this command in a terminal. It opens this site by itself.</p>
${address(`codex mcp add fordpass --url ${url}`)}
<p class="quiet small">Codex's editor extension and the ChatGPT desktop app on the same computer use it too.</p>
${asksInChat}`,
  },
  {
    id: "cursor", name: "Cursor",
    steps: (url) => html`<p>Cursor's desktop app is now called Grok Build. The steps work for both.</p>
<ol>
<li>In your home folder, open the file <code>.cursor/mcp.json</code>, or create it.</li>
<li>Paste this. If the file lists other servers already, add only the <code>fordpass</code> part.${json({ mcpServers: { fordpass: { url, auth: { CLIENT_ID: CURSOR_CLIENT_ID } } } })}</li>
<li>Save the file and restart the app.</li>
<li>Open <strong>Customize</strong>, then <strong>MCPs</strong>, and sign in to fordpass. This site opens.</li>
</ol>
<p class="quiet small">Keep the <code>auth</code> part. Without it, signing in can get stuck in Chrome and Edge.</p>
${asksInChat}`,
  },
  {
    id: "vscode", name: "VS Code",
    steps: (url) => html`<p>This needs GitHub Copilot in VS Code.</p>
<ol>
<li>Press <span class="keys"><kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd></span>, or <span class="keys"><kbd>Cmd</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd></span> on a Mac, and run <strong>Chat: Open Customizations</strong>.</li>
<li>Select <strong>MCP Servers</strong>, then <strong>Add Server</strong> (+) in the <strong>User</strong> group.</li>
<li>Choose <strong>HTTP</strong> and paste this address.${address(url)}</li>
<li>Enter <code>fordpass</code> as the ID. Select <strong>Global</strong>, then <strong>Copilot Global</strong>.</li>
<li>When VS Code asks, trust the server and sign in. This site opens.</li>
</ol>
${asksInChat}`,
  },
  {
    id: "custom", name: "Custom",
    steps: (url) => html`<p>For any other agent that can use a remote MCP server. Enter these in its settings:</p>
<dl>
<dt>Address</dt>
<dd>${address(url)}</dd>
<dt>Transport</dt>
<dd>Streamable HTTP, often just called HTTP</dd>
<dt>Sign-in</dt>
<dd>OAuth. Leave the client ID and secret empty, because the app registers itself. There is no API key.</dd>
</dl>
<p>If it uses a JSON file, this form is common. Check your app's help for the file's place and names.</p>
${json({ mcpServers: { fordpass: { type: "http", url } } })}
<p class="quiet small">The app has to finish signing in at an <code>https://</code> address or on your own computer (<code>localhost</code>). This site refuses apps that only use a link of their own, such as <code>myapp://</code>.</p>
${asksInChat}`,
  },
];

/** Lets the reader pick an agent and shows only its steps. No page runs scripts, so the style sheet does the switching. */
export const agentPicker = (origin: string): Html => html`<div class="agents">
<fieldset class="picker">
<legend>Which agent do you use?</legend>
${AGENTS.map((a, i) => html`<label><input type="radio" name="agent" id="agent-${a.id}" value="${a.id}"${i === 0 && html` checked`}>${a.name}</label>`)}
</fieldset>
${AGENTS.map((a) => html`<div class="agent for-${a.id}" role="group" aria-label="Steps for ${a.name}">
<h4>${a.name}</h4>
${a.steps(`${origin}/mcp`)}
</div>`)}
</div>`;

/** A browser that doesn't know `:has()` shows the steps of every agent, each under its name. */
export const PICKER_STYLE = `
@supports selector(:has(a)) {
  .agent, .agent h4 { display: none; }
  ${AGENTS.map((a) => `.agents:has(#agent-${a.id}:checked) .for-${a.id}`).join(", ")} { display: block; }
}
`;
