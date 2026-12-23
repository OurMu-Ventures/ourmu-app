import { z } from "zod";

import { emailSchema } from "@/lib/validation";

// Input schemas for the commands in src/lib/commands/profile.ts. Pure, so tool
// metadata can import them without loading server code.

export { nextOfKinSchema as nextOfKinInput } from "@/lib/validation";

/** An email address to add to, or make the primary of, the caller's account. */
export const emailContactInput = z.object({
  email: emailSchema.describe("The email address."),
});
export type EmailContactInput = z.infer<typeof emailContactInput>;

/** One of the caller's own additional email contacts. */
export const emailContactIdInput = z.object({
  emailId: z
    .uuid()
    .describe("id of one of the caller's own email contacts, from the profile."),
});
export type EmailContactIdInput = z.infer<typeof emailContactIdInput>;

/** The token of the confirmation link emailed to the new primary address. */
export const primaryEmailConfirmationInput = z.object({
  token: z
    .string()
    .min(1)
    .max(200)
    .describe(
      "The token in the confirmation link emailed to the new address (the value after token=).",
    ),
});
export type PrimaryEmailConfirmationInput = z.infer<
  typeof primaryEmailConfirmationInput
>;

/** A request to close the caller's own portal account. */
export const accountClosureInput = z.object({
  reason: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .describe("Optional reason, at most 1,000 characters."),
});
export type AccountClosureInput = z.infer<typeof accountClosureInput>;

/**
 * The same fields before they are checked. The email-contact commands check
 * their own input, after the role and fresh-session refusals, so a form gets
 * its messages in the order it always did.
 */
export type Unchecked<T> = { [K in keyof T]: unknown };
