export function memoryText(value: string): string {
  return value.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function memoryField(value: string): string {
  return memoryText(value.replace(/[\r\n\u2028\u2029]+/g, ' '));
}
