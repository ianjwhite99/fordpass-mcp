/** Just enough of a browser for the tests: cookies, forms and redirects within the site. */
export class Browser {
  cookies = new Map();
  pages = []; // every body it saw

  constructor(origin) {
    this.origin = origin;
  }

  async request(path, init = {}) {
    const response = await fetch(new URL(path, this.origin), {
      redirect: "manual", ...init,
      headers: { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "), ...init.headers },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (/Max-Age=0/i.test(line)) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    this.pages.push(text);
    const location = response.headers.get("Location");
    return { status: response.status, headers: response.headers, text, location };
  }

  /** Follows redirects as long as they stay on this site. */
  async follow(r) {
    while (r.location && new URL(r.location, this.origin).origin === this.origin) r = await this.request(r.location);
    return r;
  }

  async get(path) {
    return this.follow(await this.request(path));
  }

  post(path, fields, headers = {}) {
    return this.request(path, { method: "POST", headers: { Origin: this.origin, "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
  }

  /** Fills in and submits the form with this action on a page, with its hidden fields. */
  async submit(page, action, fields = []) {
    const form = page.text.split("<form ").find((f) => f.includes(`action="${action}"`));
    if (!form) throw new Error(`no form for ${action} on:\n${page.text}`);
    const hidden = [...form.split("</form>")[0].matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m) => [m[1], unescape(m[2])]);
    return this.follow(await this.post(action, [...hidden, ...fields]));
  }
}

export const unescape = (s) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
