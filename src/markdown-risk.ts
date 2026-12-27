export function richTextMayChangeMarkdown(source: string, roundTrip: string): boolean {
  const comparable = (text: string) => text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (comparable(source) !== comparable(roundTrip)) return true;
  return /<\/?[a-z][\w:-]*(?:\s|\/?>)|\[\^[^\]]+\]|\[toc\]|(?<!\\)\${1,2}\S|==\S.*?==|^\s*`{3,}\s*(?:mermaid|flow|sequence|math)\b/im.test(source);
}
