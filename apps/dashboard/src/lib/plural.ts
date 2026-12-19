export const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
export const listed = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
