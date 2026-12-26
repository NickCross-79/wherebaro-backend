/**
 * One-off cleanup: merges item records that were stored twice, and corrects the
 * uniqueNames that caused it.
 *
 *   npm run merge-duplicates              shows every change, saves nothing
 *   npm run merge-duplicates -- --apply   writes a backup file, then saves
 *
 * Reads MONGODB_URI from the environment or .env. Safe to run again: records
 * that are already merged or corrected are skipped.
 *
 * Deploy the backend before applying. wishlistService has to know about
 * `mergedIds` for phones still holding a removed record's id.
 */
import * as dns from "dns";
import * as dotenv from "dotenv";
import { writeFileSync } from "fs";
import { BSON, ClientSession, Db, MongoClient, ObjectId } from "mongodb";

// ─── What to change ──────────────────────────────────────────────────────────

export interface Merge {
    label: string;
    /** The record that stays, and the name it has today. */
    keep: { id: string; name: string };
    /** The record that is merged into it and deleted, and its name today. */
    remove: { id: string; name: string };
    /**
     * Fields to correct on the record that stays. The name must be the wiki's:
     * the weekly sync matches on it and would otherwise insert a new duplicate.
     */
    set: { name?: string; uniqueName?: string };
}

export interface UniqueNameFix {
    id: string;
    name: string;
    from: string;
    to: string;
}

export const MERGES: Merge[] = [
    {
        label: "Sands of Inaros",
        keep: { id: "69b24a9c4c981c61a14c0d2c", name: "Sands of Inaros Blueprint" },
        remove: { id: "6ad22049ace35d53b4604cc8", name: "Blueprint" },
        // Was the quest's own path, which is not what Baro's inventory lists.
        set: { uniqueName: "/Lotus/Types/Keys/MummyQuestKeyBlueprint" },
    },
    {
        label: "Prisma Latron Shoulder Plate",
        keep: { id: "69b24a9c4c981c61a14c0c70", name: "Left Prisma Latron Shoulder Plate" },
        remove: { id: "6a518b46d0f95ad85abc0e83", name: "Prisma Latron Shoulder Plate (Left)" },
        set: { name: "Prisma Latron Shoulder Plate (Left)" },
    },
    {
        label: "Xenoflora Pedestal",
        keep: { id: "6b1c2b12d577625348232feb", name: "Xenoflora Pedestal Decoration" },
        remove: { id: "6b1c42185dc8e2cb13c8993d", name: "Liset Prop Baro Ki Teer Xenoflora Pedestal" },
        set: { uniqueName: "/Lotus/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal" },
    },
];

export const UNIQUE_NAME_FIXES: UniqueNameFix[] = [
    {
        id: "69b24a9c4c981c61a14c0c88",
        name: "Masker's Theodolite Crewsuit Leggings",
        from: "/Lotus/Upgrades/Skins/Operator/Leggings/LeggingstNovaEngineer",
        to: "/Lotus/Upgrades/Skins/Operator/Leggings/LeggingsNovaEngineer",
    },
];

// ─── Merge ───────────────────────────────────────────────────────────────────

const union = <T>(a: T[] | null | undefined, b: T[] | null | undefined): T[] =>
    [...new Set([...(a ?? []), ...(b ?? [])])];

/**
 * Merges one pair and returns a description of each change.
 * Throws, changing nothing, when the records are not the ones expected.
 */
