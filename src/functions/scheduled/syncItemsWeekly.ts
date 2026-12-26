/**
 * Scheduled: Weekly Item Sync — Saturday 16:00 UTC (noon EDT, 11 AM EST)
 *
 * Scrapes the Warframe wiki and syncs item data into the database. Saturday is
 * during Baro's visit, so new items get their wiki image while he is still here.
 */
import { app, InvocationContext, Timer } from "@azure/functions";
import { syncItemsJob } from "../../jobs/syncItems.job";

export async function syncItemsWeekly(myTimer: Timer, context: InvocationContext): Promise<void> {
    context.log(`Weekly sync items job started at ${new Date().toISOString()}`);

    try {
        const result = await syncItemsJob();
        context.log(`Weekly sync items result: ${JSON.stringify(result)}`);
    } catch (error) {
        context.error(`Weekly sync items failed: ${error}`);
    }
}

app.timer("syncItemsWeekly", {
    schedule: "0 0 16 * * Sat",
    handler: syncItemsWeekly,
});
