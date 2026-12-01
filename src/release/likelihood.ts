/**
 * How likely a release is to carry Polish subtitles, from its name and from what earlier checks
 * found for the same release group. Only used to decide what to check first.
 */

export interface GroupStats {
  pl: number;
  total: number;
}

const WORD = (pattern: string) => new RegExp(`(?:^|[^a-z0-9])(?:${pattern})(?:[^a-z0-9]|$)`, 'i');

const POLISH = WORD('multi|multi-?subs?|pl|pol|polish|plsub|plsubs|napisy|lektor|dubbing');
/** Services that ship Polish subtitles with most of their titles. */
const RICH_SERVICES = WORD('atvp|aptv|atv|nf|netflix|dsnp|dsny|disney|hmax|max|skst|skyshowtime');
const OTHER_SERVICES = WORD('amzn|amazon|pcok|pmtp|hulu|cr');
/** A language in the name (without MULTi) usually means a release for that market. */
const FOREIGN = WORD(
  'german|french|truefrench|vff|vfq|italian|ita|spanish|castellano|latino|nordic|swedish|danish|norwegian|finnish|dutch|flemish|russian|rus|ukrainian|turkish|czech|hungarian|hebrew|arabic|hindi|korean|japanese|chinese|portuguese|brazilian',
);

/** A release for another language market (GERMAN.DL, FRENCH, ...): its default audio is not the original. */
export function foreignMarket(title: string): boolean {
  return FOREIGN.test(title);
}

export function releaseGroup(title: string): string | null {
  const m = /-([^-.\s[\]()]{1,30})$/.exec(title.trim());
  if (!m || /^(dl|rip|hd|uhd|sd)$/i.test(m[1])) {
    return null;
  }
  return m[1].toLowerCase();
}

export function plLikelihood(title: string, groups?: Map<string, GroupStats>): number {
  let score = 0;
  const polish = POLISH.test(title);
  if (polish) {
    score += 3;
  }
  if (RICH_SERVICES.test(title)) {
    score += 3;
  } else if (OTHER_SERVICES.test(title)) {
    score += 1;
  }
  if (/web[ ._-]?dl/i.test(title)) {
    score += 1;
  }
  if (!polish && FOREIGN.test(title)) {
    score -= 2;
  }
  const group = releaseGroup(title);
  const stats = group ? groups?.get(group) : undefined;
  if (stats && stats.total >= 2) {
    // From -1 (never had Polish) to +4 (always had it).
    score += (5 * stats.pl) / stats.total - 1;
  }
  return score;
}

/** Polish-subtitle rate per release group from earlier checks. */
export function groupStats(checks: Array<{ title: string; verdict: string }>): Map<string, GroupStats> {
  const map = new Map<string, GroupStats>();
  for (const check of checks) {
    if (!['pl', 'pl-image', 'no-pl'].includes(check.verdict)) {
      continue;
    }
    const group = releaseGroup(check.title);
    if (!group) {
      continue;
    }
    const s = map.get(group) ?? { pl: 0, total: 0 };
    s.total++;
    if (check.verdict !== 'no-pl') {
      s.pl++;
    }
    map.set(group, s);
  }
  return map;
}
