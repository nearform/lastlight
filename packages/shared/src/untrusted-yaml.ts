import { parseDocument, visit, isAlias } from "yaml";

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
 * `yaml`'s `parse()` for text a repository supplies: refuses (throws) a file
 * with more than `maxAliasNodes` anchors and aliases before any alias is
 * resolved, and resolves the rest under the same `maxAliasCount`. Throws the
 * first parse error, as `parse()` does.
 */
export function parseUntrustedYaml(
  raw: string,
  maxAliasNodes: number = UNTRUSTED_YAML_MAX_ALIAS_NODES,
): unknown {
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) throw doc.errors[0];
  let count = 0;
  visit(doc, {
    Node: (_key, node) => {
      if (isAlias(node) || node.anchor) {
        count++;
        if (count > maxAliasNodes) return visit.BREAK;
      }
      return undefined;
    },
  });
  if (count > maxAliasNodes) {
    throw new Error(`too many YAML anchors and aliases (more than ${maxAliasNodes})`);
  }
  return doc.toJS({ maxAliasCount: maxAliasNodes });
}
