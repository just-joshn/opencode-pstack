const mention = /@([a-z0-9-]+)(?=$|\s|[:,;!?)"]|'s?(?:$|\s|[:,;!?)"]|\.+(?:\s|$))|\.+(?:\s|$))/iy;

export function leadingMentions(text) {
  const found = [];
  let at = 0;
  for (;;) {
    const gap = text.slice(at).search(/\S/);
    if (gap < 0) return found;
    at += gap;
    if (text[at] !== "@") return found;
    mention.lastIndex = at;
    const match = mention.exec(text);
    if (!match) return found;
    found.push({ id: match[1].toLowerCase(), start: at });
    at = mention.lastIndex;
  }
}
