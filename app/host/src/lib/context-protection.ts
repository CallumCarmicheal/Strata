/** Strip the modifier and its separator. The remaining prompt keeps its whitespace. */
export function parseContextProtection(draft: string, protectNext: boolean) {
    const modifier = /^\s*\/nocompact(?=\s|$)(?:[ \t]*\r?\n|[ \t]+)?/i.exec(draft);
    return { protectContext: protectNext || !!modifier, text: modifier ? draft.slice(modifier[0].length) : draft };
}
