# EverywherePoster for Claude

Turn one source into copy for several social accounts. Try this in a new conversation with the plugin enabled.

> Use EverywherePoster to draft a LinkedIn post and an Instagram caption from these notes. Our neighborhood repair café fixed 42 bicycles on Saturday. Next month we need three more volunteer mechanics.

Drafts stay in the conversation. You can paste the result into [Create](https://app.everywhereposter.com/create) or use Claude Code to prepare a review link for your connected accounts.

## Load the plugin

- **Claude Chat or Cowork** — Open [Your plugins](https://claude.ai/customize/plugins/yours), choose **Add → Upload plugin**, and select the ZIP. Use the drafting workflow here. Uploading this file does not connect your workspace.
- **Claude Code** — From the folder containing the ZIP, run `claude --plugin-dir ./everywhereposter.zip` for one session. You can also pass the extracted plugin folder. Check the slash menu for `/everywhereposter:`.

## Connect Claude Code

If `everywhereposter` already appears under `/mcp`, sign in there and try `/everywhereposter:accounts`. Otherwise, a workspace admin can open [Settings](https://app.everywhereposter.com/settings) → **Claude Code** → **Set up Claude Code** if available. Run the displayed command in your terminal. Paste the secret only at the masked prompt. In Claude Code, select **everywhereposter** under `/mcp` and authorize the intended workspace. Replacing an existing credential disconnects other users.

The plugin uses that separate OAuth connection. It contains no login details or automatic tool permissions. To revoke access, use **Settings → Approved Apps** in EverywherePoster.

## Try a post in Claude Code

| Command | Example |
| --- | --- |
| `/everywhereposter:draft` | Turn the repair café notes into a volunteer appeal for LinkedIn. |
| `/everywhereposter:accounts` | Which LinkedIn pages can I use? |
| `/everywhereposter:media` | Find the photo called workshop.jpg in my Media Library. |
| `/everywhereposter:preview` | Preview the appeal with workshop.jpg on our repair café LinkedIn page for next Friday at 9 AM Pacific. |
| `/everywhereposter:publish` | I approved that batch in EverywherePoster. Schedule it exactly as reviewed. |

Upload local files to the [Media Library](https://app.everywhereposter.com/media) first. Open the preview link, verify every account, attachment, caption, setting and time, then select **Approve this batch**. Return to the same conversation to submit. Changes or expiry after 15 minutes require a new review.

Check EverywherePoster for delivery. A queue or schedule receipt only confirms submission to EverywherePoster. If the result is uncertain, check the Calendar before trying again.
