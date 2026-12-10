#!/usr/bin/env node
// Builds the Supabase auth email templates in supabase/templates/ from one shared layout, so the
// six emails stay visually identical. Run:  node scripts/build-email-templates.mjs
//
// Email HTML rules this respects: tables for layout, inline styles, a solid background colour
// (gradients and SVG are dropped by Outlook/Gmail), a bulletproof button, and a hidden preheader.
// Only variables Supabase documents are used: ConfirmationURL, Token, SiteURL, Email, NewEmail.
// (No CurrentYear: it is not a documented variable.)
//
// Production does not read these files. Paste each into Supabase Dashboard > Authentication >
// Emails > Templates and set the subject from supabase/templates/README.md.

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "supabase",
  "templates",
);
mkdirSync(OUT, { recursive: true });

const FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const BRAND = "#2752e8";
const NAVY = "#0a1240";

const button = (label) => `
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;">
                <tr>
                  <td align="center" bgcolor="${BRAND}" style="border-radius:10px;">
                    <a href="{{ .ConfirmationURL }}" target="_blank"
                      style="display:inline-block;padding:15px 36px;font-family:${FONT};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;background-color:${BRAND};border:1px solid ${BRAND};">
                      ${label}
                    </a>
                  </td>
                </tr>
              </table>`;

const fallbackLink = `
              <p style="margin:28px 0 6px;font-family:${FONT};font-size:12px;color:#64748b;line-height:1.5;">
                Button not working? Copy this link into your browser:
              </p>
              <p style="margin:0;font-family:${FONT};font-size:12px;line-height:1.5;word-break:break-all;">
                <a href="{{ .ConfirmationURL }}" style="color:${BRAND};text-decoration:underline;">{{ .ConfirmationURL }}</a>
              </p>`;

const codeBox = `
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;">
                <tr>
                  <td align="center" bgcolor="#f1f5f9" style="border-radius:12px;border:1px solid #e2e8f0;padding:18px 34px;">
                    <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:32px;font-weight:700;letter-spacing:0.28em;color:${NAVY};">{{ .Token }}</span>
                  </td>
                </tr>
              </table>`;

