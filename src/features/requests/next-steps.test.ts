import { onTimeRegistrationNotice } from "./on-time-registration";
import { readyForReleaseInstruction } from "~/features/services/release-instructions";
import { describe, expect, it, vi } from "vitest";
import { nextSteps } from "./next-steps";
import { formatDateKey } from "~/lib/date";

describe("suggested CCRO visit", () => {
  const processing = {
    actionStatus: "processing", remarks: null, createdAt: "2026-12-03T17:00:00Z",
  };
  const input = {
    status: "processing", serviceCode: "CTC-LOCAL", paymentStatus: "unpaid", feesDue: 150,
    allowsMessages: false, attachments: [], logs: [processing],
    visitSlot: { stage: "processing", visit_at: "2026-12-07T01:15:00Z" },
  };
  const beforeVisit = new Date("2026-12-04T12:00:00+08:00");
  const visitInstruction = (over: Partial<Parameters<typeof nextSteps>[0]> = {}, now = beforeVisit) => {
    const result = nextSteps({ ...input, ...over }, now);
    return result?.kind === "steps" ? result.steps[0] : undefined;
  };
  const scheduled = (date: string) =>
    `Go to the CCRO office for final validation on ${formatDateKey(date)} at 9:15 AM (suggested visit time)`;
  const office = "Go to the CCRO office for final validation";

  it.each(["CTC-LOCAL", "OTCOLB-MARITAL", "OTCOLB-NONMARITAL", "MARRIAGE_ONTIME", "DEATH_ONTIME", "ELEC_ENDORSEMENT"])(
    "shows the saved Philippine visit time for %s", (serviceCode) => {
      expect(visitInstruction({ serviceCode })).toBe(scheduled("2026-12-07"));
    },
  );

  it.each(["MARRIAGE_DELAYED", "DEATH_DELAYED", "MARRIAGE_LICENSE", "DCOLB-0079-BRAP", "BIRTH_DELAYED", "RA9048-CCE", "RA9048-CFN", "RA9048_10172"])(
    "schedules final validation and uses a separate readiness date to schedule claiming for %s", (serviceCode) => {
      expect(visitInstruction({ serviceCode })).toBe(scheduled("2026-12-07"));
      const checked = { ...processing, actionStatus: "hard_copies_validated", createdAt: "2026-12-07T09:30:00+08:00" };
      const ready = { ...processing, actionStatus: "ready_for_release", createdAt: "2026-12-18T15:00:00+08:00" };
      const logs = [processing, checked];
      expect(visitInstruction({ serviceCode, logs })).toBe("Wait for CCRO to mark your request Ready for Release.");
      expect(visitInstruction({ serviceCode, status: "ready_for_release", logs })).not.toContain("suggested visit time");
      expect(visitInstruction(
        { serviceCode, status: "ready_for_release", logs: [...logs, ready],
          visitSlot: { stage: "ready_for_release", visit_at: "2026-12-21T02:00:00Z" } },
        new Date(ready.createdAt),
      )).toBe(`Go to the CCRO office to claim your document on ${formatDateKey("2026-12-21")} at 10:00 AM (suggested visit time)`);
    },
  );

  it("keeps the fee instruction alongside a posting-service claiming visit", () => {
    const result = nextSteps({
      ...input, serviceCode: "MARRIAGE_LICENSE", status: "ready_for_release",
      visitSlot: { ...input.visitSlot, stage: "ready_for_release" },
      logs: [{ ...processing, actionStatus: "ready_for_release" }],
    }, beforeVisit);
    expect(result).toEqual({ kind: "steps", steps: [
      expect.stringContaining("to claim your document"),
      readyForReleaseInstruction("unpaid", 150),
    ] });
    expect(visitInstruction({
      serviceCode: "MARRIAGE_LICENSE", status: "ready_for_release", feesDue: 0,
      logs: [{ ...processing, actionStatus: "ready_for_release" }],
    })).toBe(readyForReleaseInstruction("unpaid", 0));
  });

  it("uses the latest validation and keeps the date stable when the page is reopened", () => {
    const earlier = { ...processing, createdAt: "2026-12-02T12:00:00+08:00" };
    const logs = [earlier, processing];
    expect(visitInstruction({ logs })).toBe(scheduled("2026-12-07"));
    expect(visitInstruction({ logs }, new Date("2026-12-07T08:00:00+08:00"))).toBe(scheduled("2026-12-07"));
    expect(visitInstruction({ logs }, new Date("2026-12-07T10:00:00+08:00"))).toContain("suggested visit time has passed");
  });

  it("keeps immediate office guidance when no slot was assigned", () => {
    expect(visitInstruction({ serviceCode: "DEATH_ONTIME", visitSlot: null })).toBe(office);
  });

  it("omits the time for inquiries, walk-ins, checked originals, and older requests without a timestamp", () => {
    expect(visitInstruction({ serviceCode: "EMAIL_INQUIRY", allowsMessages: true, visitSlot: null })).toBe(office);
    expect(visitInstruction({ formData: { intake_channel: "walk_in" }, visitSlot: null })).toBe(office);
    expect(visitInstruction({ logs: [processing, { ...processing, actionStatus: "hard_copies_validated" }] })).toBe(office);
    expect(visitInstruction({ logs: [], visitSlot: null })).toBe(office);
  });
});

