"use server";
import { z } from "zod";
import { requireInvestor, requireAdmin } from "@/lib/auth";
import {
  webContext,
  type CommandDb,
  type InvestorCtx,
} from "@/lib/commands/context";
import {
  anyReservation,
  type ReservationScope,
  finalizeDepositSlip as finalizeDepositSlipCommand,
  listDepositSlips as listDepositSlipsCommand,
  removeDepositSlip as removeDepositSlipCommand,
  reserveDepositSlip as reserveDepositSlipCommand,
  viewDepositSlip as viewDepositSlipCommand,
} from "@/lib/commands/deposit-slips";
import { dataOrThrow } from "@/lib/commands/web";
import { slipClient, type DepositSlip } from "@/lib/deposit-slips";
// Who is calling, and whose reservations they may work with: a partner their
// own, an administrator (two-factor checked) any partner's.
async function accessible(id: string): Promise<{
  ctx: InvestorCtx;
  investmentId: string;
  scope: ReservationScope | undefined;
}> {
  const profile = await requireInvestor();
  if (profile.role === "admin") await requireAdmin();
  const source = {
    createAdminClient: (signal?: AbortSignal) =>
      slipClient(signal) as unknown as CommandDb,
  };
  const investmentId = z.uuid().parse(id);
  if (profile.role === "admin") {
    const ctx = webContext.admin(profile, source);
    return { ctx, investmentId, scope: anyReservation(ctx) };
  }
  return {
    ctx: webContext.investor(profile, source),
    investmentId,
    scope: undefined,
  };
}
export async function listDepositSlips(
  investmentId: string,
): Promise<DepositSlip[]> {
  const { ctx, scope } = await accessible(investmentId);
  return dataOrThrow(await listDepositSlipsCommand(ctx, { investmentId }, scope))
    .slips;
}
export async function reserveDepositSlip(
  investmentId: string,
  mime: string,
  bytes: number,
) {
  const { ctx, scope } = await accessible(investmentId);
  return dataOrThrow(
    await reserveDepositSlipCommand(ctx, { investmentId, mime, bytes }, scope),
  ).slip;
}
export async function finalizeDepositSlip(investmentId: string, id: string) {
  const { ctx, scope } = await accessible(investmentId);
  dataOrThrow(
    await finalizeDepositSlipCommand(
      ctx,
      { investmentId, slipId: z.uuid().parse(id) },
      scope,
    ),
  );
}
export async function removeDepositSlip(investmentId: string, id: string) {
  const { ctx, scope } = await accessible(investmentId);
  dataOrThrow(
    await removeDepositSlipCommand(
      ctx,
      { investmentId, slipId: z.uuid().parse(id) },
      scope,
    ),
  );
}
export async function viewDepositSlip(investmentId: string, id: string) {
  const { ctx, scope } = await accessible(investmentId);
  return dataOrThrow(
    await viewDepositSlipCommand(
      ctx,
      { investmentId, slipId: z.uuid().parse(id) },
      { seconds: 60, scope },
    ),
  ).url;
}
