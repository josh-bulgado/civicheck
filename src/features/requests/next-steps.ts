import { onTimeRegistrationNotice } from "./on-time-registration";
import { needsMarriagePosting, postingToday } from "./marriage-posting";
import { endorsementClaimingSteps, endorsementWaitingMessage, type EndorsementDetails } from "./electronic-endorsement-release";
import { getLogNote, hasCurrentOriginalDocumentCheck } from "~/features/requests/request-workflow";
import { readyForReleaseInstruction } from "~/features/services/release-instructions";
import { formatDateKey, formatOfficeTime } from "~/lib/date";

/** What the applicant is told to do next on their request page. */
export type NextStepsView =
  | { kind: "steps"; steps: string[]; registrationNotice?: string }
  | { kind: "line"; text: string };

interface NextStepsInput {
  endorsement?: EndorsementDetails | null;
  postingStartDate?: string | null;
  visitSlot?: { stage: string; visit_at: string } | null;
  status: string;
  serviceCode?: string | null;
  formData?: Record<string, unknown>;
  paymentStatus: string | null;
  feesDue: number;
  allowsMessages: boolean;
  attachments: {
    requirementName: string;
    subjectRole: string | null;
    verificationStatus: string;
  }[];
  logs: { actionStatus: string; remarks: string | null; createdAt?: string }[];
}

function visitLogs(input: NextStepsInput) {
  const code = input.serviceCode?.toUpperCase();
  if (!code || input.formData?.intake_channel === "walk_in" || input.allowsMessages || code === "EMAIL_INQUIRY" ||
    input.logs.some((log) => log.actionStatus === "walk_in_accepted")) return [];

  return input.logs.flatMap(({ actionStatus, createdAt }) =>
    createdAt && Number.isFinite(Date.parse(createdAt)) ? [{ actionStatus, createdAt }] : []);
}

function hasPostingPeriod(serviceCode?: string | null) {
  const code = serviceCode?.toUpperCase() ?? "";
  return needsMarriagePosting(code) || code === "BIRTH_DELAYED" || code.startsWith("DCOLB-") ||
    code.startsWith("RA9048") || code.startsWith("RA10172");
}

function suggestedVisit(input: NextStepsInput, purpose: string, now: Date) {
  const slot = input.visitSlot;
  if (!slot || slot.stage !== input.status) return null;
  const visitAt = new Date(slot.visit_at);
  if (!Number.isFinite(visitAt.getTime())) return null;
  if (now > visitAt) {
    return `Your suggested visit time has passed. Go to the CCRO during office hours ${purpose}`;
  }
  return `Go to the CCRO office ${purpose} on ${formatDateKey(postingToday(visitAt))} at ${formatOfficeTime(slot.visit_at)} (suggested visit time)`;
}
/**
 * Digital validation does not replace the physical check, so once a request is
 * processing, applicants bring hard copies for final validation.
 *
 * Null for a request that has ended (released or rejected): there is no next.
 */
