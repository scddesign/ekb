// 0.2.5: a reply that puts a question to the owner names the record that tracks it. The Stop hook reads the final
// message and flags a paragraph that asks the owner to decide, approve or answer but cites no record ref.
// shortcut: a phrase list, so an ask in other words is missed and a quoted phrase can trip it; widen from real misses.

const ASK = new RegExp([
  String.raw`\byour (call|decision|choice|approval|answer)\b`,
  String.raw`\bowner('s)? (decision|approval|answer|call)\b`,
  String.raw`\b(needs?|waits? (for|on)|waiting (for|on)|awaiting) (you|the owner)\b`,
  String.raw`\b(for|up to) (you|the owner) to (decide|choose|approve|answer)\b`,
  String.raw`\bdecide on\b`,
].join('|'), 'i');
const REF = /\b(global:)?[A-Z]{2,5}-\d+\b/;

/** True when some paragraph of text asks the owner something and cites no record ref. */
export function unrecordedOwnerAsk(text: unknown): boolean {
  if (typeof text !== 'string' || text === '') return false;
  return text.split(/\n\s*\n/).some((p) => ASK.test(p) && !REF.test(p));
}
