# Partner emails

What the portal emails a partner, and why each event sends one email rather than several. Every To and CC address counts against the email provider's daily allowance, which sign-in links share (see `docs/queue-worker.md`), so an extra email per event delays everything behind it on busy days.

## One email per event

| Event | Email | Team copied |
| --- | --- | --- |
| Partner reserves an investment | Reservation recorded, with payment instructions | No |
| Admin activates an investment | Investment active, receipt attached | No |
| Investment matures | Maturity notice with the payout choices | Yes |
| Partner records or revises a maturity choice | Choice recorded | No |
| Admin needs the partner to confirm or revise | Action needed | Yes |
| Admin fulfils a maturity instruction with a reinvestment | Reinvestment active, receipt attached | No |
| Admin fulfils a payout-only instruction | Maturity instruction fulfilled | No |

Queued emails go to every verified address on the account. Sign-in links and email-change confirmations are sent directly and are not listed here.

## What is deliberately not sent

- **No "agreement is ready" email.** The agreement document is still generated after activation. The "investment active" email links to the investment page and says the signed agreement can be downloaded there, when the investment has one. Offline placements and offline-authorized reinvestments have no electronic agreement, so their email does not mention one.
- **No separate fulfilment notice when a fulfilment reinvests.** The reinvestment's receipt email states the actual return, the amount paid out and the amount reinvested. It is sent once the receipt document exists, so it follows the fulfilment by the time that job takes.

## Team copies

Admin → Settings → Maturity email contacts lists the team addresses. When enabled:

- the maturity notice and the action-needed email copy those addresses on the delivery to the partner's primary address;
- every maturity email uses them as its reply address, so a partner's reply reaches the team whether or not the team was copied.

Each copied address costs one unit of the daily allowance per email. A single shared address costs a third of three individual ones.

## Rollout of `20261219090000_fewer_partner_emails.sql`

Deploy the application first, then apply the migration with `supabase db push --dry-run` and `supabase db push`. In that order a fulfilment in between sends both the fulfilment notice and the new receipt email. In the reverse order it would send a receipt email that does not yet report the payout.

The migration redefines `fan_out_maturity_email` and `fulfill_maturity_instruction` with no change other than which emails are queued and copied. Emails already queued keep the routing they were queued with.