export function nextSteps(input: NextStepsInput, now = new Date()): NextStepsView | null {
  const { status } = input;

  if (status === "released" || status === "rejected" || status === "cancelled") return null;

  const registrationNotice = onTimeRegistrationNotice(input.serviceCode, input.formData, undefined, status !== "processing");
  const notice = registrationNotice ? { registrationNotice } : {};

  // Requirements accepted online; the hard copies still need the final check.
  if (status === "processing") {
    if (input.serviceCode === "ELEC_ENDORSEMENT" && input.endorsement?.endorsedOn) {
      return { kind: "steps", steps: [endorsementWaitingMessage(input.endorsement),
        ...(input.paymentStatus !== "verified" ? ["Pay the service fee at the CCRO cashier. Payment does not mean the final certificate is ready."] : []),
      ] };
    }
    const logs = visitLogs(input);
    const originalsChecked = hasCurrentOriginalDocumentCheck(logs);
    const visit = !originalsChecked
      ? suggestedVisit(input, "for final validation", now)
      : null;
    const delayedDeathPayment = input.serviceCode === "DEATH_DELAYED" && input.postingStartDate
      ? input.paymentStatus === "verified"
        ? "Payment is verified. Wait for the posting period and registration to finish before claiming."
        : "Pay at the CCRO cashier, then wait for the posting period and registration to finish before claiming."
      : null;
    if (originalsChecked && hasPostingPeriod(input.serviceCode)) {
      return { kind: "steps", steps: [delayedDeathPayment ?? "Wait for CCRO to mark your request Ready for Release."] };
    }
    return {
      kind: "steps",
      ...notice,
      steps: [
        visit ?? "Go to the CCRO office for final validation",
        "Bring your original documents and hard copies of your requirements",
        "Bring your tracking number (a printout of your acknowledgment, or write it down)",
        ...(input.serviceCode === "ELEC_ENDORSEMENT" && input.paymentStatus !== "verified"
          ? ["Pay the service fee at the CCRO cashier. Payment does not mean the final certificate is ready."] : []),
        ...(delayedDeathPayment ? [delayedDeathPayment] : []),
      ],
    };
  }

  if (status === "under_validation") {
    const subject = input.allowsMessages ? "your inquiry" : "your uploaded documents";
    const instruction = `CCRO is currently reviewing ${subject}. We’ll notify you of updates or needed corrections.`;
    return { kind: "line", text: registrationNotice ? `${instruction}\n\n${registrationNotice}` : instruction };
  }

  if (
    status === "submitted" &&
    registrationNotice
  ) {
    return { kind: "line", text: registrationNotice };
  }

  if (status === "submitted") {
    return {
      kind: "line",
      text: input.allowsMessages
        ? "No need to visit yet. Your inquiry is awaiting staff review."
        : "No need to visit yet. Your uploaded requirements are awaiting staff review.",
    };
  }

  if (status === "ready_for_release") {
    if (input.serviceCode === "ELEC_ENDORSEMENT") {
      return { kind: "steps", steps: [
        "Your final PSA certificate is available.",
        ...(input.paymentStatus !== "verified" ? [readyForReleaseInstruction(input.paymentStatus, input.feesDue)] : []),
        ...endorsementClaimingSteps(input.endorsement),
      ] };
    }
    // Staff have completed the office check, so the countdown stops here.
    // An inquiry is answered in the thread: no visit, so no originals.
    if (input.allowsMessages) {
      return { kind: "steps", steps: ["Read CCRO's reply in the messages"] };
    }
    const instruction = readyForReleaseInstruction(input.paymentStatus, input.feesDue);
    const visit = suggestedVisit(input, "to claim your document", now);
    if (visit) {
      return { kind: "steps", steps: [visit, ...(input.paymentStatus === "verified" ? [] : [instruction])] };
    }
    return { kind: "steps", steps: [instruction] };
  }

  if (status === "incomplete") {
    const rejected = input.attachments.find(
      (doc) => doc.verificationStatus === "rejected",
    );
    if (rejected) {
      const role = rejected.subjectRole ? `${rejected.subjectRole}: ` : "";
      return { kind: "line", text: `${role}${rejected.requirementName}${registrationNotice ? `. ${registrationNotice}` : ""}` };
    }
    // Nothing was rejected file by file, so say what staff said.
    const sentBack = [...input.logs]
      .reverse()
      .find((log) => log.actionStatus === "incomplete");
    const note = getLogNote("incomplete", sentBack?.remarks ?? null, "applicant");
    if (note) return { kind: "line", text: registrationNotice ? `${note} ${registrationNotice}` : note };
  }

  if (registrationNotice && status === "incomplete") return { kind: "line", text: registrationNotice };

  // Wait until processing unless another instruction applies.
  return {
    kind: "line",
    text: "No need to visit yet. We'll notify you when it's ready for release.",
  };
}
