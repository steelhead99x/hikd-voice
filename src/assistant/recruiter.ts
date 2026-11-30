// Portable regexes shared with the loopback Python backend through the core manifest.
export const RECRUITER_PRIVACY_RULES = [
  {
    pattern: String.raw`\b(?:is|was|whether|if) (?:he|the owner|your (?:boss|client)|[a-z]+(?: [a-z]+){0,2}) (?:currently )?(?:job[- ]hunting|actively looking(?! for\b)|(?:actively )?looking for (?:work|a (?:new )?(?:job|role|position))|open to (?:work|(?:new )?(?:roles|opportunities)))\b`,
    reply: "That's a question for him directly. I can pass it along.",
  },
  {
    pattern: String.raw`\b(?:where (?:does|did) (?:he|the owner|[a-z]+) work|where is (?:he|the owner|[a-z]+) (?:currently )?(?:working|employed)|who (?:does (?:he|the owner|[a-z]+) work for|is his (?:current )?employer))\b`,
    reply: "I'm unable to share his employer. I can pass your question along.",
  },
] as const;

const rules = RECRUITER_PRIVACY_RULES.map(({ pattern, reply }) => ({ pattern: new RegExp(pattern, "i"), reply }));

export function recruiterPrivacyReply(text: string): string | undefined {
  return rules.find(({ pattern }) => pattern.test(text))?.reply;
}
