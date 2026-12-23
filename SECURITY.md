# Security

## Report a vulnerability

Please report it privately. On this repository's page on GitHub, open the **Security** tab and select **Report a vulnerability**. Don't open a public issue for it.

Say what an attacker could do, and how to reproduce it. Leave out real tokens, sign-in links, VINs and locations. Test only with your own account and vehicle, never on someone else's server.

Fixes go to the latest version on `main`. There are no maintained older versions.

## What counts

This server can unlock and start vehicles, so these matter most:

- reaching another user's account, vehicle or agents
- sending a command that its user turned off, or without the question that "Ask me" promises in the app
- getting Ford's tokens or a sign-in link out of the server
- connecting an agent, or signing a browser in, without its user's consent

The limits described in [How it works](docs/how-it-works.md) are known. The main ones are that an agent's app can send allowed commands without asking, that the server can't check a yes given in a chat, and that whoever runs a server can use the access it holds.

Problems in Ford's own services should go to Ford.