function layout({ preheader, eyebrow, title, intro, action, after, reason }) {
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="X-UA-Compatible" content="IE=edge" />
    <meta name="color-scheme" content="light only" />
    <meta name="supported-color-schemes" content="light only" />
    <title>${title} | Kazivida</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f1f4fa;-webkit-font-smoothing:antialiased;">
    <!-- Preheader: the grey preview line in the inbox list -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px;line-height:1px;">
      ${preheader}&#8199;&zwnj;&#8199;&zwnj;&#8199;&zwnj;&#8199;&zwnj;&#8199;&zwnj;
    </div>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f1f4fa" style="background-color:#f1f4fa;">
      <tr>
        <td align="center" style="padding:40px 16px;">

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:580px;">
            <!-- Brand header -->
            <tr>
              <td bgcolor="${NAVY}" style="background-color:${NAVY};border-radius:16px 16px 0 0;padding:28px 40px;">
                <img src="{{ .SiteURL }}/email-logo.png" width="164" height="36" alt="Kazivida"
                  style="display:block;border:0;font-family:${FONT};font-size:19px;font-weight:800;letter-spacing:0.14em;color:#ffffff;" />
              </td>
            </tr>
            <tr><td height="4" bgcolor="${BRAND}" style="background-color:${BRAND};font-size:0;line-height:0;">&nbsp;</td></tr>

            <!-- Body -->
            <tr>
              <td bgcolor="#ffffff" style="background-color:#ffffff;padding:44px 44px 40px;border-left:1px solid #e3e8f2;border-right:1px solid #e3e8f2;">
                <p style="margin:0 0 12px;font-family:${FONT};font-size:12px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${BRAND};">${eyebrow}</p>
                <h1 style="margin:0 0 16px;font-family:${FONT};font-size:26px;line-height:1.25;font-weight:800;letter-spacing:-0.02em;color:${NAVY};">${title}</h1>
                <p style="margin:0 0 30px;font-family:${FONT};font-size:15px;line-height:1.7;color:#475569;">${intro}</p>
${action}
${after ?? ""}
              </td>
            </tr>

            <!-- Why you got this -->
            <tr>
              <td bgcolor="#ffffff" style="background-color:#ffffff;padding:0 44px 36px;border-left:1px solid #e3e8f2;border-right:1px solid #e3e8f2;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                  <tr>
                    <td bgcolor="#f8fafc" style="background-color:#f8fafc;border:1px solid #e8edf5;border-radius:10px;padding:16px 18px;font-family:${FONT};font-size:13px;line-height:1.6;color:#64748b;">
                      ${reason}
                    </td>
                  </tr>
                </table>
              </td>
            </tr>

            <!-- Footer -->
            <tr>
              <td bgcolor="#f8fafc" style="background-color:#f8fafc;border:1px solid #e3e8f2;border-top:1px solid #eef1f7;border-radius:0 0 16px 16px;padding:22px 44px;">
                <p style="margin:0 0 6px;font-family:${FONT};font-size:12px;color:#94a3b8;line-height:1.6;">
                  Kazivida &middot; Offline-first point of sale and inventory for every shop
                </p>
                <p style="margin:0;font-family:${FONT};font-size:12px;line-height:1.6;">
                  <a href="{{ .SiteURL }}/privacy" style="color:#64748b;text-decoration:underline;">Privacy</a>
                  <span style="color:#cbd5e1;">&nbsp;&middot;&nbsp;</span>
                  <a href="{{ .SiteURL }}/terms" style="color:#64748b;text-decoration:underline;">Terms</a>
                  <span style="color:#cbd5e1;">&nbsp;&middot;&nbsp;</span>
                  <a href="{{ .SiteURL }}/contact" style="color:#64748b;text-decoration:underline;">Support</a>
                </p>
              </td>
            </tr>
          </table>

        </td>
      </tr>
    </table>
  </body>
</html>
`;
}

const TEMPLATES = {
  confirm_signup: {
    subject: "Confirm your Kazivida account",
    ...{
      preheader: "One click to verify your email and open your shop.",
      eyebrow: "Welcome",
      title: "Confirm your email address",
      intro:
        "Thanks for signing up. Confirm that this is your email address to activate your Kazivida account and set up your shop.",
      action: button("Confirm email address"),
      after: `              <p style="margin:18px 0 0;text-align:center;font-family:${FONT};font-size:12px;color:#94a3b8;">This link expires in 24 hours.</p>${fallbackLink}`,
      reason:
        "You are receiving this because someone used this email address to create a Kazivida account. If that was not you, you can safely ignore this message and no account will be activated.",
    },
  },
  recovery: {
    subject: "Reset your Kazivida password",
    ...{
      preheader: "Use this link to choose a new password.",
      eyebrow: "Password reset",
      title: "Reset your password",
      intro:
        "We received a request to reset the password for your Kazivida account. Choose a new one with the button below.",
      action: button("Choose a new password"),
      after: `              <p style="margin:18px 0 0;text-align:center;font-family:${FONT};font-size:12px;color:#94a3b8;">For your security this link works once and expires soon.</p>${fallbackLink}`,
      reason:
        "If you did not ask for this, ignore this email. Your password stays the same and nobody can change it without access to this inbox.",
    },
  },
  invite: {
    subject: "You have been invited to Kazivida",
    ...{
      preheader: "Accept your invitation to join a shop on Kazivida.",
      eyebrow: "Invitation",
      title: "You have been invited",
      intro:
        "You have been invited to join a shop on Kazivida. Accept the invitation to create your account and get started.",
      action: button("Accept invitation"),
      after: fallbackLink,
      reason:
        "This invitation was sent to {{ .Email }}. If you were not expecting it, you can ignore this email.",
    },
  },
  magic_link: {
    subject: "Your Kazivida sign-in link",
    ...{
      preheader: "Sign in to Kazivida with one click.",
      eyebrow: "Sign in",
      title: "Sign in to Kazivida",
      intro:
        "Use the button below to sign in. You do not need to remember a password.",
      action: button("Sign in"),
      after: `              <p style="margin:18px 0 0;text-align:center;font-family:${FONT};font-size:12px;color:#94a3b8;">This link works once and expires soon.</p>${fallbackLink}`,
      reason:
        "If you did not try to sign in, ignore this email. Nobody can sign in without access to this inbox.",
    },
  },
  email_change: {
    subject: "Confirm your new Kazivida email",
    ...{
      preheader: "Confirm the change to your account email.",
      eyebrow: "Account security",
      title: "Confirm your new email address",
      intro:
        "You asked to change the email on your Kazivida account from {{ .Email }} to {{ .NewEmail }}. Confirm to finish the change.",
      action: button("Confirm new email"),
      after: fallbackLink,
      reason:
        "If you did not request this change, do not click the button. Sign in and change your password, or contact support.",
    },
  },
  reauthentication: {
    subject: "Your Kazivida security code",
    ...{
      preheader: "Your one-time security code.",
      eyebrow: "Security check",
      title: "Confirm it is you",
      intro:
        "Enter this code in Kazivida to confirm the sensitive change you are making.",
      action: codeBox,
      after: `              <p style="margin:22px 0 0;text-align:center;font-family:${FONT};font-size:12px;color:#94a3b8;">This code expires soon. Do not share it with anyone.</p>`,
      reason:
        "Kazivida staff never ask for this code. If you did not request it, ignore this email and consider changing your password.",
    },
  },
};

for (const [name, { subject: _subject, ...content }] of Object.entries(
  TEMPLATES,
)) {
  writeFileSync(join(OUT, `${name}.html`), layout(content));
}

const readme = `# Auth email templates

Generated by \`node scripts/build-email-templates.mjs\`. Edit the script, not these files.

Production does not read this folder. Paste each file into
**Supabase Dashboard > Authentication > Emails > Templates** and set the subject below.

| Template | File | Subject |
| --- | --- | --- |
${Object.entries(TEMPLATES)
  .map(([n, t]) => `| ${n.replace(/_/g, " ")} | \`${n}.html\` | ${t.subject} |`)
  .join("\n")}

The logo is loaded from \`{{ .SiteURL }}/email-logo.png\`, so Site URL (Authentication > URL
Configuration) must point at a host that serves it publicly.
`;
writeFileSync(join(OUT, "README.md"), readme);
console.log(
  `Wrote ${Object.keys(TEMPLATES).length} templates + README to supabase/templates/`,
);
