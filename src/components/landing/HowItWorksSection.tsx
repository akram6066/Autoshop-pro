import { FolderKanban, MonitorCheck, UserPlus } from "lucide-react";
import { IconTile, Section, SectionHeader, type IconType } from "./ui";

interface Step {
  icon: IconType;
  title: string;
  description: string;
}

const STEPS: readonly Step[] = [
  {
    icon: UserPlus,
    title: "Create your account",
    description:
      "Sign up with your email, confirm it, and start on the Free plan or pick a paid one.",
  },
  {
    icon: FolderKanban,
    title: "Add your shop and stock",
    description:
      "Name your shop and storage rooms, then add products by hand or import an Excel or CSV list.",
  },
  {
    icon: MonitorCheck,
    title: "Start selling",
    description:
      "Ring up sales at the POS, watch low-stock alerts, invite staff and check your reports.",
  },
] as const;

export default function HowItWorksSection() {
  return (
    <Section id="how-it-works" labelledBy="how-title">
      <SectionHeader
        id="how-title"
        eyebrow="How it works"
        title="Set up in three steps"
        intro="Guided setup takes you from sign-up to your first sale."
      />
      <ol className="grid gap-6 md:grid-cols-3">
        {STEPS.map((step, i) => (
          <li
            key={step.title}
            className="rounded-xl border border-black/[0.08] bg-white p-6 shadow-[var(--shadow-card)]"
          >
            <div className="flex items-center justify-between">
              <IconTile icon={step.icon} size="lg" />
              <span className="rounded-full bg-brand-50 px-3 py-1 font-mono text-xs font-bold tracking-widest text-brand-700">
                STEP {i + 1}
              </span>
            </div>
            <h3 className="mt-5 text-lg font-bold">{step.title}</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-ink-secondary">
              {step.description}
            </p>
          </li>
        ))}
      </ol>
    </Section>
  );
}
