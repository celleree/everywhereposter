# Claude apps: custom EverywherePoster connector

This is a release candidate, not a claim that the feature is live. It keeps the existing ChatGPT OAuth, Claude Code, and legacy API-key connections intact. Claude on the web, Desktop, mobile, and Cowork uses a separate workspace OAuth client from Claude Code. The connection uses authorization-code PKCE, short-lived access, refresh, and revocable grants. It does not receive an Anthropic credential, an EverywherePoster API key, or social-network tokens.

## What Claude requires

Current Anthropic connector documentation is the source for this design:

- [Authentication for connectors](https://claude.com/docs/connectors/building/authentication)
- [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted)
- [Build an MCP server for Claude](https://claude.com/docs/connectors/building/index)

Those pages say Claude custom connectors use Streamable HTTP, start OAuth from a `401` with a `resource_metadata` pointer, and identify the client in one of three ways: Claude’s Client ID Metadata Document, Dynamic Client Registration, or an OAuth client the customer registers and enters as **Your own OAuth client**. Anthropic’s connector docs list `https://claude.ai/api/mcp/auth_callback` as the hosted Claude redirect. EverywherePoster registers that exact URI. It is **pending a real nonproduction Claude connection test** and is not confirmed by a live host callback. Claude Code is a separate loopback client and is documented in [CLAUDE-CODE-MCP.md](CLAUDE-CODE-MCP.md).

EverywherePoster keeps the existing confidential-client design used by ChatGPT and Claude Code: a workspace admin issues a client ID and secret, the token endpoint authenticates with `client_secret_post`, and redirect URIs must match a registered value. Custom connectors never use Anthropic-held directory credentials, so each customer enters this workspace client. Dynamic Client Registration and CIMD are not enabled: both normally register Claude as a public client, while this authorization server currently requires a confidential client secret. Adding unrestricted registration would also create a new client on every fresh Claude connection.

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
| Claude redirect URI | `https://claude.ai/api/mcp/auth_callback` (pending a real nonproduction connection test) |
| Transport | Streamable HTTP |

Do not advertise `offline_access`. Claude appends that scope only when authorization-server metadata lists it. Refresh tokens are issued with the existing grant lifecycle.

## Connect and use

1. In EverywherePoster, a workspace admin opens **Settings → Claude → Set up Claude**. Copy the MCP URL, Client ID, and the Client Secret shown once.
2. In Claude, add a custom connector by URL. On Free, Pro, Max, or Ultra, use the Connectors directory and **Add custom connector**. On Team or Enterprise, an Owner adds it under organization connectors; members then connect with their own EverywherePoster account. Enter `https://app.everywhereposter.com/api/mcp-oauth`.
3. Choose OAuth. For the OAuth client, choose **Your own OAuth client** and enter the Client ID and Client Secret. If Claude asks for a redirect URI, use `https://claude.ai/api/mcp/auth_callback`. That URI remains pending a real nonproduction connection test. Do not choose automatic registration or Claude’s published identity; this server does not offer those methods.
4. Connect, sign in to the workspace that created the credential, and approve **Read your connected social accounts** and publishing permission.
5. Ask Claude to list connected accounts and preview the post. For images or videos, upload the file to the EverywherePoster Media Library first, then have Claude use `list_recent_media`. This connector does not upload a local Claude attachment.
6. Open the returned EverywherePoster approval link and review all destination accounts, captions, attachments, options and timing. Choose **Approve this batch** only when they match. Return to Claude and tell it to publish. The server refuses to publish without the matching browser approval, even if Claude sends `confirmed: true`. Changes require a fresh preview and approval. A preview expires after 15 minutes.
7. `queued` or `scheduled` is an EverywherePoster receipt, not a public post URL or provider confirmation. For `pending_or_uncertain`, inspect EverywherePoster before retrying.

To disconnect one user, revoke Claude in **Settings → Approved Apps**. Workspace admins can replace the Claude credential under **Settings → Claude** to revoke that workspace’s Claude connector grants and require reconnecting. Replacing it does not rotate ChatGPT, Claude Code, or Grok Bot clients. The new secret is shown only at issuance.

Any customer workspace admin can create this client. The owner’s own workspace is not required.

## Publishing safety

Claude custom connectors do not use ChatGPT’s host confirmation contract. Publishing therefore uses the same EverywherePoster browser approval gate as Claude Code: `prepare_post` returns an approval URL, and `publish_post` requires that exact signed-in user, workspace, grant, and preview to be approved in the browser. There is no strong reason to weaken that gate for Claude apps.

## Verification and rollout

- Run the focused authorization, refresh, publishing, discovery, transport, and advanced-automation-entitlement suites. Test Claude connector redirect rejection, cross-workspace rejection, browser identity binding, changed/expired/replayed preview, credential replacement, ChatGPT compatibility, and Claude Code compatibility.
- Run the synthetic approval/setup UI checks with `EP_CLAUDE_BROWSER=1 pnpm exec playwright test tests/browser/claude-code-approval.spec.ts --project=desktop-chromium --project=phone-chromium` from `postiz-app`. The browser fixture never submits a social post.
- Before rollout, independently review the exact draft HEAD, then run browser consent, preview and approval in a nonproduction workspace with Redis and Postgres. A dry run does not require an actual social post. Report real Claude connection and provider acceptance as unverified unless a human completes those tests. No production rollout, plan changes or live test posts are part of this draft work.
- After an approved deployment, a human must add the custom connector in Claude, complete consent, list accounts, prepare a preview, approve it in EverywherePoster, and only then consider a separately authorized publishing test.

### Nonproduction Claude connection checklist

The registered Claude redirect URI is not confirmed until this manual test succeeds in a nonproduction workspace:

1. Create the Claude workspace client under **Settings → Claude**.
2. Add the custom connector in Claude with that Client ID and Client Secret.
3. Start Connect and record the exact `redirect_uri` Claude sends.
4. Confirm it is exactly `https://claude.ai/api/mcp/auth_callback`. If Claude sends another URI, stop and register that exact value before asking customers to connect.
5. Complete consent, list accounts, prepare a preview, and approve it in EverywherePoster.
6. Do not publish a live social post unless that publishing test is separately authorized.

## Open decisions

- Whether to add restricted Dynamic Client Registration or CIMD later so customers can connect without creating a workspace client. That would require public-client token authentication and a separate security review.
- Whether to submit EverywherePoster to Anthropic’s Connectors Directory. Custom connectors already let any customer add the server by URL. A directory listing is a separate Anthropic review and is not required for this setup.
