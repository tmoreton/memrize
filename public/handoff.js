export function memoryHandoff(workspace, { id: profileId, name }, id) {
  const local = workspace.startsWith('http:') ? ' This is a local workspace. Use an agent on the computer running it.' : '';
  const setup = `If you need to connect, follow ${workspace}/guides/share-memory-claude-code-codex#start-in-your-agent and request read access. For the agent installer, use --begin to show me the approval link. If this chat cannot install or reload tools, use --session --begin and finish in this chat.`;
  const prompt = `Open my saved handoff from ${workspace} in the profile named ${JSON.stringify(name)}. Use the memrize.ai get_memory tool with ID ${id} and tell me what the note says.${local} ${setup}`;
  return { id, workspace, profile: { id: profileId, name }, prompt };
}
