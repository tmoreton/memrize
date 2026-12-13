// Metadata has its own revision. Linking or pinning a memory must never change
// the note's version, its timeline position or its embedding.
export function graphFields({ status, links, graphVersion }, includeLinks = false, includeVersion = false) {
  return {
    ...(status && status !== 'active' && { status }),
    ...(includeLinks && links?.length && { links }),
    ...(includeVersion && graphVersion && { graphVersion }),
  };
}

function other(id, edge) {
  return edge.from === id ? edge.to : edge.to === id ? edge.from : null;
}

function contains(links, edge) {
  return links?.some(link => link.from === edge.from && link.to === edge.to && link.type === edge.type);
}

// The snapshots come exclusively from the selected profile. A new or removed
// link must update both copies in one transaction, even on imports.
export function validGraphChanges(changes, snapshots) {
  const updates = new Map(changes.map(row => [row.id, row]));
  if (!changes.length || changes.length > 25 || updates.size !== changes.length) return false;
  return changes.every(({ id, version, createdAt, graphVersion = 0, links }) => {
    const prior = snapshots.get(id);
    if (!prior || prior.version !== version || (prior.graphVersion ?? 0) !== graphVersion || links.length > 24) return false;
    if (createdAt != null && prior.createdAt !== createdAt) return false;
    for (const edge of prior.links ?? []) {
      if (!contains(links, edge) && !updates.has(other(id, edge))) return false;
    }
    for (const edge of links) {
      const target = other(id, edge);
      if (!target || target === id || !contains((updates.get(target) ?? prior).links, edge)) return false;
    }
    return true;
  });
}

export function statusAfterRemoval(row, links) {
  const superseded = edge => edge.type === 'supersedes' && edge.to === row.id;
  const conflict = edge => edge.type === 'contradicts';
  if ((row.status === 'superseded' && row.links?.some(superseded))
    || (row.status === 'conflicting' && row.links?.some(conflict))) {
    if (links.some(superseded)) return 'superseded';
    return links.some(conflict) ? 'conflicting' : 'active';
  }
  return row.status ?? 'active';
}

export function neighborIds(row) {
  return [...new Set((row.links ?? []).map(edge => other(row.id, edge)))];
}

export function detachNeighbor(row, removedId) {
  const links = (row.links ?? []).filter(edge => other(row.id, edge) !== removedId);
  return { id: row.id, createdAt: row.createdAt, version: row.version, graphVersion: row.graphVersion ?? 0,
    status: statusAfterRemoval(row, links), links };
}
