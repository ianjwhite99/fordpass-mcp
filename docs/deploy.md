# Deploy your own server

Cloudflare can build and deploy this from GitHub, so you don't need anything on your own computer. The free plan is enough for a small group of people.

You need:

- a Cloudflare account. You don't need a domain
- your own copy of this code in a GitHub repository. Get it with `git clone https://github.com/ianjwhite99/fordpass-mcp.git`

**Anyone with a FordPass account can sign in to your server once they know its address.** There is no list of allowed people, so share the address with care.

## 1. Set your address

1. In the Cloudflare dashboard, open **Workers & Pages** and find your subdomain, which ends in `.workers.dev`. Every account has its own, and **Change** next to it lets you pick another. Settle on it before the first deploy, because it is part of your server's address.
2. In your copy of `wrangler.jsonc`, set `PUBLIC_ORIGIN` to `https://fordpass.<your subdomain>.workers.dev`, with no slash at the end. `fordpass` is the `name` in the same file. The value in the repository belongs to another server.

You don't have to create any storage. The first deploy creates the KV namespace `fordpass-oauth-kv` in your account, and later deploys keep using it.

To use a domain in your Cloudflare account instead, such as `fordpass.example.com`:

1. Set `PUBLIC_ORIGIN` to `https://fordpass.example.com` and `workers_dev` to `false`.
2. Add `"routes": [{ "pattern": "fordpass.example.com", "custom_domain": true }]`.
3. Make sure that the hostname has no DNS record yet. The deploy creates the record and the certificate.

The server answers at one address only. If you change it later, everyone has to sign in and connect their agents again at the new one.

## 2. Connect the repository

1. In the Cloudflare dashboard, open **Workers & Pages** and select **Create application**, then **GitHub**.
2. If GitHub asks, install the **Cloudflare Workers & Pages** app for your copy of the repository only.
3. Select the repository and enter:

   | Setting | Value |
   |---|---|
   | Project name | `fordpass`, the same as `name` in `wrangler.jsonc` |
   | Production branch | `main` |
   | Build command | Leave empty |
   | Deploy command | `npx wrangler deploy` |

4. Turn off builds for other branches.
5. Select **Save and Deploy**.

From then on, every change to `main` is deployed. Until the next step is done, the site answers "This server is not set up yet."

To deploy from your own computer instead, run `npm ci` and `npm run deploy`.

## 3. Add the secret

The server needs one secret, `TOKEN_KEY`. It is one of the two keys that Ford's tokens are encrypted with. The other is held by each user's browsers and agents. Make one of 64 random letters and digits in a password manager, and keep it there. Cloudflare never shows it again, and if it is lost or changed, everyone has to sign in with Ford again. Never commit it or paste it into a chat.

1. Open the Worker, then **Settings > Variables and Secrets > Add**. Don't use the build variables: the running Worker can't see those.
2. Choose the type **Secret**, enter `TOKEN_KEY` as the name, and paste the value.
3. Select **Deploy**.

## 4. Check it

1. Open your address. A certificate error in the first few minutes usually means that the certificate is still being issued.
2. Choose your agent on that page, follow its steps and sign in. They already contain your own address, which comes from `PUBLIC_ORIGIN`. The README shows the address of another server.
3. Ask your agent for the vehicle's status before you use any command.

If signing in or reading the status fails, stop. Trying again and again could get the Ford account locked.

## Your source code is public

The server shows its code at `/source` and gives out a copy at `/source.git`, with your address, which is no secret. Only files that are committed to Git are included, and none of the history or its authors. So never commit a secret. To publish nothing, remove `build` and `assets` from `wrangler.jsonc`, and `sourcePage` from `src/web.ts`.

## Update from a version where the server could open the tokens

Before this version, `TOKEN_KEY` alone opened the saved Ford tokens. The update deletes those and ends every connection, so everyone signs in with Ford and connects their agents once more. The choices for commands stay.

An account is only updated when something reaches it, and Cloudflare can restore a Durable Object's data for 30 days. To make the old tokens worthless at once, replace `TOKEN_KEY` with a new value **before anyone signs in again**.

## If something goes wrong

- **The build fails:** read its log in the Worker's **Deployments** tab.
- **The build says that `fordpass-oauth-kv` already exists:** an earlier deploy created the namespace and then failed. Copy its ID from **Storage & databases > Workers KV** and add it in `wrangler.jsonc`, as `"id"` next to `"binding": "OAUTH_KV"`.
- **The build says that you need a `workers.dev` subdomain:** open **Workers & Pages** once and choose one, then run the build again.
- **The build fails at `publish-source.mjs`:** it needs Git and a checkout of your repository, not only the files.
- **"This server is not set up yet." doesn't go away:** `TOKEN_KEY` is missing or shorter than 32 characters, or `PUBLIC_ORIGIN` isn't a plain `https://` address. The Worker's logs say which.
- **"Wrong address.":** `PUBLIC_ORIGIN` isn't the address you opened.
- **A release is bad:** roll back under **Deployments**. This doesn't undo changes to stored data.
- **You have to stop it now:** disable the `workers.dev` address, or remove your own hostname, under **Settings > Domains & Routes**, and disconnect the repository under **Settings > Build** so that the next change doesn't add it back.

## The free plan

- KV allows 1,000 writes a day. Connecting an agent takes a few, and an agent in use all day takes about 12. Expect trouble at about 80 such agents, or sooner if several people renew access as often as [the limits](how-it-works.md#limits) allow.
- The plan allows a limited number of requests a day, and the server can't refuse a flood before it is counted. Use your own domain with a rate limiting rule in Cloudflare, or the paid plan, if that matters to you.
- The limit of 10 ms of CPU time a request hasn't been measured on Cloudflare.

Cloudflare's docs: [builds](https://developers.cloudflare.com/workers/ci-cd/builds/), [secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), [KV](https://developers.cloudflare.com/kv/), [automatic provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning).
