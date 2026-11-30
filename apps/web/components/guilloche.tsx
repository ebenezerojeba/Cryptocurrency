// Engraved line work, as on banknotes and certificates. Pure geometry, computed once on the server.
function rosette(radius: number, depth: number, lobes: number, phase: number): string {
  const points: string[] = [];
  for (let i = 0; i <= 360; i++) {
    const a = (i / 360) * Math.PI * 2;
    const r = radius + depth * Math.sin(lobes * a + phase) + depth * 0.45 * Math.cos((lobes - 5) * a - phase);
    points.push(`${(200 + r * Math.cos(a)).toFixed(1)} ${(200 + r * Math.sin(a)).toFixed(1)}`);
  }
  return `M${points.join("L")}Z`;
}
const PATHS = [
  ...Array.from({ length: 14 }, (_, i) => rosette(150, 26, 12, (i / 14) * Math.PI * 2)),
  ...Array.from({ length: 10 }, (_, i) => rosette(84, 18, 9, (i / 10) * Math.PI * 2)),
];

export function Guilloche({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 400 400" className={`guilloche ${className ?? ""}`} aria-hidden="true">
      {PATHS.map((d) => (
        <path key={d} d={d} pathLength={1} />
      ))}
    </svg>
  );
}
