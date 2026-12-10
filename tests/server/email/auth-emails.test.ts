import { describe, expect, it } from "vitest";
import { renderAuthEmail, sendAuthEmail } from "../../../src/server/email/auth-emails.js";

describe("renderAuthEmail", () => {
  it("puts the code in the subject and body of code emails, spaced for reading", () => {
    const mail = renderAuthEmail({
      kind: "signup_code",
      to: "a@example.com",
      code: "418207",
      appUrl: "https://app.example",
    });
    expect(mail.subject).toBe("418 207 is your Travel HQ verification code");
    expect(mail.text).toContain("418 207");
    expect(mail.html).toContain("418 207");
    expect(mail.html).not.toContain("expecting this invitation");
  });

  it("sends no code when none is needed", () => {
    for (const kind of ["already_registered", "invite_required"] as const) {
      const mail = renderAuthEmail({ kind, to: "a@example.com", appUrl: "https://app.example" });
      expect(mail.text).not.toMatch(/\d{3} \d{3}/);
    }
  });

  it("escapes the address it quotes", () => {
    const mail = renderAuthEmail({
      kind: "invite_required",
      to: "<b>@example.com",
      appUrl: "https://app.example",
    });
    expect(mail.html).toContain("&lt;b&gt;@example.com");
    expect(mail.html).not.toContain("<b>@example.com");
  });
});

describe("sendAuthEmail", () => {
  it("reports a missing binding instead of throwing, and never logs the recipient or code", async () => {
    expect(
      await sendAuthEmail(
        {},
        { kind: "reset_code", to: "a@example.com", code: "123456", appUrl: "https://x" },
      ),
    ).toEqual({
      status: "skipped",
      reason: "Outbound email binding is not configured",
    });
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      const result = await sendAuthEmail(
        {
          EMAIL: {
            send: async () => {
              throw new Error("provider exploded");
            },
          },
          EMAIL_FROM: "no-reply@example.com",
        },
        { kind: "reset_code", to: "a@example.com", code: "123456", appUrl: "https://x" },
      );
      expect(result).toEqual({ status: "failed", reason: "provider exploded" });
    } finally {
      console.warn = original;
    }
    expect(warnings.join("\n")).not.toContain("a@example.com");
    expect(warnings.join("\n")).not.toContain("123456");
  });
});
