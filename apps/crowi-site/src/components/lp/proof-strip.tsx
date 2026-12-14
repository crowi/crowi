import type { Dictionary } from '@/lib/dictionaries';

export function ProofStrip({ proof }: { proof: Dictionary['proof'] }) {
  return (
    <section className="border-y border-[var(--cw-line)] py-7">
      <ul className="lp-wrap lp-proof flex flex-wrap justify-center gap-x-10 gap-y-3 text-sm text-[var(--cw-fg-soft)]">
        {proof.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  );
}
