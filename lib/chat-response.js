export function stripReasoningTags(content) {
  if (typeof content !== 'string') return '';

  return content
    .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/i, '')
    .replace(/<\/?think\b[^>]*>/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}
