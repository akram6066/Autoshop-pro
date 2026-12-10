"use client";
import { Section } from "../_components/Section";
import { TeamSection } from "../_components/TeamSection";
import { useShopLimits } from "@/hooks/useShopLimits";

export default function TeamPage() {
  const { limits } = useShopLimits();

  return (
    <Section title="Team">
      <TeamSection maxStaff={limits?.maxStaffPerShop ?? null} />
    </Section>
  );
}
