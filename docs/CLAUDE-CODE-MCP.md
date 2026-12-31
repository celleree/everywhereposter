# Claude Code: scoped EverywherePoster publishing

This is a release candidate, not a claim that the feature is live. It keeps the existing ChatGPT OAuth and legacy API-key connections intact. Claude Code uses a separate workspace OAuth client, with authorization-code PKCE, short-lived access, refresh, and revocable grants. It does not receive an Anthropic credential, an EverywherePoster API key, or social-network tokens.

## Optional Claude plugin

The [EverywherePoster plugin](../plugins/everywhereposter/README.md) adds drafting, account and media selection, previews, and approved submissions. Load it in Claude Code with `claude --plugin-dir ./plugins/everywhereposter` from the repository root. The connected commands use the user-scoped OAuth entry below. The plugin deliberately omits a second server configuration because the client belongs to a workspace and requires a masked secret prompt.

To build the [uploadable ZIP](https://claude.com/docs/plugins/build) from a committed revision, run from the repository root with a clean checkout. Use a new output path.

```sh
git archive --format=zip --add-file=LICENSE -o ../everywhereposter.zip HEAD:plugins/everywhereposter
unzip -t ../everywhereposter.zip
claude plugin validate --strict ./plugins/everywhereposter
```

Check that all five commands appear with `claude --plugin-dir ../everywhereposter.zip`. Try a draft without a connection. In an isolated test workspace, request a preview with ambiguous account names and check that Claude clarifies the destination. Verify that preview stops at the browser link and that edits require a new review.

## Connect and use

1. Update Claude Code to a current version. In EverywherePoster, a workspace admin opens **Settings → Claude Code → Set up Claude Code**.
2. Run the copied command. It uses the normal restricted MCP endpoint (`/api/mcp-oauth` on the hosted app), user scope in Claude Code, and local callback port 48167. Paste the client secret only into Claude Code's masked prompt, not into the command, chat, or shell history.
3. Run `claude mcp login everywhereposter` or authenticate using `/mcp`. In the browser, sign in to the workspace that created the credential and approve the displayed scopes. Run `claude mcp list` to confirm connection. If the callback fails, confirm the CLI is current and port 48167 is available on the same machine; do not substitute an arbitrary redirect URL.
4. Ask Claude to list your connected accounts and preview the post. For images or videos, upload the file to the EverywherePoster Media Library first, then have Claude use `list_recent_media` to select its ID. Claude Code does not directly upload a local file in this first release.
5. Open the returned EverywherePoster approval link and review all destination accounts, captions, attachments, options and timing. Choose **Approve this batch** only when they match. Return to Claude Code and tell it to publish. The server refuses to publish without the matching browser approval, even if Claude sends `confirmed: true`. Changes require a fresh preview and approval. A preview expires after 15 minutes.
6. `queued` or `scheduled` is an EverywherePoster receipt, not a public post URL or provider confirmation. For `pending_or_uncertain`, inspect EverywherePoster before retrying; repeated use of the same preview cannot queue a duplicate. Standard post entitlements and provider-specific requirements still apply.

To disconnect one user, revoke Claude Code in **Settings → Approved Apps**. Workspace admins can replace the Claude Code credential under **Settings → Claude Code** to revoke that workspace's Claude grants and require reconnecting. It does not rotate ChatGPT's client. The new secret is only provided at issuance. Remove the old CLI entry with `claude mcp remove everywhereposter --scope user` and run the new setup command.

## Verification and rollout

- Run the focused authorization, refresh, publishing, discovery, transport, and advanced-automation-entitlement suites. Test cross-workspace rejection, browser identity binding, changed/expired/replayed preview, credential replacement, and ChatGPT compatibility.
- Optional real terminal interoperability (WSL/Linux, installed Claude Code, no Anthropic login or social account needed): from `postiz-app`, run `EP_CLAUDE_BIN="$(command -v claude)" node tests/copy-generation/fixtures/claude-code-smoke.cjs`. The fixture uses a temporary CLI profile, a loopback sandbox, test-only app credentials, and a simulated consent page. It does not publish.
- Run the synthetic approval/setup UI checks with `EP_CLAUDE_BROWSER=1 pnpm exec playwright test tests/browser/claude-code-approval.spec.ts --project=desktop-chromium --project=phone-chromium` from `postiz-app`. The browser fixture never submits a social post.
- For full local delivery verification, run the same terminal smoke with `EP_LOCAL_TEST_DB`, `EP_LOCAL_TEST_REDIS`, `EP_LOCAL_TEST_TEMPORAL` and `EP_TEST_PRISMA` set to disposable loopback services and a Prisma client generated from this checkout. Apply the committed migrations to the disposable database first. Use an isolated Temporal dev server with text search attributes `postId` and `organizationId`, and have FFmpeg available for the generated test video. The test uses the real publishing workflow and provider adapter, but rewrites every provider call to a local simulated endpoint. It never uses a social account or makes a public post.
- Before rollout, independently review the exact draft HEAD, then run the browser consent, preview and approval flow in a nonproduction workspace with Redis and Postgres. A dry run does not require an actual social post. Report real provider acceptance as unverified unless a separate provider-side test is deliberately authorized; do not infer it from the queue receipt. No production rollout, plan changes or live test posts are part of this draft work.
