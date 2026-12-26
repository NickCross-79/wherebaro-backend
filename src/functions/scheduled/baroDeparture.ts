/**
 * Scheduled: Baro Departure — Sunday 13:00:10, 14:00:10 and 15:00:10 UTC
 *
 * Baro leaves at 9 AM US Eastern: 13:00 UTC in summer, 14:00 UTC in winter.
 * Timers here run on UTC, so one fixed run misses him for half the year. Runs
 * before he leaves do nothing, and the later ones retry anything that failed.
 *
 * Checks if Baro just departed, updates the DB, and sends
 * a departure notification if he was here this weekend.
 */
import { app, InvocationContext, Timer } from "@azure/functions";
import { baroDepartureJob } from "../../jobs/baroDeparture.job";

export async function baroDeparture(myTimer: Timer, context: InvocationContext): Promise<void> {
    context.log(`Baro departure check started at ${new Date().toISOString()}`);

    try {
        const result = await baroDepartureJob();
        context.log("Baro departure result:", result);
    } catch (error) {
        context.error(`Baro departure check failed: ${error}`);
    }
}

app.timer("baroDeparture", {
    schedule: "10 0 13-15 * * Sun",
    handler: baroDeparture,
});
