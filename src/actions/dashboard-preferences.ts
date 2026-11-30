"use server";

import { cookies } from "next/headers";
import { requireInvestor } from "@/lib/auth";
import {
  HIDE_PAST_INVESTMENTS_COOKIE,
  HIDE_PAST_INVESTMENTS_MAX_AGE,
} from "@/lib/dashboard-preferences";

export async function setPastInvestmentsHidden(formData: FormData) {
  const profile = await requireInvestor();
  const cookieStore = await cookies();
  if (formData.get("hide") === "true") {
    cookieStore.set(HIDE_PAST_INVESTMENTS_COOKIE, profile.id, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: HIDE_PAST_INVESTMENTS_MAX_AGE,
    });
  } else {
    cookieStore.delete(HIDE_PAST_INVESTMENTS_COOKIE);
  }
}
