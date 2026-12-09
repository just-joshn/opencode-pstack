export interface LeadingMention {
  readonly id: string;
  readonly start: number;
}

const MENTION = /@([\w.-]*[\w-])(?=(?:['’]s?)?(?:$|\s|[:,;!?)"]|[.…]+(?:\s|$)))/y;

export function extractLeadingMentions(text: string): LeadingMention[] {
  const found: LeadingMention[] = [];
  let cursor = 0;
  for (;;) {
    const gap = text.slice(cursor).search(/\S/);
    if (gap < 0) return found;
    cursor += gap;
    if (text[cursor] !== "@") return found;
    MENTION.lastIndex = cursor;
    const match = MENTION.exec(text);
    if (!match) return found;
    found.push({ id: match[1], start: cursor });
    cursor = MENTION.lastIndex;
  }
}
