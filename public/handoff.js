export function memoryHandoff(workspace, { id: profileId, name }, id) {
  const local = workspace.startsWith('http:') ? ' This is a local workspace. Use an agent on the computer running it.' : '';
  const setup = `If you need to connect, follow ${workspace}/agents.md and request lookup access. Show where it works, the clickable link and matching code. Wait for approval in my usual browser and verify the profile.`;
  const prompt = `Open my saved handoff from ${workspace} in the profile named ${JSON.stringify(name)}. Use the memrize.ai get_memory tool with ID ${id} and tell me what the note says. If superseded, keep it as history and check replacement.id with get_memory before acting. Flag conflicts or a missing replacement.${local} ${setup}`;
  return { id, workspace, profile: { id: profileId, name }, prompt };
}
