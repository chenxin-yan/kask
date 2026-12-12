import { createHash } from "node:crypto";
import { sanitizeSkillName } from "../core/spec";
import {
  isWellKnownOwner,
  WELL_KNOWN_REPO,
  wellKnownSubpathPrefix,
} from "../core/well-known-address";

export function defaultPackPublicName(
  source: {
    host: string;
    owner: string;
    repo: string;
    sourceType?: "git" | "local" | "well-known" | undefined;
  },
  existingNames: Set<string>,
) {
  const { repo } = source;

  const isWellKnown =
    source.sourceType === "well-known" ||
    (source.sourceType === undefined && repo === WELL_KNOWN_REPO && isWellKnownOwner(source.owner));

  if (isWellKnown) {
    const site = source.host.replace(/:\d+$/, "");
    const shortSite = site.replace(/^www\./, "").replace(/\.[^.]+$/, "");
    const subpath = wellKnownSubpathPrefix(source.owner);
    const primary = sanitizeSkillName(subpath ? `${shortSite}-${subpath}` : shortSite);

    if (!existingNames.has(primary)) return primary;

    const fallback = sanitizeSkillName(subpath ? `${site}-${subpath}` : site);

    if (!existingNames.has(fallback)) return fallback;

    const suffix = createHash("sha256")
      .update(`${source.host}/${source.owner}`)
      .digest("hex")
      .slice(0, 6);

    return sanitizeSkillName(`${primary.slice(0, 57)}-${suffix}`);
  }

  const owner = source.owner.replaceAll("/", "-");
  const isGenericRepo = repo === "skills" || repo === "agent-skills";
  const ownerCandidate = sanitizeSkillName(owner);
  const combinedCandidate = sanitizeSkillName(`${owner}-${repo}`);

  if (isGenericRepo && !existingNames.has(ownerCandidate)) {
    return ownerCandidate;
  }

  return combinedCandidate;
}
