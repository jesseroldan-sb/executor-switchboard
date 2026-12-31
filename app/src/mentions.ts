export const OWNER = "owner";
const RESERVED = new Set([OWNER, "all", "channel", "everyone", "here"]);
const HANDLE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
const MENTION = /(?<![\w@./-])@([a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)/gi;

export const isAgentHandle = (value: string): boolean => HANDLE.test(value) && !RESERVED.has(value);

/** The group under `agents` that holds a handle's own tools. Executor wants a letter or _ first and reserves two names. */
export const toolGroup = (handle: string): string => (/^(?!(?:constructor|prototype)$)[a-z]/.test(handle) ? handle : `_${handle}`);

export const normalizeHandle = (value: string): string => value.trim().replace(/^@/, "").toLowerCase();

const withoutQuotedText = (text: string): string =>
  text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^\s*>.*$/gm, " ");

/** Unique lowercase handles in order of first use. Code and quoted lines never mention anyone. */
export const parseMentions = (text: string): string[] => [
  ...new Set([...withoutQuotedText(text).matchAll(MENTION)].map((match) => match[1]!.toLowerCase())),
];
