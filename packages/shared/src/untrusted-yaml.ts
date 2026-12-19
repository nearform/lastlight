import { parseDocument, visit, isAlias, isMap, isScalar } from "yaml";

/**
 * The most anchors plus aliases a YAML file from a repository may carry. The
 * files read this way (`.lastlight/lastlight.yml`, lockfiles) have no use for
 * them; the cap exists because the `yaml` library resolves each alias by
 * scanning every anchor and alias before it, so a file of a few hundred
 * thousand of them is quadratic work — and its own `maxAliasCount` doesn't
 * count aliases of an empty collection at all.
 */
export const UNTRUSTED_YAML_MAX_ALIAS_NODES = 100;

/**
 * Keys a repository's YAML may never use. `toJS` makes `__proto__` an OWN key
 * of the plain object it builds, and any code that later walks the result and
 * assigns key by key (a merge) would then write onto `Object.prototype`.
 */
const FORBIDDEN_KEYS: ReadonlySet<unknown> = new Set(["__proto__"]);

/**
 * `yaml`'s `parse()` for text a repository supplies: refuses (throws) a file
 * with more than `maxAliasNodes` anchors and aliases before any alias is
 * resolved, and resolves the rest under the same `maxAliasCount`. Throws the
 * first parse error, as `parse()` does.
 *
 * Duplicate keys are refused here, in one pass with a set per mapping, and the
 * library's own check (`uniqueKeys`) is OFF: it compares each key with every
 * earlier pair of its mapping, which is quadratic in the key count — minutes of
 * event-loop time for a lockfile of a few hundred thousand keys. Two keys are
 * duplicates when both are scalars with the same value (the library's rule).
 * A `__proto__` key is refused anywhere in the file.
 */
export function parseUntrustedYaml(
  raw: string,
  maxAliasNodes: number = UNTRUSTED_YAML_MAX_ALIAS_NODES,
): unknown {
  const doc = parseDocument(raw, { uniqueKeys: false });
  if (doc.errors.length > 0) throw doc.errors[0];
  let count = 0;
  let problem: string | undefined;
  visit(doc, {
    Node: (_key, node) => {
      if (isAlias(node) || node.anchor) {
        count++;
        if (count > maxAliasNodes) return visit.BREAK;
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
  if (count > maxAliasNodes) {
    throw new Error(`too many YAML anchors and aliases (more than ${maxAliasNodes})`);
  }
  if (problem) throw new Error(problem);
  return doc.toJS({ maxAliasCount: maxAliasNodes });
}
