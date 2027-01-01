export function keyEventFor(payload: { key: string; modifiers?: readonly string[] }): {
  key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text: string;
};
