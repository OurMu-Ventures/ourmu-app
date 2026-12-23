import { z } from "zod";

// Input of the offline reinvestment commands that is not already a schema in
// "@/lib/offline-reinvestment". Pure: zod only.

export const offlineRevocationInput = z.object({
  authorizationId: z.uuid(),
  reason: z.string().trim().min(10).max(2000),
});
export type OfflineRevocationInput = z.infer<typeof offlineRevocationInput>;