export async function mergePair(db: Db, merge: Merge, apply: boolean, session?: ClientSession): Promise<string[]> {
    const opts = { session };
    const items = db.collection("items");
    const keepId = new ObjectId(merge.keep.id);
    const removeId = new ObjectId(merge.remove.id);

    const keep: any = await items.findOne({ _id: keepId }, opts);
    const remove: any = await items.findOne({ _id: removeId }, opts);

    if (!keep) throw new Error(`"${merge.keep.name}" (${merge.keep.id}) was not found`);
    if (!remove) {
        const done = (keep.mergedIds ?? []).some((id: any) => String(id) === merge.remove.id);
        if (done) return [];
        throw new Error(`"${merge.remove.name}" (${merge.remove.id}) was not found`);
    }
    if (keep.name !== merge.keep.name) throw new Error(`expected "${merge.keep.name}", found "${keep.name}"`);
    if (remove.name !== merge.remove.name) throw new Error(`expected "${merge.remove.name}", found "${remove.name}"`);

    // Likes, votes and reviews allow one per person per item. Where someone did
    // both, the one on the record that stays wins.
    const split = async (collection: string) => {
        const mine = await db.collection(collection).find({ item_oid: keepId }, opts).toArray();
        const theirs = await db.collection(collection).find({ item_oid: removeId }, opts).toArray();
        const uids = new Set(mine.map((doc) => doc.uid));
        return {
            move: theirs.filter((doc) => !uids.has(doc.uid)).map((doc) => doc._id),
            drop: theirs.filter((doc) => uids.has(doc.uid)).map((doc) => doc._id),
        };
    };
    const likes = await split("likes");
    const votes = await split("votes");
    const reviews = await split("reviews");
    // Unlike a like, a review is something the person wrote. Don't pick one for them.
    if (reviews.drop.length > 0) {
        throw new Error(`${reviews.drop.length} person(s) reviewed both records; settle those by hand first`);
    }

    const dropped = new Set([...likes.drop, ...votes.drop].map(String));
    const mergeIds = (field: string) => union<string>(keep[field], remove[field]).filter((id) => !dropped.has(String(id)));

    const keepTokens: string[] = keep.wishlistPushTokens ?? [];
    const removeTokens: string[] = remove.wishlistPushTokens ?? [];
    const tokens = union(keepTokens, removeTokens);
    // Devices on both records were counted twice.
    const onBoth = new Set(keepTokens).size + new Set(removeTokens).size - tokens.length;
    const wishlistCount = Math.max(0, (keep.wishlistCount ?? 0) + (remove.wishlistCount ?? 0) - onBoth);
    const offeringDates = union<string>(keep.offeringDates, remove.offeringDates).sort();

    const fields: any = {
        ...merge.set,
        offeringDates,
        wishlistPushTokens: tokens,
        wishlistCount,
        likes: mergeIds("likes"),
        reviews: mergeIds("reviews"),
        buy: mergeIds("buy"),
        skip: mergeIds("skip"),
        mergedIds: [...(keep.mergedIds ?? []), removeId, ...(remove.mergedIds ?? [])],
    };

    // `current.inventory` holds the ids of what Baro is selling now.
    const current: any = await db.collection("current").findOne({}, opts);
    const inventory: any[] = current?.inventory ?? [];
    const inStock = inventory.some((id) => String(id) === merge.remove.id);

    const changes = [
        `keep    "${keep.name}" (${merge.keep.id})`,
        `delete  "${remove.name}" (${merge.remove.id})`,
        ...Object.entries(merge.set).map(([field, value]) => `${field}: "${keep[field] ?? ""}" -> "${value}"`),
        `offering dates: ${(keep.offeringDates ?? []).length} -> ${offeringDates.length}`,
        `devices to alert: ${keepTokens.length} -> ${tokens.length}`,
        `wishlist count: ${keep.wishlistCount ?? 0} -> ${wishlistCount} (${onBoth} device(s) were on both)`,
        ...Object.entries({ likes, votes, reviews }).map(
            ([kind, { move, drop }]) => `${kind}: ${move.length} moved, ${drop.length} dropped as repeats`
        ),
        `current inventory: ${inStock ? "points at the deleted record, will be repointed" : "no change"}`,
    ];
    if (!apply) return changes;

    for (const [collection, { move, drop }] of Object.entries({ likes, votes, reviews })) {
        // Repeats go first: (item_oid, uid) is a unique index.
        if (drop.length > 0) await db.collection(collection).deleteMany({ _id: { $in: drop } }, opts);
        if (move.length > 0) {
            await db.collection(collection).updateMany({ _id: { $in: move } }, { $set: { item_oid: keepId } }, opts);
        }
    }
    if (inStock) {
        const repointed = union(
            inventory.map((id) => (String(id) === merge.remove.id ? merge.keep.id : String(id))),
            []
        ).map((id) => new ObjectId(id));
        await db.collection("current").updateOne({ _id: current._id }, { $set: { inventory: repointed } }, opts);
    }
    await items.updateOne({ _id: keepId }, { $set: fields }, opts);
    await items.deleteOne({ _id: removeId }, opts);
    return changes;
}

