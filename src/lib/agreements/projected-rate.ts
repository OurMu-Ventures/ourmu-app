import { formatBpsPercent } from "@/lib/actual-returns";

export function renderAgreementProjectedRate(template: string, rateBps: number) {
  return template.replaceAll("{{PROJECTED_RETURN_RATE}}", formatBpsPercent(rateBps));
}
