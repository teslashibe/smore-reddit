# S’more Reddit

Rufus helps you follow conversations in your communities, draft a post, check live rules and reply to comments. Open **Rufus** in Camp Team, run `/smore-reddit` or press `Alt+Shift+R` in a local desktop session.

## Get started

Use the bundled plugin in S’more Camp, or run `sh install.sh` from a local checkout and restart the desktop app. The installer links `gui/` into your local plugins directory and leaves an existing installation alone. `sh install.sh --uninstall` removes only this checkout’s link.

1. Sign in to S’more in your browser. Enter the workspace ID from **Settings → General** for the workspace you approved.
2. Select a connected Reddit account. If the list is empty, connect Reddit in **S’more Settings → Connections**.
3. In **Trends**, load your watched list and choose a subreddit. You’ll see signals, pain points, solution requests, top-post examples, format lift and the best posting window in UTC when available. Workspace owners and admins can search for and change watched subreddits in **Settings**. Changes apply to the whole workspace.

## Write and review

Start from a trend, or open **Post** and choose a text or link post. You can write it yourself. For help from Ember, supply a topic, two to eight factual points and one to eight personal details, one per line. Review the community’s AI policy before drafting. **Check draft** resumes a pending request.

Set a posting time with a time zone within the next 30 days to score options for that time. A blank time means post now. Options appear in descending order of predicted lift, with the facts and claims checks for each. Choosing an option records the selection in S’more. Edit the text freely. For links, Rufus scores each title on its own and keeps your URL.

**Check live rules** shows allowed post types, flairs, stated account requirements and any failures reported by S’more. Checks can be partial. Read the community rules yourself. **Review post** refreshes the rules and shows the sender, destination, flair, time and exact content. Only **Publish post** or **Schedule post** approves that preview. Cancel to keep editing.

## Follow a thread

Confirmed posts appear in **Threads**. For a post you already wrote, choose **Track a post** and enter its subreddit and ID, for example `r/gardening t3_abc123`. **Tick now** checks deliveries, refreshes available metrics and collects the newest comments. Views and shares require author insights. Archived comments can lag. Recent replies from your account and comments you’ve already answered are excluded from **New**.

Replies start empty. Type, dictate with `Mod+Alt+M` using the local voice dictation plugin, or request a suggestion from Ember. The suggestion uses the post and comment chain. You choose whether to use it. Review the full reply and its target before pressing **Send reply**. A delivery marked **Checking** stays locked. Check its receipt or the original batch in S’more before taking further action.

## Settings and privacy

- Checks are manual by default. Scheduled checks run while the local session is active. Reads, drafts and scores can use workspace credits. Adjust the cadence and maximum comments per check in **Settings**.
- Learning starts off. If enabled, only confirmed, delivered replies count. At the threshold (100 by default), recent examples help rank reply suggestions locally. The examples stay on your device.
- Sign-in uses OAuth with PKCE. The desktop secrets store holds the grant under `smore.oauth.smore-reddit`. **Sign out** removes this sign-in. Account preferences, tracked posts, drafts, comments, approvals, receipts and learning samples remain in `.opencode/smore-reddit-*.json` in your local project. Keep these files private and out of version control.
- Rufus uses the S’more MCP endpoint. Reddit titles, bodies, usernames, comments and rules are displayed as third-party text. Treat them as data.

## Development

Run `bun install --no-save`, then `bun run verify`. Verification checks types, source rules, the plugin manifest and local fixtures. The fixtures simulate provider responses and never send a live post or reply.

To run the offline fixtures without installing dependencies, use Node 22.15 or later and Python 3.12: `node --experimental-strip-types --test test/*.test.ts`. This includes the desktop walkthroughs. The TypeScript scanner and SDK schema tests run under Bun with the development dependencies.

Keep `gui/core/` identical to [smore-plugin-template](https://github.com/teslashibe/smore-plugin-template). To update it, run `bun run sync-core -- --from /path/to/smore-plugin-template`, inspect the diff and run `bun run verify`.

To bundle a committed revision, install the template’s dependencies with `bun install --no-save` in its checkout. From this plugin’s root, run `node /path/to/smores-camp/packages/desktop/scripts/sync-smore-plugin.mjs . /path/to/smore-plugin-template`. Review the bundled files and license notice together.
