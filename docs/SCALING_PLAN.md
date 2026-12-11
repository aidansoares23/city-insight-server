# Scaling plan: ready for a traffic spike

Pinned 2026-12-10. For the day CityInsight gets posted somewhere big (a Reddit thread, a newsletter).
Based on the read audit of the same date. Re-check the numbers before acting; they drift as the code changes.

## Where things stand

| Piece | Plan | What runs out first |
|---|---|---|
| Firestore | Spark (free): 50k reads, 20k writes a day | **Reads.** When they run out, every uncached page errors until midnight Pacific. Happened once already (2026-12-08). |
| API server | Render Starter ($7/mo, already paid for): one always-on instance, 512 MB | **Restarts on deploy** empty the in-memory caches; one instance is the ceiling on CPU. Doesn't sleep. |
| Client | Vercel Hobby | Unlikely to be the limit. Hobby is non-commercial only. |
| AI (Haiku) | `AI_DAILY_BUDGET_USD` (default $2), `AI_DAILY_USER_LIMIT` (10 asks/user/day) | Already capped. A spike can't run up a bill; Ask just says it's out for the day. |
| Abuse | Per-IP limits per 15 min: API 300, summary 60, AI 20, auth 20, feedback 5 | Fine. Vercel's IP is trusted only with the proxy secret. |

**Reads per page view** (warm caches, signed-out mix): about 4 before server #25, roughly 1.5–2 after.
**Free-quota ceiling:** about 12k page views a day before #25, about 25–30k after. A post that takes off can bring 20–50k visitors in a day, with most of them in the first few hours.

## Phase 1: done (server #25, client #33)

- AI summary served from memory (was 3 reads on every city view).
- City details no longer loads 10 unused reviews.
- Review list cached per city for 6 h; a write clears only its own city.
- Signed-in reactions: one query per city instead of a read per review.
- Favorite check is one read instead of the whole list.

## Phase 2: before posting

In order of payoff:

1. ~~Let Vercel's CDN serve public city data~~: **done 2026-12-11** (server #26, client #37). The API sends `Vercel-CDN-Cache-Control` on public city GETs (60 s for data that moves with reviews, 1 h otherwise) and the proxy middleware opts in with `x-vercel-enable-rewrite-caching: 1`, needed because the project predates April 2026. Verified on prod: second request `x-vercel-cache: HIT`; `/reviews` and `/me` always MISS.
2. ~~Stop Render sleeping~~: already on Starter. Don't deploy during a spike: each deploy restarts the server and empties its caches.
3. **Firestore safety net** (free unless used). Move to Blaze (pay as you go) **with a budget alert at $1–5**. Over the free tier, reads cost about $0.06 per 100k, so even a 1M-read day costs well under $1. The point is that the site stays up instead of erroring at 50k. Without this, the 50k ceiling is a hard outage.
4. **Admin Users tab** (M). Reads every review to count reviews per user. Keep a count on the user doc, updated in the review transaction. Only matters once reviews number in the thousands, but on a spike day just don't open it.
5. **Ask chat list** (S). `/ai/sessions` reads all of a user's chats on every visit. Add `orderBy(lastActiveAt).limit(30)`.

## Phase 3: spike-day checklist

- [ ] Phase 2 item 3 (Firestore safety net) done, or a decision to skip it.
- [ ] No deploys for a few hours before posting, and hit the main pages once so the caches are warm.
- [ ] Keep open: Firestore usage (Firebase console → Usage), Render metrics/logs, Vercel analytics.
- [ ] Don't open admin Users or run review search during the peak (both scale with all reviews).
- [ ] Don't run the weekly data scripts or a livability recalculation during the peak.
- [ ] If reads climb toward the limit on Spark: set `AI_ENABLED=false` on Render (Ask and new summaries stop; cached summaries still show), and post a short "busy, back soon" note.
- [ ] If the server is overloaded: Render → scale up the instance size for the day, then back down.
- [ ] Afterwards: note peak visitors, reads used and anything that broke here, for next time.

## Phase 4: only if it keeps growing

Not worth doing before there's real, sustained traffic:

- Several Render instances need a shared cache (Redis) or the in-memory caches multiply reads per instance.
- Precompute city pages as static JSON at deploy time; the API would then serve only reviews, accounts and Ask.
- Livability rescoring at 400+ cities (~13 reads per city per run) should move to a nightly job.
- Review lists past 10k reviews: denormalize reaction counts onto review docs instead of reading reaction docs.

## Leave alone

These look wasteful but cost nothing at this scale: several pages each fetching `/cities` (served from one cached doc), the extra user-doc read on `/me`, the health heartbeat, the 5-minute suspension list reload, the AI budget check, Ask's per-question reads (quota-capped).
