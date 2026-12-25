import { parse, Kind, DocumentNode, SelectionSetNode } from 'graphql';

/** Field/alias cost of a GraphQL document, fragment spreads expanded. */
export function graphqlCost(source: string): { fields: number; aliases: number; rootFields: number } {
  let document: DocumentNode;
  try {
    document = parse(source);
  } catch {
    return { fields: 0, aliases: 0, rootFields: 0 };
  }
  const fragments = new Map<string, SelectionSetNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition.selectionSet);
  }
  let fields = 0;
  let aliases = 0;
  let rootFields = 0;
  const walk = (set: SelectionSetNode, depth: number, seenFragments: Set<string>) => {
    if (depth > 12) return;
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) {
        fields += 1;
        if (depth === 0) rootFields += 1;
        if (selection.alias) aliases += 1;
        if (selection.selectionSet) walk(selection.selectionSet, depth + 1, seenFragments);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        walk(selection.selectionSet, depth, seenFragments);
      } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (fragment && !seenFragments.has(name)) {
          const next = new Set(seenFragments);
          next.add(name);
          walk(fragment, depth, next);
        }
      }
    }
  };
  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) walk(definition.selectionSet, 0, new Set());
  }
  return { fields, aliases, rootFields };
}
