/** Every whitespace run (line breaks and tabs included) collapsed to one space, trimmed. */
export function flattenLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
