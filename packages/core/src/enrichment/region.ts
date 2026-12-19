// enrichment.md E-7: EU/EEA/UK refusal list (single source for codes, prefixes, ccTLDs, names).
export interface RefusedCountry {
  readonly code: string; readonly name: string; readonly aliases: readonly string[];
  readonly prefixes: readonly string[]; readonly tlds: readonly string[];
}
type Row = readonly [string, string, readonly string[], readonly string[], (readonly string[])?];
// EU 27, EEA (IS/LI/NO), UK + Crown Dependencies + Gibraltar, and French outermost regions.
const ROWS: readonly Row[] = [
  ["AT", "Austria", ["+43"], ["at"], ["osterreich", "österreich"]],
  ["BE", "Belgium", ["+32"], ["be"], ["belgique", "belgie", "belgië"]],
  ["BG", "Bulgaria", ["+359"], ["bg"]], ["HR", "Croatia", ["+385"], ["hr"], ["hrvatska"]],
  ["CY", "Cyprus", ["+357"], ["cy"]], ["CZ", "Czechia", ["+420"], ["cz"], ["czech republic"]],
  ["DK", "Denmark", ["+45"], ["dk"], ["danmark"]], ["EE", "Estonia", ["+372"], ["ee"], ["eesti"]],
  ["FI", "Finland", ["+358"], ["fi"], ["suomi"]],
  ["AX", "Aland Islands", [], ["ax"], ["åland islands", "aland", "åland"]],
  ["FR", "France", ["+33"], ["fr"]], ["DE", "Germany", ["+49"], ["de"], ["deutschland"]],
  ["GR", "Greece", ["+30"], ["gr"], ["hellas"]], ["HU", "Hungary", ["+36"], ["hu"], ["magyarorszag", "magyarország"]],
  ["IE", "Ireland", ["+353"], ["ie"], ["republic of ireland", "eire"]], ["IT", "Italy", ["+39"], ["it"], ["italia"]],
  ["LV", "Latvia", ["+371"], ["lv"]], ["LT", "Lithuania", ["+370"], ["lt"]], ["LU", "Luxembourg", ["+352"], ["lu"]],
  ["MT", "Malta", ["+356"], ["mt"]], ["NL", "Netherlands", ["+31"], ["nl"], ["the netherlands", "holland"]],
  ["PL", "Poland", ["+48"], ["pl"], ["polska"]], ["PT", "Portugal", ["+351"], ["pt"]], ["RO", "Romania", ["+40"], ["ro"]],
  ["SK", "Slovakia", ["+421"], ["sk"]], ["SI", "Slovenia", ["+386"], ["si"]],
  ["ES", "Spain", ["+34"], ["es"], ["espana", "españa"]], ["SE", "Sweden", ["+46"], ["se"], ["sverige"]],
  ["IS", "Iceland", ["+354"], ["is"]], ["LI", "Liechtenstein", ["+423"], ["li"]],
  ["NO", "Norway", ["+47"], ["no"], ["norge"]],
  ["GB", "United Kingdom", ["+44"], ["uk"], ["uk", "great britain", "britain", "england", "scotland", "wales", "northern ireland"]],
  ["GG", "Guernsey", [], ["gg"]], ["JE", "Jersey", [], ["je"]], ["IM", "Isle of Man", [], ["im"]],
  ["GI", "Gibraltar", ["+350"], ["gi"]], ["RE", "Reunion", ["+262"], ["re"], ["réunion"]],
  ["YT", "Mayotte", [], ["yt"]], ["GP", "Guadeloupe", ["+590"], ["gp"]], ["MF", "Saint Martin", [], ["mf"]],
  ["BL", "Saint Barthelemy", [], ["bl"], ["saint barthélemy"]], ["GF", "French Guiana", ["+594"], ["gf"]],
  ["MQ", "Martinique", ["+596"], ["mq"]],
];

export const ENRICHMENT_REFUSED_REGION: readonly RefusedCountry[] = Object.freeze(
  ROWS.map(([code, name, prefixes, tlds, aliases = []]) => Object.freeze({
    code, name, aliases: Object.freeze([...aliases]), prefixes: Object.freeze([...prefixes]), tlds: Object.freeze([...tlds]),
  })),
);
export const REFUSED_COUNTRY_CODES: ReadonlySet<string> = new Set(ENRICHMENT_REFUSED_REGION.map((r) => r.code));
export const REFUSED_PHONE_PREFIXES: readonly string[] = Object.freeze(ENRICHMENT_REFUSED_REGION.flatMap((r) => [...r.prefixes]));
export const REFUSED_TLDS: ReadonlySet<string> = new Set([...ENRICHMENT_REFUSED_REGION.flatMap((r) => [...r.tlds]), "eu"]);
export type RegionVerdict = "blocked" | "outside" | "unknown";

export const phoneInRefusedRegion = (phone: string | null) =>
  !!phone && REFUSED_PHONE_PREFIXES.some((p) => phone.startsWith(p));
export const domainInRefusedRegion = (domain: string | null) => {
  const labels = domain ? domain.toLowerCase().split(".") : [];
  return labels.length > 1 && REFUSED_TLDS.has(labels[labels.length - 1]!);
};

const norm = (text: string) => text.trim().toLowerCase().normalize("NFC");
const NAMES: ReadonlyMap<string, string> = new Map(ENRICHMENT_REFUSED_REGION.flatMap((r) =>
  [norm(r.name), ...r.aliases.map(norm)].map((n) => [n, r.code] as const)));

/** E-13: matches refused country names/aliases (whole word) or trailing country code (safe over-refusal on DE etc.). */
export function refusedCountryInLocation(location: string): string | null {
  const parts = location.split(/[,;|\n/\\()\[\]]/).map(norm).filter(Boolean);
  for (const part of parts) {
    const code = NAMES.get(part);
    if (code) return code;
  }
  const words = ` ${norm(location).replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  for (const [name, code] of NAMES) if (words.includes(` ${name.replace(/[^\p{L}\p{N}]+/gu, " ")} `)) return code;
  const last = parts[parts.length - 1]?.toUpperCase();
  return last && REFUSED_COUNTRY_CODES.has(last) ? last : null;
}

export interface RegionSignals {
  readonly phone: string | null; readonly country: string | null;
  readonly companyDomain: string | null; readonly emailDomain: string | null; readonly attested: boolean;
}
/** E-7: owner attestation never overrides a region signal. */
export function regionVerdict(s: RegionSignals): RegionVerdict {
  if (phoneInRefusedRegion(s.phone) || (s.country !== null && REFUSED_COUNTRY_CODES.has(s.country))
    || domainInRefusedRegion(s.companyDomain) || domainInRefusedRegion(s.emailDomain)) return "blocked";
  return s.phone !== null || s.country !== null || s.attested ? "outside" : "unknown";
}