const ready = (over: { feesDue: number; paymentStatus: string | null; allowsMessages?: boolean }) =>
  nextSteps({
    status: "ready_for_release",
    allowsMessages: false,
    attachments: [],
    logs: [],
    ...over,
  });

describe("what to do next once a request is ready for release", () => {
  it("directs delayed death applicants to pay during posting and wait before claiming", () => {
    const input = { status: "processing", serviceCode: "DEATH_DELAYED", postingStartDate: "2026-11-10",
      paymentStatus: "unpaid", feesDue: 620, allowsMessages: false, attachments: [], logs: [] };
    const unpaid = nextSteps(input);
    expect(unpaid?.kind === "steps" && unpaid.steps.at(-1)).toBe("Pay at the CCRO cashier, then wait for the posting period and registration to finish before claiming.");
    const paid = nextSteps({ ...input, paymentStatus: "verified" });
    expect(paid?.kind === "steps" && paid.steps.at(-1)).toBe("Payment is verified. Wait for the posting period and registration to finish before claiming.");
  });
  it("adds bringing the fee, with the amount, when one is owed", () => {
    expect(ready({ feesDue: 150, paymentStatus: "unpaid" })).toEqual({
      kind: "steps",
      steps: [
        "Please pay ₱150.00 at the CCRO cashier.",
      ],
    });
  });

  it("waits for the cashier to confirm a free request", () => {
    expect(ready({ feesDue: 0, paymentStatus: "unpaid" })).toEqual({
      kind: "steps",
      steps: ["Please wait for the cashier to confirm that no payment is required."],
    });
  });

  it("does not mention payment once the cashier has verified it", () => {
    expect(ready({ feesDue: 150, paymentStatus: "verified" })).toEqual({
      kind: "steps",
      steps: ["Your document is ready to be claimed from the CCRO staff."],
    });
  });

  it("tells the applicant not to visit while staff are still working", () => {
    for (const status of ["submitted"]) {
      expect(
        nextSteps({
          status,
          paymentStatus: "unpaid",
          feesDue: 150,
          allowsMessages: false,
          attachments: [],
          logs: [],
        }),
      ).toEqual({
        kind: "line",
        text: "No need to visit yet. Your uploaded requirements are awaiting staff review.",
      });
    }
  });

  it.each(["MARRIAGE_DELAYED", "MARRIAGE_ONTIME", "BIRTH_ONTIME", "OTCOLB-MARITAL", "OTCOLB-NONMARITAL", "DEATH_ONTIME", "EMAIL_INQUIRY", "CTC", undefined])("sends a processing applicant to the office with hard copies for %s", (serviceCode) => {
    expect(
      nextSteps({
        status: "processing",
        serviceCode,
        postingStartDate: "2026-11-01",
        paymentStatus: "unpaid",
        feesDue: 0,
        allowsMessages: serviceCode === "EMAIL_INQUIRY",
        attachments: [],
        logs: [],
      }),
    ).toEqual({
      kind: "steps",
      ...(onTimeRegistrationNotice(serviceCode)
        ? { registrationNotice: onTimeRegistrationNotice(serviceCode, {}, undefined, false) }
        : {}),
      steps: [
        "Go to the CCRO office for final validation",
        "Bring your original documents and hard copies of your requirements",
        "Bring your tracking number (a printout of your acknowledgment, or write it down)",
      ],
    });
  });

  it("sends an inquiry to the messages, with no visit and no money", () => {
    expect(ready({ feesDue: 150, paymentStatus: "unpaid", allowsMessages: true })).toEqual({
      kind: "steps",
      steps: ["Read CCRO's reply in the messages"],
    });
  });
});

