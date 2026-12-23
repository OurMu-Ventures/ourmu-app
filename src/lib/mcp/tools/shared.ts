import type { z } from "zod";

// Helpers for tool metadata. Pure: no server imports.

/**
 * Several forms make the administrator type a phrase (ALLOCATE, ACTIVATE,
 * EXPIRE, …) in a field called `confirmation`. Tools keep that deliberate
 * step, but `confirmation` is the wrapper's own argument (the emailed code),
 * so in a tool the phrase is called `typedConfirmation`.
 *
 * In the metadata: `inputSchema: withTypedConfirmation(commandSchema)`.
 * In the handler:  `command(ctx, fromTypedConfirmation(input))`.
 */
export function withTypedConfirmation<
  Shape extends z.ZodRawShape & { confirmation: z.ZodType },
>(schema: z.ZodObject<Shape>) {
  const { confirmation } = schema.shape;
  return schema
    .omit({ confirmation: true } as Parameters<typeof schema.omit>[0])
    .extend({ typedConfirmation: confirmation }) as unknown as z.ZodObject<
    Omit<Shape, "confirmation"> & { typedConfirmation: Shape["confirmation"] }
  >;
}

/** The command's own input again: `typedConfirmation` back to `confirmation`. */
export function fromTypedConfirmation<T extends { typedConfirmation: unknown }>(
  input: T,
): Omit<T, "typedConfirmation"> & { confirmation: T["typedConfirmation"] } {
  const { typedConfirmation, ...rest } = input;
  return { ...rest, confirmation: typedConfirmation };
}
