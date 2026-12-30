/**
 * Runs one round of the daemon's maintenance steps side by side. Each failure is logged under the
 * name of its step; resolves to every failure of the round, each with its step, or null.
 */
export async function runMaintenance(steps: Record<string, () => unknown>): Promise<string | null> {
  const names = Object.keys(steps);
  const results = await Promise.allSettled(names.map(name => Promise.resolve().then(steps[name])));
  const failures: string[] = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') return;
    console.warn(`[daemon] ${names[index]} failed:`, result.reason);
    failures.push(`${names[index]}: ${String(result.reason)}`);
  });
  return failures.length ? failures.join('; ') : null;
}