describe("on-time registration deadline", () => {
  it.each([
    ["DEATH_ONTIME", undefined, "2026-12-04", "2026-12-05", "2026-12-06"],
    ["MARRIAGE_ONTIME", "with_license", "2026-11-19", "2026-11-20", "2026-11-21"],
    ["MARRIAGE_ONTIME", "article_34", "2026-12-04", "2026-12-05", "2026-12-06"],
    ["MARRIAGE_ONTIME", "pd_1083", "2026-12-04", "2026-12-05", "2026-12-06"],
  ])("shows the deadline during processing and stops at readiness for %s (%s)",
    (serviceCode, basis, dayBefore, deadline, dayAfter) => {
      vi.useFakeTimers();
      try {
        for (const status of ["processing", "ready_for_release"]) {
          for (const [today, expected] of [
            [dayBefore, "On-time registration deadline:"],
            [deadline, "On-time registration deadline:"],
            [dayAfter, "deadline has passed"],
          ]) {
            vi.setSystemTime(new Date(`${today}T12:00:00+08:00`));
            const result = nextSteps({
              status, serviceCode,
              formData: { event_date: "2026-11-05", marriage_license_basis: basis },
              feesDue: 0, paymentStatus: "unpaid", allowsMessages: false,
              attachments: [], logs: [],
            });
            expect(result?.kind).toBe("steps");
            if (result?.kind !== "steps") throw new Error("Expected office instructions");
            if (status === "processing") expect(result.registrationNotice).toContain(expected);
            else expect(result.registrationNotice).toBeUndefined();
          }
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["BIRTH_ONTIME", "OTCOLB-MARITAL", "OTCOLB-NONMARITAL", "MARRIAGE_ONTIME", "DEATH_ONTIME"])(
    "keeps the processing countdown and removes it at readiness for %s",
    (serviceCode) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-11T12:00:00+08:00"));
      try {
        for (const status of ["processing", "ready_for_release"]) {
          for (const payment of [
            { feesDue: 0, paymentStatus: "unpaid" },
            { feesDue: 150, paymentStatus: "unpaid" },
            { feesDue: 150, paymentStatus: "verified" },
          ]) {
            const result = nextSteps({
              status,
              serviceCode,
              formData: { event_date: "2026-11-05", marriage_license_basis: "with_license" },
              ...payment,
              allowsMessages: false,
              attachments: [],
              logs: [],
            });
            expect(result?.kind).toBe("steps");
            if (result?.kind !== "steps") throw new Error("Expected office instructions");
            if (status === "processing") {
              expect(result.registrationNotice).toContain(
                serviceCode === "MARRIAGE_ONTIME" ? "November 20, 2026" : "December 5, 2026",
              );
            } else {
              expect(result.registrationNotice).toBeUndefined();
            }
            expect(result.steps).toContain(status === "processing"
              ? "Go to the CCRO office for final validation"
              : readyForReleaseInstruction(payment.paymentStatus, payment.feesDue));
          }
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["BIRTH_ONTIME", "OTCOLB-MARITAL", "OTCOLB-NONMARITAL", "MARRIAGE_ONTIME", "DEATH_ONTIME"])(
    "keeps the CCRO deadline visible for %s after submission",
    (serviceCode) => {
      for (const status of ["submitted"]) {
        expect(nextSteps({
          status,
          serviceCode,
          paymentStatus: "unpaid",
          feesDue: 0,
          allowsMessages: false,
          attachments: [],
          logs: [],
        })).toEqual({ kind: "line", text: onTimeRegistrationNotice(serviceCode) });
      }
    },
  );
});

describe("under validation instructions", () => {
  it.each([
    ["CTC", false, "your uploaded documents"],
    ["MARRIAGE_DELAYED", false, "your uploaded documents"],
    ["BIRTH_ONTIME", false, "your uploaded documents"],
    ["EMAIL_INQUIRY", true, "your inquiry"],
  ] as const)("uses suitable wording for %s", (serviceCode, allowsMessages, subject) => {
    const result = nextSteps({
      status: "under_validation",
      serviceCode,
      allowsMessages,
      paymentStatus: "unpaid",
      feesDue: 0,
      attachments: [],
      logs: [],
    });
    expect(result?.kind).toBe("line");
    if (result?.kind !== "line") return;
    expect(result.text).toContain(`CCRO is currently reviewing ${subject}.`);
    expect(result.text).toContain("notify you of updates or needed corrections.");
    const notice = onTimeRegistrationNotice(serviceCode);
    if (notice) expect(result.text).toContain(notice);
  });
});
