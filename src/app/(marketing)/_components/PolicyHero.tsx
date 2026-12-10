import Container from "@/components/landing/Container";

interface PolicyHeroProps {
  eyebrow: string;
  title: string;
  subtitle?: string;
  effectiveDate?: string;
}

export function PolicyHero({
  eyebrow,
  title,
  subtitle,
  effectiveDate,
}: PolicyHeroProps) {
  return (
    <div className="bg-[#F0F4FF] border-b border-[#DCE6FE] py-12 sm:py-14">
      <Container>
        <p className="text-xs font-bold tracking-[0.12em] uppercase text-[#2549B0] mb-3">
          {eyebrow}
        </p>
        <h1 className="text-3xl sm:text-4xl font-bold tracking-[-0.02em] text-[#0B0D12] mb-2">
          {title}
        </h1>
        {subtitle && (
          <p className="text-base text-[#475569] max-w-xl leading-relaxed mb-2">
            {subtitle}
          </p>
        )}
        {effectiveDate && (
          <p className="text-sm text-[#64748B]">
            Effective date: {effectiveDate}
          </p>
        )}
      </Container>
    </div>
  );
}
