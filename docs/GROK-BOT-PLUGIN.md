# Grok Bot: EverywherePoster plugin/connector

This is a release candidate, not a claim that the feature is live. It keeps the existing ChatGPT OAuth, Claude Code, Claude custom connector, and legacy API-key connections intact. Grok Bot uses a separate workspace OAuth client, with authorization-code PKCE, short-lived access, refresh, and revocable grants. It does not receive a Grok or Cursor credential, an EverywherePoster API key, or social-network tokens.

## What Grok Bot requires

Current SpaceXSI / Cursor documentation is the source for this design:

- [Grok Bot MCP support](https://docs.grok.com/grok-bot/mcp)
- [Use the computer and apps](https://docs.grok.com/grok-bot/computer-and-apps)
- [Grok Build MCP: static OAuth and redirect URLs](https://docs.grok.com/build/agents-window/mcp)
- [Submit a plugin](https://grok.com/marketplace/submit-a-plugin)

Grok Bot supports Streamable HTTP, with legacy HTTP+SSE as a fallback. Authentication includes OAuth 2.1 with PKCE and refresh tokens, using either a pre-registered Client ID and Client Secret or Dynamic Client Registration. CIMD and static bearer headers are also listed. Tokens stay on the connector backend. A customer can add a custom connector from **Connect apps → Add a custom connector**, choosing **Remote HTTPS**, a server URL, and optionally an OAuth Client ID; the Client Secret field appears after the Client ID is entered.

Grok Bot’s MCP page does not publish a separate callback list. The Cursor-built Grok Build MCP page documents the static redirects used by that OAuth client:

- Web and cloud agents: `https://www.cursor.com/agents/mcp/oauth/callback`
- Desktop Grok Build callback: `http://localhost:8787/callback`

`http://localhost:8787/callback` is the desktop Grok Build callback sourced from [Grok Build MCP: static OAuth and redirect URLs](https://docs.grok.com/build/agents-window/mcp). EverywherePoster registers those two exact URIs on the Grok Bot workspace client. Both URIs are **pending a real nonproduction Grok Bot connection test** and are not confirmed by a live host callback. It does not register the `cursor://` custom-scheme callback that some Dynamic Client Registration clients have sent.

The server keeps the existing confidential-client design: a workspace admin issues a client ID and secret, the token endpoint authenticates with `client_secret_post`, and redirects must match a registered value. Dynamic Client Registration is not enabled, because Grok Bot can use a pre-registered confidential client and this authorization server currently requires a client secret.

| Field | Value |
| --- | --- |
| Canonical MCP URL / OAuth resource | `https://app.everywhereposter.com/api/mcp-oauth` |
| Protected-resource discovery | `https://app.everywhereposter.com/.well-known/oauth-protected-resource/api/mcp-oauth` |
| Authorization-server issuer | `https://app.everywhereposter.com/api` |
| Authorization-server discovery | `https://app.everywhereposter.com/.well-known/oauth-authorization-server/api` |
| Authorization endpoint | `https://app.everywhereposter.com/oauth/authorize` |
| Token endpoint | `https://app.everywhereposter.com/api/oauth/token` |
| Scopes | `accounts:read posts:write` |
| Client type / token authentication | Workspace confidential client / `client_secret_post` |
| Flow | Authorization code, S256 PKCE, refresh tokens |
| Redirect URIs | `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback` (pending a real nonproduction connection test) |
| Transport | Streamable HTTP |

The MCP URL and both discovery documents must be reachable over public HTTPS. Grok Bot and cloud agents connect from published Cursor egress IPs, not from the user’s laptop.

## Connect and use

1. In EverywherePoster, a workspace admin opens **Settings → Grok Bot → Set up Grok Bot**. Copy the MCP URL, Client ID, Client Secret, and redirect URIs.
2. In Grok Bot, open **Connect apps**, choose **Add a custom connector**, enter a name such as **EverywherePoster**, pick **Remote HTTPS**, and enter `https://app.everywhereposter.com/api/mcp-oauth`.
3. Enter the Client ID. When the Client Secret field appears, paste the secret. Do not put an EverywherePoster API key in headers or chat.
4. Add the plugin, then Authorize. Sign in to the workspace that created the credential and approve the displayed scopes.
5. Ask Grok Bot to list connected accounts and preview the post. For images or videos, upload the file to the EverywherePoster Media Library first, then have Grok Bot use `list_recent_media`.
6. Open the returned EverywherePoster approval link and review all destination accounts, captions, attachments, options and timing. Choose **Approve this batch** only when they match. Return to Grok Bot and tell it to publish. The server refuses to publish without the matching browser approval, even if the model sends `confirmed: true`. Changes require a fresh preview and approval. A preview expires after 15 minutes.
7. `queued` or `scheduled` is an EverywherePoster receipt, not a public post URL or provider confirmation. For `pending_or_uncertain`, inspect EverywherePoster before retrying.

A Bot can also be asked in chat to add the remote MCP server URL. If that path starts OAuth without a Client ID, connection will fail until the custom connector is saved with this workspace’s Client ID and Client Secret.

To disconnect one user, revoke Grok Bot in **Settings → Approved Apps**. Workspace admins can replace the Grok Bot credential under **Settings → Grok Bot** to revoke that workspace’s Grok Bot grants and require reconnecting. Replacing it does not rotate ChatGPT, Claude Code, or Claude connector clients.

Any customer workspace admin can create this client. The owner’s own workspace is not required.

## Publishing safety

Grok Bot tool approval is a host control, not EverywherePoster consent. Publishing uses the same EverywherePoster browser approval gate as Claude Code: `prepare_post` returns an approval URL, and `publish_post` requires that exact signed-in user, workspace, grant, and preview to be approved in the browser. There is no strong reason to weaken that gate for Grok Bot.

## Catalog listing

Grok Bot and Cursor have a public plugin marketplace. Customers can already add the server as a custom connector without a listing. To submit a public listing, the owner uses [Submit a plugin](https://grok.com/marketplace/submit-a-plugin). The form asks for:

| Field | Suggested value |
| --- | --- |
| Name | EverywherePoster |
| Organization | The publishing organization and handle |
| MCP server URL | `https://app.everywhereposter.com/api/mcp-oauth` |
| Description | Connect Grok Bot to an EverywherePoster workspace to list connected social accounts, preview a post, and publish or schedule only after the user approves that exact batch in EverywherePoster. |
| Where listed | Grok Bot, and Cursor if the owner wants that surface too |
| Auth | OAuth 2.1 authorization code with PKCE and refresh tokens. Pre-registered confidential client. Scopes `accounts:read posts:write`. Token authentication `client_secret_post`. Redirect URIs `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback`. |
| How to test | Create a nonproduction workspace client under **Settings → Grok Bot**, add the custom connector with that Client ID and Secret, complete consent, list accounts, prepare a preview, and approve it in EverywherePoster. Do not include a live social post unless separately authorized. |
| Logo / website | A square logo and `https://app.everywhereposter.com` if the owner wants them shown |

A listing does not replace per-workspace credentials unless a later change adds Dynamic Client Registration or a single public client. Until then, listing copy should tell each customer to create the workspace client in EverywherePoster and enter that Client ID and Secret.

Grok Build’s plugin reference also describes repository manifests for editor plugins. This remote MCP connector does not need a local plugin bundle for the custom-connector path.

## Verification and rollout

- Run the focused authorization, refresh, publishing, discovery, transport, and advanced-automation-entitlement suites. Test Grok Bot redirect allowlisting, rejection of unregistered redirects, cross-workspace rejection, browser identity binding, changed/expired/replayed preview, credential replacement, ChatGPT compatibility, and Claude Code compatibility.
- Before rollout, independently review the exact draft HEAD, then run browser consent, preview and approval in a nonproduction workspace with Redis and Postgres. A dry run does not require an actual social post. Report real Grok Bot connection and provider acceptance as unverified unless a human completes those tests. No production rollout, plan changes, catalog submission, or live test posts are part of this draft work.
- After an approved deployment, a human must add the custom connector in Grok Bot with the workspace Client ID and Secret, complete consent, list accounts, prepare a preview, approve it in EverywherePoster, and only then consider a separately authorized publishing test.
- Catalog submission remains a manual owner step after the deployed connection works.

### Nonproduction Grok Bot connection checklist

The registered Grok Bot redirect URIs are not confirmed until this manual test succeeds in a nonproduction workspace:

1. Create the Grok Bot workspace client under **Settings → Grok Bot**.
2. Add the custom connector in Grok Bot with that Client ID and Client Secret.
3. Start Authorize and record the exact `redirect_uri` Grok Bot sends.
4. Confirm it is exactly `https://www.cursor.com/agents/mcp/oauth/callback` or the desktop Grok Build callback `http://localhost:8787/callback`. If Grok Bot sends another URI, stop and register that exact value before asking customers to connect.
5. Complete consent, list accounts, prepare a preview, and approve it in EverywherePoster.
6. Do not publish a live social post unless that publishing test is separately authorized.

## Open decisions

- Whether Grok Bot’s custom-connector OAuth always sends one of the two registered redirects. If a live connection test shows another callback, register that exact URI before asking customers to connect.
- Whether to add restricted Dynamic Client Registration later so a catalog listing can connect without a customer-created client. That would require public-client token authentication and a separate security review.
- Whether the public listing should cover Grok Bot only, or Grok Bot and Cursor.
