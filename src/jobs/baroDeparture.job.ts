/**
 * Job: Baro Departure (Sunday)
 *
 * Runs hourly around Baro's departure time on Sunday, and is safe to repeat:
 * a run before he leaves does nothing, and a run after only finishes what an
 * earlier one could not.
 * Flow:
 *   1. Read the `current` document — if expiry is still in the future, Baro
 *      hasn't left yet and we bail early.
 *   2. Baro just left: clear all votes and send the departure notification,
 *      once per visit.
 *   3. Poll the Baro API until it returns a new (future) expiration time,
 *      signalling the next visit cycle has been published.
 *   4. Upsert the `current` document with the new cycle's activation/expiry.
 */
import { fetchBaroData, fetchFromWorldState, BaroApiResponse } from "../services/baroApiService";
import {
    fetchCurrent,
    upsertCurrent,
    claimDepartureNotification,
    releaseDepartureNotification,
} from "../services/currentService";
import { sendBaroDepartureNotification } from "../services/notificationService";
import { clearAllVotes } from "../services/voteService";

const POLL_MAX_ATTEMPTS = 6;
const POLL_DELAY_MS = 30_000; // 30 seconds between attempts

// Past this, "Baro has departed" is old news: a departure that was missed
// entirely is still cleaned up, but nobody is notified about it.
const MAX_NOTIFICATION_DELAY_MS = 6 * 60 * 60 * 1000;

// Baro always arrives on Friday at 13:00 UTC and departs 48 hours later
const BARO_ARRIVAL_HOUR_UTC = 13;
const BARO_VISIT_DURATION_HOURS = 48;

/**
 * Computes fallback next-cycle dates based on the known biweekly Friday schedule.
 * From a Sunday departure, the immediately upcoming Friday (~5 days away) is too
 * soon — Baro arrives on the *second* next Friday (~12 days away).
 * Activation time is Friday 13:00 UTC; expiry is 48 hours later (Sunday 13:00 UTC).
 */
function computeFallbackBaroCycle(): { activation: string; expiry: string; location: string } {
    const now = new Date();

    // Days until the next Friday (never 0 — if today is Friday, advance a full week)
    const dayOfWeek = now.getUTCDay(); // 0 = Sun … 6 = Sat
    const daysUntilNextFriday = ((5 - dayOfWeek + 7) % 7) || 7;

    // Skip that immediate Friday and land on the one after it (+7 days)
    const activation = new Date(now);
    activation.setUTCDate(now.getUTCDate() + daysUntilNextFriday + 7);
    activation.setUTCHours(BARO_ARRIVAL_HOUR_UTC, 0, 0, 0);

    const expiry = new Date(activation);
    expiry.setUTCHours(expiry.getUTCHours() + BARO_VISIT_DURATION_HOURS);

    console.warn(
        `[Baro Departure] Using schedule-based fallback — ` +
        `next arrival: ${activation.toISOString()}, expiry: ${expiry.toISOString()}`
    );

    return { activation: activation.toISOString(), expiry: expiry.toISOString(), location: "" };
}

/**
 * Polls the Baro API until it returns a new expiry date that is in the future,
 * indicating the API has been updated with the next visit cycle.
 */
async function pollForNextBaroCycle(): Promise<BaroApiResponse> {
    for (let attempt = 1; attempt <= POLL_MAX_ATTEMPTS; attempt++) {
        const data = await fetchBaroData();

        if (new Date(data.expiry) > new Date()) {
            if (attempt > 1) {
                console.log(`[Baro Departure] Received new cycle data on attempt ${attempt}.`);
            }
            return data;
        }

        if (attempt < POLL_MAX_ATTEMPTS) {
            console.warn(
                `[Baro Departure] API still returning expired expiry ` +
                `(attempt ${attempt}/${POLL_MAX_ATTEMPTS}). ` +
                `Retrying in ${POLL_DELAY_MS / 1000}s...`
            );
            await new Promise((resolve) => setTimeout(resolve, POLL_DELAY_MS));
        }
    }

    console.warn(`[Baro Departure] API still returning old expiry after ${POLL_MAX_ATTEMPTS} attempts — falling back to world state.`);
    try {
        const worldStateData = await fetchFromWorldState();
        if (new Date(worldStateData.expiry) > new Date()) {
            console.log("[Baro Departure] World state fallback returned a valid future expiry.");
            return worldStateData;
        }
        console.warn("[Baro Departure] World state also returned an expired/stale expiry — proceeding with last poll response.");
    } catch (wsError) {
        console.error("[Baro Departure] World state fallback failed:", wsError);
    }
    return fetchBaroData();
}

/**
 * Sends the departure notification unless this visit already had one.
 * If the send fails, the claim is released so the next run can try again.
 */
async function notifyDepartureOnce(expiry: string): Promise<boolean> {
    if (Date.now() - new Date(expiry).getTime() > MAX_NOTIFICATION_DELAY_MS) {
        console.warn(`[Baro Departure] Baro left at ${expiry}, too long ago to notify anyone.`);
        return false;
    }

    if (!(await claimDepartureNotification(expiry))) {
        console.log("[Baro Departure] Departure notification already sent for this visit — skipping");
        return false;
    }

    try {
        await sendBaroDepartureNotification();
    } catch (sendError) {
        await releaseDepartureNotification(expiry);
        throw sendError;
    }
    return true;
}

export async function baroDepartureJob() {
    console.log("[Baro Departure] Checking if Baro just left...");

    // Check the stored expiry — if it hasn't passed, Baro is still here
    const current = await fetchCurrent();
    const expiryPassed = new Date(current.expiry) < new Date();

    if (!expiryPassed) {
        console.log("[Baro Departure] Baro's expiry has not passed yet — he has not departed.");
        return { updated: false, notificationSent: false, reason: "not-departed-yet" };
    }

    console.log("[Baro Departure] Baro has departed. Clearing votes and notifying users...");

    // Neither of these needs next-cycle API data, so do them first. A failed
    // clear must not cost users the notification; the next run clears again.
    try {
        await clearAllVotes();
    } catch (voteError) {
        console.error("[Baro Departure] Failed to clear votes:", voteError);
    }
    const notificationSent = await notifyDepartureOnce(current.expiry);

    console.log("[Baro Departure] Polling API for next cycle data...");

    // Poll the API until it publishes the next visit's activation/expiry.
    // This is best-effort: a failure here does not undo the notification already sent.
    try {
        const newBaroData = await pollForNextBaroCycle();

        // Update the DB with the new cycle info (Baro is now inactive)
        await upsertCurrent(false, newBaroData.activation, newBaroData.expiry, newBaroData.location);
        console.log(`[Baro Departure] DB updated — next arrival: ${newBaroData.activation}`);
    } catch (apiError) {
        console.error("[Baro Departure] Failed to fetch next cycle data from all APIs — using schedule-based fallback:", apiError);
        computeFallbackBaroCycle(); // log estimated next cycle but do not persist uncertain data
        return { updated: false, notificationSent, fallback: true };
    }

    return { updated: true, notificationSent };
}
