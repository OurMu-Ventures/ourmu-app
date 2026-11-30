"use server";

import { cookies } from "next/headers";
import { requireInvestor } from "@/lib/auth";
import {
  HIDE_PAST_INVESTMENTS_MAX_AGE,
  hidePastInvestmentsCookie,
} from "@/lib/dashboard-preferences";

export async function setPastInvestmentsHidden(formData: FormData) {
  const profile = await requireInvestor();
  const cookieStore = await cookies();
  const name = hidePastInvestmentsCookie(profile.id);
  if (formData.get("hide") === "true") {
    cookieStore.set(name, "1", {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: HIDE_PAST_INVESTMENTS_MAX_AGE,
    });
  } else {
    cookieStore.delete(name);
  }
}
