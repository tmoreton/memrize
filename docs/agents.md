# Connect your agents

Open **Agent connections → New connection** in the workspace you want to share. Choose a profile and an access level for each connection. Two agents connected to the same profile can use the same memories.

## Local workspace

Keep `npm start` running. The default MCP endpoint is `http://127.0.0.1:4317/mcp`. Choose **Save file & copy prompt** and paste the prompt into an agent on the same computer. The downloaded JSON file contains the token. **Manual setup** shows the endpoint and authorization header for clients that accept those settings directly.

## ChatGPT desktop and text-only chats

In **ChatGPT desktop**, the setup prompt opens [ChatGPT setup](https://memrize.ai/chatgpt) in the built-in browser. Sign in there, choose a profile and select **Share in this tab**. Ask “Which memrize.ai profile is connected?” and then ask about a saved note. **Read only** enables search and recall. **Read and propose changes** also lets ChatGPT draft a new note or an edit. Review it in the tab and choose **Save memory** to apply it. Sharing ends when you stop it, reload, or close the tab. This works in ChatGPT desktop modes that support [site tools](https://help.openai.com/en/articles/20001423-using-site-tools-in-the-chatgpt-desktop-app).

In a **text-only chat**, open a memory in your workspace, choose **Copy for chat**, and paste it into the conversation. This shares a copy of that one note. For a larger snapshot, use the profile’s Markdown export.

## Connect Codex or Claude Code to your AWS workspace

1. Open **Agent connections → New connection**, choose **Codex** or **Claude Code**, then select the profile and permissions. **Read and add** with auto-save is the default for new connections.
2. Open **Other setup options → Copy terminal command** and paste it into Terminal on the computer that runs your agent. Use Python 3.9+, curl, and the Codex or Claude Code CLI. To use chat, choose **Copy setup prompt**. Both use the same command.
3. Match the code in Terminal to the one on memrize.ai, then choose **Approve connection**. If needed, sign in on the memrize.ai page first. Wait for **Verified search_memory** in Terminal and open a new chat. **Read only** offers search and get, **Read and add** includes `remember`, and **Read, add and edit** includes version-checked `edit_memory`.

Choose **Set up** on an existing active connection to install it on this computer, including one previously configured with OAuth. The command contains public identifiers. The installer generates a private device token locally and the dashboard approves its fingerprint for that connection. Revoking the connection removes access for all paired devices. Connections expire 30 days after creation.

For native Strands Stash setup, select **Other MCP client / Stash** and download the private connection JSON. From the Memrize installation run the command below, using the downloaded file and the folder you want to attach. This works with both local and hosted profiles. Stash installs its own agent integration and keeps the bearer token outside the project. The Memrize tools provide immediate, permission-checked saves and edits. Stash caches tool results on the device, so revocation applies to future requests. Previously downloaded files stay with the device.

```sh
npm run stash:connect -- ~/Downloads/memrize-CONNECTION.json /path/to/project
```

For Stash or another bearer-token client choose **Other MCP client / Stash**. **Save file & copy prompt** downloads private credentials and copies instructions for the agent to apply on that computer. The token stays in the file. Keep it private. For manual Stash setup, put this source in your mount configuration and set `MEMERIZ_TOKEN` in the daemon environment.

```toml
[sources.memeriz]
kind = "mcp"
description = "My saved memories"
url = "https://YOUR-WORKSPACE/mcp"
auth = { bearer = { env = "MEMERIZ_TOKEN" } }
```

Use `stash tool list <mount>` and `stash tool call <mount> memeriz/search_memory --input '{"query":"release"}'`. memrize.ai stores the records and Stash calls the MCP tools. [Stash MCP source documentation](https://strandsagents.com/docs/user-guide/stash/sources/mcp/)

### Existing desktop helper

If you already use the stdio helper, **Manage existing helper access** controls its shared profile. To keep using it on macOS or Linux, install the project dependencies with `npm ci`, then set `workspace_url` to your deployed HTTPS URL and sign in.

```sh
workspace_url=https://memory.example.com
node scripts/desktop-mcp.mjs "$workspace_url" --login
```

Finish signing in in the browser. Register the helper from the project directory with the MCP client you use.

```sh
codex mcp add memory-workspace -- node "$PWD/scripts/desktop-mcp.mjs" "$workspace_url"
claude mcp add --transport stdio memory-workspace -- node "$PWD/scripts/desktop-mcp.mjs" "$workspace_url"
```

Start a new agent session and ask it to run `search_memory` for a note in the shared profile. The helper is read-only. Run `--login` again when the 30-minute token expires. Use **Access off** in the workspace to revoke desktop access on all computers.

## Share a Git project between Codex and Claude Code

On the first workspace screen, choose **Coding project**. Open **Other setup options → Copy terminal command** and paste it into Terminal on the computer where you use Codex or Claude Code. Setup uses the current Git checkout. If you open Terminal outside a checkout, drag in your project folder or enter its path when prompted. For another project, open **Agent connections → New connection → Coding project**. Local and hosted workspaces support macOS and Linux with Git, curl, Python 3.9+, and a current Codex or Claude Code CLI.

To run setup through chat, open the checkout in a local agent that can write user settings and paste the setup prompt. In a restricted coding chat, use the Terminal command on your computer.

The installer detects installed agents. Match their codes on the approval screen, choose one profile, and set each agent to read, add, edit, or disconnected. Both start with **Read and add** and **Auto-save useful memories** selected. You can turn off capture or choose read-only access before approving. After approval, choose **Test memory** and copy the question into a fresh chat. The dashboard confirms when that agent finds the sample. To test a handoff, grant Claude Code **Read and add** and Codex **Read only**. Save a note through Claude Code, then ask Codex to find it. Start fresh chats. In Codex, use `/hooks` to review and trust the memrize.ai hook.

If the Stash CLI is on PATH, project setup creates a native MCP source for each approved grant and verifies a real search. With one grant and an available project route it runs `stash attach`. With multiple grants each agent gets its own mount name at session start. Existing Stash steering is preserved. The Memrize prompt hook handles immediate recall and auto-save in either case. Without the Stash CLI the same command uses the direct MCP connection. Browser and device-wide setup work outside Git.

In Claude, say **Remember this decision: We use pnpm for this project.** In Codex, ask **How should I install dependencies here?** The prompt hook searches the linked profile and supplies relevant notes before the agent answers. Exact repeats reuse the saved decision. If a related note exists, the hook offers to update it or save a separate decision. Editing requires edit permission. To capture a statement without saying “remember,” keep **Auto-save useful memories** selected during setup. Change it later under **Agent connections**. Existing connections keep their saved setting. Run project setup again to update an older helper.

Auto-save recognizes short, standalone statements such as “My cat’s name is Juniper,” “I prefer dark mode,” or “We use pnpm for this repo.” It saves the original statement in the selected profile and records the agent that supplied it. Repeats reuse the existing note. A different value for the same subject prompts review. Open a newly captured note and choose **Undo auto-save** to remove it. Editing the note retires that undo action.

In ChatGPT Work, **Read and auto-save useful memories** is preselected. Choose a profile and select **Share in this tab** to start, or choose a different access level first. Keep the tab open. Capture happens when ChatGPT calls the site tool, so it can miss a statement. The tab shows each new save with **Undo auto-save**, or offers to review a conflict. Text-only chats support pasted snapshots.

Each local checkout has its own binding in `~/.memrize/projects`. Subdirectories share it. Link other clones and worktrees explicitly. Repeating setup verifies and reuses the existing grants. Select a different profile in the dashboard and run its setup when you want to relink. Existing manual MCP connections keep their own scopes. Removing a binding stops automatic recall in that checkout. Revoke its project connections from the dashboard to invalidate credentials. To uninstall hooks, remove the memrize.ai command from the user’s Codex `hooks.json` and Claude Code `settings.json`.

When you connect Claude Code, setup disables its optional usage telemetry and error reporting in this checkout’s `.claude/settings.local.json`. memrize.ai does not use Datadog. Hosted requests use your AWS workspace. Local requests use your local server.

Project lookups send search words from short, single-line prompts to the selected workspace. Prompts containing common credential patterns, URLs, or email addresses skip automatic lookup. Explicit saves send the decision text. The helper keeps credentials in private user files outside the repository. A disconnected or unavailable workspace lets ordinary chats continue.
