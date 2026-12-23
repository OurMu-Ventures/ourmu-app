import { z } from "zod";

// Input schemas for the commands in src/lib/commands/applications.ts. Pure, so
// tool metadata can import them without loading server code.

export { invitationSchema as invitationInput } from "@/lib/validation";

/** One application invitation, by id. */
export const invitationIdInput = z.object({
  invitationId: z
    .uuid()
    .describe("The invitation's id, from the list of invitations."),
});
export type InvitationIdInput = z.infer<typeof invitationIdInput>;

/** An administrator's decision on one submitted application. */
export const applicationDecisionInput = z.object({
  applicationId: z
    .uuid()
    .describe("The application's id, from the list of applications."),
  verificationReference: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Reference to the offline identity check. Must not contain the national ID number or other sensitive data.",
    ),
  notes: z
    .string()
    .trim()
    .optional()
    .describe("Optional review notes. No sensitive data."),
});
export type ApplicationDecisionInput = z.infer<typeof applicationDecisionInput>;
