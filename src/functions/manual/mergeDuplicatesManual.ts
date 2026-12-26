/**
 * Manual trigger: runs the one-off duplicate item merge
 * (src/scripts/mergeDuplicateItems.ts) for when it can't be run from a computer.
 *
 *   POST /mergeDuplicatesManual               shows every change, saves nothing
 *   POST /mergeDuplicatesManual?apply=true    stores a backup, then saves
 *
 * The backup goes to the `mergeBackups` collection. It contains push tokens, so
 * it is never returned.
 *
 * TEMPORARY: remove this endpoint and the mergeBackups collection once the merge
 * has been applied and checked. Admin only.
 */
import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { connectToDatabase, db } from "../../db/database.service";
import { collectBackup, run } from "../../scripts/mergeDuplicateItems";
import { requireAdminAuth } from "../../utils/auth";

export async function mergeDuplicatesManualHttp(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
    const denied = requireAdminAuth(request, context, "duplicate merge");
    if (denied) return denied;

    const apply = request.query.get("apply") === "true";
    context.log(`[Manual] Duplicate merge triggered (${apply ? "apply" : "preview"})`);

    try {
        await connectToDatabase();

        // Must succeed first: without a backup nothing is changed.
        if (apply) {
            await db.collection("mergeBackups").insertOne({ createdAt: new Date(), ...(await collectBackup(db)) });
        }

        const report: string[] = [];
        const failed = await run(db.client, apply, (line) => {
            report.push(...line.split("\n").filter(Boolean));
        });

        return {
            status: 200,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode: apply ? "APPLIED" : "PREVIEW, nothing saved", skipped: failed, report }, null, 2),
        };
    } catch (error) {
        context.error("[Manual] Duplicate merge failed:", error);
        const details = error instanceof Error ? error.message : "Unknown error";
        return {
            status: 500,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ error: "Duplicate merge failed", details }),
        };
    }
}

app.http("mergeDuplicatesManual", {
    methods: ["POST"],
    authLevel: "anonymous",
    handler: mergeDuplicatesManualHttp,
});
