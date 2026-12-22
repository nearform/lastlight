import { parseDocument, visit, isAlias, isMap, isScalar } from "yaml";

/**
 * Keys a repository's YAML may never use. `toJS` makes `__proto__` an OWN key
 * of the plain object it builds, and any code that later walks the result and
 * assigns key by key (a merge) would then write onto `Object.prototype`.
 */
const FORBIDDEN_KEYS: ReadonlySet<unknown> = new Set(["__proto__"]);

/**
 * `yaml`'s `parse()` for text a repository supplies: refuses (throws) a file
 * with any anchor or alias before any alias is resolved. Throws the first
 * parse error, as `parse()` does.
 *
 * A YAML file from a repository may carry no anchors and no aliases at all.
 * The files read this way (`.lastlight/lastlight.yml`, lockfiles) have no use
 * for them, and no count of them is safe: the `yaml` library's `maxAliasCount`
 * does not count aliases of an empty collection, so a few dozen of them can
 * build a shared-reference tree of billions of leaves that any later walk of
 * the result (a stringify, a redacting copy) expands in full.
 *
 * Duplicate keys are refused here, in one pass with a set per mapping, and the
 * library's own check (`uniqueKeys`) is OFF: it compares each key with every
 * earlier pair of its mapping, which is quadratic in the key count — minutes of
 * event-loop time for a lockfile of a few hundred thousand keys. Two keys are
 * duplicates when both are scalars with the same value (the library's rule).
 * A `__proto__` key is refused anywhere in the file.
 */
export function parseUntrustedYaml(raw: string): unknown {
  const doc = parseDocument(raw, { uniqueKeys: false });
  if (doc.errors.length > 0) throw doc.errors[0];
  let problem: string | undefined;
  visit(doc, {
    Node: (_key, node) => {
      if (isAlias(node) || node.anchor) {
        problem = "YAML anchors and aliases are not allowed";
        return visit.BREAK;
      }
      if (isMap(node)) {
        const seen = new Set<unknown>();
        for (const pair of node.items) {
          if (!isScalar(pair.key)) continue;
          const k = pair.key.value;
          if (FORBIDDEN_KEYS.has(k)) {
            problem = `YAML key ${JSON.stringify(k)} is not allowed`;
            return visit.BREAK;
          }
          if (seen.has(k)) {
            problem = `duplicate YAML key ${JSON.stringify(String(k)).slice(0, 80)}`;
            return visit.BREAK;
          }
          seen.add(k);
        }
      }
      return undefined;
    },
  });
  if (problem) throw new Error(problem);
  return doc.toJS({ maxAliasCount: 0 });
}
