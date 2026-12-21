export function orderConnections<Id extends string>(
  offered: readonly Id[], recommended: readonly string[],
): { id: Id; recommended: boolean }[] {
  const unique = [...new Set(recommended.filter((id): id is Id => (offered as readonly string[]).includes(id)))];
  return [
    ...unique.map((id) => ({ id, recommended: true })),
    ...offered.filter((id) => !unique.includes(id)).map((id) => ({ id, recommended: false })),
  ];
}
