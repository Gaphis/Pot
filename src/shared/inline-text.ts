// Keep the joiner in compound emoji. Other controls, formatting characters
// (including bidi overrides) and line separators cannot occur in a label.
export function cleanInlineText(text:string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,c=>c==='\u200d' ? c : ' ');
}

export function validInlineText(text:string) {
  return text===cleanInlineText(text) && !!text.replaceAll('\u200d','').trim();
}
