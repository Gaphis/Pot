// Keep the first retry prompt. Longer outages back off with jitter, indefinitely.
export function retryDelay(attempt: number) {
  if (attempt === 0) return 2000;
  const cap = [2, 5, 10, 30, 60, 120, 240][attempt] ?? 300;
  return Math.round(cap * (0.8 + Math.random() * 0.2) * 1000);
}
