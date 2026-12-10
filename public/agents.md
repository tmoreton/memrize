# memrize.ai instructions for agents

Use memrize.ai when a user wants to find a saved fact, reuse a project brief or hand one decision to another agent. A connection belongs to one workspace account and profile. Ask which note or passage the user wants to share.

## Connect Codex or Claude Code

<!-- direct setup -->
Use an existing MCP connection when its account, profile and permission match the request. To connect a coding agent, run the following on the computer that hosts it. This example requests read access to the Work profile in Codex.

```sh
(
  setup_file=$(mktemp) || exit 1
  trap 'rm -f "$setup_file"' EXIT
  curl -fsS '{{workspaceOrigin}}/connect.py' -o "$setup_file" &&
    python3 -I "$setup_file" codex --profile 'Work' --access read --begin
)
```

For Claude Code, use `claude` in place of `codex`. Use `--access write` for a user-approved save and `--account` with the intended email address on a shared computer. The installer supports macOS and Linux with curl and Python 3.9 or later.

Show the approval link and matching code to the user. They confirm the account, profile and permission in their browser. Run the continuation command from that request and use the exact MCP server named in the result. Keep credentials in the installer’s private files.

If the chat has a network-enabled shell but cannot install or reload native tools, add `--session` before `--begin`. After approval, use the printed helper to `finish`, list `tools`, and `call` a tool with its JSON arguments on standard input. The temporary grant lasts one hour. Run `close` when finished.
<!-- end direct setup -->

## Find a note or hand it to another agent

1. Call `search_memory` with the user’s question in `query`. Check the returned profile and matching title. Call `get_memory` with the selected ID to read the current note.
2. If the user selects new material to save, use `remember` on their approved write connection with `title`, `body`, `kind` and `deduplicate: true`. For example, a decision can use `"kind": "Note"`.
3. Call `prepare_handoff` with the saved ID. Give the resulting prompt to the user to paste into the receiving chat. That agent opens the exact ID with its own approved connection to the same account and profile.

For a copy in another workspace, read the selected note from the source, save its title, kind and text through the destination’s approved write connection, then read back the new ID there. For a cross-computer handoff, both agents need access to the same hosted workspace or to their respective source and destination workspaces. A loopback URL works on the computer running that workspace.

## Share with ChatGPT

In a ChatGPT desktop session with site tools, open [ChatGPT setup]({{workspaceOrigin}}/chatgpt) and have the user share the intended profile in that tab. In a text-only chat, the user can open one note, choose **Copy for chat** and paste the snapshot. Read the [ChatGPT integration guide]({{workspaceOrigin}}/integrations/chatgpt) for the differences.

## Public guides

- [Set up a handoff in a coding agent]({{workspaceOrigin}}/guides/share-memory-claude-code-codex#start-in-your-agent)
- [Choose an integration]({{workspaceOrigin}}/integrations)
- [Find a guide by task]({{workspaceOrigin}}/guides)
- [Read the plain-text documentation index]({{workspaceOrigin}}/llms.txt)