/** Corrects one uniqueName and returns a description of the change. */
export async function fixUniqueName(db: Db, fix: UniqueNameFix, apply: boolean, session?: ClientSession): Promise<string[]> {
    const items = db.collection("items");
    const item: any = await items.findOne({ _id: new ObjectId(fix.id) }, { session });
    if (!item) throw new Error(`"${fix.name}" (${fix.id}) was not found`);
    if (item.uniqueName === fix.to) return [];
    if (item.uniqueName !== fix.from) throw new Error(`expected uniqueName "${fix.from}", found "${item.uniqueName}"`);

    if (apply) await items.updateOne({ _id: item._id }, { $set: { uniqueName: fix.to } }, { session });
    return [`uniqueName: "${fix.from}" -> "${fix.to}"`];
}

/** Everything the merges can touch, so it can be put back by hand. */
export async function collectBackup(db: Db): Promise<Record<string, any[]>> {
    const ids = [
        ...MERGES.flatMap(({ keep, remove }) => [keep.id, remove.id]),
        ...UNIQUE_NAME_FIXES.map(({ id }) => id),
    ].map((id) => new ObjectId(id));

    const backup: Record<string, any[]> = {
        items: await db.collection("items").find({ _id: { $in: ids } }).toArray(),
        current: await db.collection("current").find({}).toArray(),
    };
    for (const collection of ["likes", "votes", "reviews"]) {
        backup[collection] = await db.collection(collection).find({ item_oid: { $in: ids } }).toArray();
    }
    return backup;
}

/**
 * Runs every merge and correction. Each is its own transaction, so one that
 * fails leaves its records untouched and does not stop the others.
 * @param log receives the report, one line at a time
 * @returns the number that failed
 */
export async function run(
    client: MongoClient,
    apply: boolean,
    log: (line: string) => void = console.log
): Promise<number> {
    const db = client.db("wherebaro");
    const steps = [
        ...MERGES.map((merge) => ({
            label: merge.label,
            execute: (session?: ClientSession) => mergePair(db, merge, apply, session),
        })),
        ...UNIQUE_NAME_FIXES.map((fix) => ({
            label: fix.name,
            execute: (session?: ClientSession) => fixUniqueName(db, fix, apply, session),
        })),
    ];

    let failed = 0;
    for (const { label, execute } of steps) {
        log(`\n${label}`);
        try {
            const changes = apply
                ? await client.withSession((session) => session.withTransaction(() => execute(session)))
                : await execute();
            for (const change of changes.length > 0 ? changes : ["already done, nothing to change"]) {
                log(`  ${change}`);
            }
        } catch (error) {
            failed++;
            log(`  SKIPPED, nothing changed: ${error instanceof Error ? error.message : error}`);
        }
    }
    return failed;
}

// ─── Command line ────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const unknown = args.filter((arg) => arg !== "--apply");
    if (unknown.length > 0) throw new Error(`Unknown option: ${unknown.join(" ")}`);
    const apply = args.includes("--apply");

    dotenv.config({ quiet: true });
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set");

    // Connects directly instead of through connectToDatabase, which creates
    // indexes: a preview must not write anything. Same DNS servers as there.
    dns.setServers(["8.8.8.8", "8.8.4.4", "1.1.1.1"]);
    const client = new MongoClient(process.env.MONGODB_URI);
    try {
        await client.connect();
        console.log(apply ? "APPLYING changes" : "PREVIEW: nothing will be saved");

        if (apply) {
            const file = `merge-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
            const backup = await collectBackup(client.db("wherebaro"));
            writeFileSync(file, BSON.EJSON.stringify(backup, undefined, 2, { relaxed: false }), { mode: 0o600 });
            console.log(`Backup saved to ${file}. It contains push tokens: keep it private, delete it when done.`);
        }

        const failed = await run(client, apply);
        console.log(apply ? "\nDone." : "\nNothing was saved. Run again with -- --apply to save.");
        if (failed > 0) process.exitCode = 1;
    } finally {
        await client.close();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}
