"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  MessageSquare,
  Mail,
  PhoneCall,
  Send,
  CheckCircle2,
  AlertCircle,
} from "lucide-react";
import Container from "./Container";
import { SUPPORT_EMAIL } from "@/lib/site";

const CONTACT_METHODS = [
  {
    icon: MessageSquare,
    title: "WhatsApp",
    detail: "+254 799 964 428",
    href: "https://wa.me/254799964428?text=Hi!%20I%27m%20interested%20in%20Kazivida%20ERP.",
  },
  {
    icon: Mail,
    title: "Email",
    detail: SUPPORT_EMAIL,
    href: `mailto:${SUPPORT_EMAIL}`,
  },
  {
    icon: PhoneCall,
    title: "Phone",
    detail: "+254 799 964 428",
    href: "tel:+254799964428",
  },
] as const;

const SUBJECT_OPTIONS = [
  "Request a Demo",
  "Enterprise Plan",
  "Multi-Branch Setup Inquiry",
  "Pricing & Plans Question",
  "Technical Support",
  "General Inquiry",
] as const;

export default function ContactSection() {
  const searchParams = useSearchParams();
  const subjectParam = searchParams.get("subject");
  const initialSubject =
    subjectParam === "demo"
      ? "Request a Demo"
      : subjectParam === "enterprise"
        ? "Enterprise Plan"
        : "General Inquiry";

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [subject, setSubject] = useState<string>(initialSubject);
  const [message, setMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    const trimmedMessage = message.trim();
    if (trimmedMessage.length < 10) {
      setError("Please enter at least 10 characters in your message.");
      return;
    }

    const fullMessage = phone.trim()
      ? `${trimmedMessage}\n\nPhone: ${phone.trim()}`
      : trimmedMessage;

    setIsSubmitting(true);
    try {
      const res = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          subject,
          message: fullMessage,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? "Failed to send message. Please try again.");
        return;
      }

      setIsSubmitted(true);
      setName("");
      setEmail("");
      setPhone("");
      setMessage("");
    } catch {
      setError("Network error. Please check your connection and try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <section
      id="contact"
      className="py-14 sm:py-20 bg-[#F5F6FA] min-h-[calc(100vh-200px)]"
    >
      <Container>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-14 items-start">
          {/* Left Column */}
          <div className="lg:col-span-5">
            <p className="text-xs font-bold tracking-[0.12em] uppercase text-[#2549B0] mb-3">
              Contact Kazivida
            </p>
            <h1 className="text-3xl sm:text-4xl lg:text-[2.75rem] font-bold tracking-[-0.025em] text-[#0B0D12] leading-[1.15] mb-4">
              Talk with our team about Kazivida ERP
            </h1>
            <p className="text-base text-[#475569] leading-relaxed mb-8">
              Have questions about multi-branch plans, catalog imports, or would
              like a guided walkthrough? Send us a message or reach out
              directly.
            </p>

            <div className="space-y-3">
              {CONTACT_METHODS.map((method) => {
                const Icon = method.icon;
                const isExternal = method.href.startsWith("http");
                return (
                  <a
                    key={method.title}
                    href={method.href}
                    target={isExternal ? "_blank" : undefined}
                    rel={isExternal ? "noopener noreferrer" : undefined}
                    className="flex items-center gap-3.5 p-4 rounded-xl bg-white border border-[#E2E8F0] hover:border-[#3B6EF5]/50 transition-colors group"
                  >
                    <div className="w-10 h-10 rounded-lg bg-[#F0F4FF] text-[#3B6EF5] flex items-center justify-center flex-shrink-0">
                      <Icon size={18} aria-hidden="true" />
                    </div>
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wider text-[#64748B]">
                        {method.title}
                      </p>
                      <p className="text-sm font-semibold text-[#0B0D12] group-hover:text-[#2752E8] transition-colors">
                        {method.detail}
                      </p>
                    </div>
                  </a>
                );
              })}
            </div>
          </div>

          {/* Right Column - Real Form */}
          <div className="lg:col-span-7">
            <div className="bg-white rounded-2xl border border-[#E2E8F0] p-6 sm:p-9 shadow-[0_8px_30px_rgba(11,13,18,0.05)]">
              {isSubmitted ? (
                <div className="py-12 text-center">
                  <div className="w-14 h-14 rounded-full bg-[#F0F4FF] border border-[#DCE6FE] text-[#3B6EF5] flex items-center justify-center mx-auto mb-4">
                    <CheckCircle2 size={28} aria-hidden="true" />
                  </div>
                  <h2 className="text-2xl font-bold text-[#0B0D12] mb-2">
                    Message received
                  </h2>
                  <p className="text-sm sm:text-base text-[#475569] max-w-md mx-auto mb-6">
                    Thank you for contacting Kazivida. Your inquiry has been
                    saved and our team will follow up via email.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsSubmitted(false)}
                    className="px-5 py-2.5 rounded-xl bg-[#F5F6FA] hover:bg-[#F0F4FF] text-sm font-semibold text-[#2752E8] border border-[#E2E8F0] transition-colors cursor-pointer"
                  >
                    Send another message
                  </button>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-5">
                  {error && (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 p-3.5 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800"
                    >
                      <AlertCircle
                        size={17}
                        className="flex-shrink-0 mt-0.5 text-red-600"
                        aria-hidden="true"
                      />
                      <span>{error}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label
                        htmlFor="contact-name"
                        className="block text-xs font-bold uppercase tracking-wider text-[#475569] mb-1.5"
                      >
                        Full Name
                      </label>
                      <input
                        id="contact-name"
                        type="text"
                        required
                        maxLength={200}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Your full name"
                        className="w-full rounded-xl bg-white border border-[#CBD5E1] px-4 py-3 text-sm text-[#0B0D12] placeholder:text-[#94A3B8] focus:border-[#3B6EF5] focus:outline-none focus:ring-2 focus:ring-[#3B6EF5]/20"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="contact-email"
                        className="block text-xs font-bold uppercase tracking-wider text-[#475569] mb-1.5"
                      >
                        Email Address
                      </label>
                      <input
                        id="contact-email"
                        type="email"
                        required
                        maxLength={254}
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@company.com"
                        className="w-full rounded-xl bg-white border border-[#CBD5E1] px-4 py-3 text-sm text-[#0B0D12] placeholder:text-[#94A3B8] focus:border-[#3B6EF5] focus:outline-none focus:ring-2 focus:ring-[#3B6EF5]/20"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label
                        htmlFor="contact-subject"
                        className="block text-xs font-bold uppercase tracking-wider text-[#475569] mb-1.5"
                      >
                        Topic
                      </label>
                      <select
                        id="contact-subject"
                        value={subject}
                        onChange={(e) => setSubject(e.target.value)}
                        className="w-full rounded-xl bg-white border border-[#CBD5E1] px-4 py-3 text-sm text-[#0B0D12] focus:border-[#3B6EF5] focus:outline-none focus:ring-2 focus:ring-[#3B6EF5]/20"
                      >
                        {SUBJECT_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="contact-phone"
                        className="block text-xs font-bold uppercase tracking-wider text-[#475569] mb-1.5"
                      >
                        Phone Number (Optional)
                      </label>
                      <input
                        id="contact-phone"
                        type="tel"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        placeholder="+254 700 000 000"
                        className="w-full rounded-xl bg-white border border-[#CBD5E1] px-4 py-3 text-sm text-[#0B0D12] placeholder:text-[#94A3B8] focus:border-[#3B6EF5] focus:outline-none focus:ring-2 focus:ring-[#3B6EF5]/20"
                      />
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="contact-message"
                      className="block text-xs font-bold uppercase tracking-wider text-[#475569] mb-1.5"
                    >
                      How can we help?
                    </label>
                    <textarea
                      id="contact-message"
                      required
                      minLength={10}
                      maxLength={4800}
                      rows={4}
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      placeholder="Tell us about your business, number of branches, or questions..."
                      className="w-full rounded-xl bg-white border border-[#CBD5E1] px-4 py-3 text-sm text-[#0B0D12] placeholder:text-[#94A3B8] focus:border-[#3B6EF5] focus:outline-none focus:ring-2 focus:ring-[#3B6EF5]/20 resize-y"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="w-full inline-flex items-center justify-center gap-2 py-3.5 px-6 rounded-xl bg-[#3B6EF5] hover:bg-[#2752E8] active:bg-[#1E3FD1] text-white font-semibold text-[15px] transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {isSubmitting ? (
                      <span>Sending...</span>
                    ) : (
                      <>
                        <span>Send Message</span>
                        <Send size={16} aria-hidden="true" />
                      </>
                    )}
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}
