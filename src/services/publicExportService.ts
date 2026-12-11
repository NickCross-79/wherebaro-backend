/**
 * Looks items up in Digital Extremes' official Public Export.
 *
 * @wfcd/items is built from the Public Export, but it lags the game by days. The
 * items Baro brings for the first time are exactly the ones most likely to be
 * missing from it on arrival day, which used to leave them out of the stored
 * inventory entirely: no NEW ribbon, no wishlist, no reviews. The Public Export
 * has them as soon as they are live, so it is the fallback when @wfcd/items
 * does not know an item.
 *
 * The export is a two-step, hash-versioned system:
 *   1. index    — a tiny LZMA-compressed text list of manifest filenames, each
 *                 ending in `!<hash>`. Fetched from origin.warframe.com.
 *   2. manifest — a JSON file fetched by its hashed filename from
 *                 content.warframe.com. Immutable per hash, so cached by it.
 *
 * Everything here is best-effort: any failure returns null and the caller falls
 * back to what it would have done anyway. Manifests are only downloaded when an
 * item is unknown, and only until it is found.
 */
import { decompress } from "lzma";
import { normalizeItemType } from "../utils/wfcdItems";

const INDEX_URL = "https://origin.warframe.com/PublicExport/index_en.txt.lzma";
const MANIFEST_BASE = "https://content.warframe.com/PublicExport/Manifest/";
const IMAGE_BASE = "https://content.warframe.com/PublicExport";
const REQUEST_TIMEOUT_MS = 30_000;
const INDEX_TTL_MS = 10 * 60 * 1000;
const USER_AGENT = "WhenBaro/1.1";

/**
 * Item-bearing manifests, in the order they are searched. Most Baro items that
 * @wfcd/items misses are decorations and other resources, so those go first.
 */
const ITEM_MANIFESTS = [
    "ExportResources",
    "ExportCustoms",
    "ExportFlavour",
    "ExportUpgrades",
    "ExportWeapons",
    "ExportGear",
    "ExportWarframes",
    "ExportSentinels",
    "ExportRelicArcane",
    "ExportKeys",
    "ExportFusionBundles",
    "ExportDrones",
] as const;

export interface PublicExportItem {
    uniqueName: string;
    name: string;
    description?: string;
    /** Which manifest the item came from, e.g. "ExportResources". */
    manifest: string;
    /** Absolute URL of the item's icon, or "" if the export has none. */
    imageUrl: string;
}

interface ExportRow {
    uniqueName?: string;
    name?: string;
    description?: string;
    textureLocation?: string;
}

// ─── Caches ──────────────────────────────────────────────────────────────────

let indexCache: { fetchedAt: number; files: Map<string, string> } | null = null;
/** Parsed manifests keyed by their hashed filename (immutable per hash). */
const manifestCache = new Map<string, ExportRow[]>();
let textureCache: { file: string; map: Map<string, string> } | null = null;

/** Clears every cache. For tests. */
export function resetPublicExportCache(): void {
    indexCache = null;
    manifestCache.clear();
    textureCache = null;
}

// ─── Fetching ────────────────────────────────────────────────────────────────

async function fetchBytes(url: string): Promise<Buffer> {
    const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Public Export request failed (${response.status}) for ${url}`);
    }
    return Buffer.from(await response.arrayBuffer());
}

function decompressIndex(bytes: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
        decompress(bytes, (result, error) => {
            if (error || result === null) return reject(error ?? new Error("Empty Public Export index"));
            resolve(typeof result === "string" ? result : Buffer.from(result).toString("utf8"));
        });
    });
}

/**
 * Parses the index into a map of manifest id → hashed filename, e.g.
 * "ExportResources" → "ExportResources_en.json!<hash>".
 */
export function parseIndex(text: string): Map<string, string> {
    const files = new Map<string, string>();
    for (const rawLine of text.split("\n")) {
        const line = rawLine.trim();
        if (!line || !line.includes("!")) continue;
        const filename = line.split("!")[0];
        const id = filename.replace(/(_en)?\.json$/, "");
        files.set(id, line);
    }
    return files;
}

async function getIndex(): Promise<Map<string, string>> {
    if (indexCache && Date.now() - indexCache.fetchedAt < INDEX_TTL_MS) {
        return indexCache.files;
    }
    const files = parseIndex(await decompressIndex(await fetchBytes(INDEX_URL)));
    indexCache = { fetchedAt: Date.now(), files };
    return files;
}

/**
 * Parses a manifest. DE's JSON can contain raw control characters inside
 * strings, which JSON.parse rejects; outside strings they are only whitespace,
 * so turning them into spaces makes the document valid without changing it.
 */
export function parseManifest(text: string): Record<string, unknown> {
    // eslint-disable-next-line no-control-regex
    return JSON.parse(text.replace(/[\u0000-\u001F]/g, " "));
}

async function getManifestRows(id: string): Promise<ExportRow[]> {
    const index = await getIndex();
    const file = index.get(id);
    if (!file) return [];

    const cached = manifestCache.get(file);
    if (cached) return cached;

    const parsed = parseManifest((await fetchBytes(MANIFEST_BASE + file)).toString("utf8"));
    const rows = Array.isArray(parsed[id]) ? (parsed[id] as ExportRow[]) : [];
    manifestCache.set(file, rows);
    return rows;
}

/** uniqueName → textureLocation, from ExportManifest. */
async function getTextureMap(): Promise<Map<string, string>> {
    const index = await getIndex();
    const file = index.get("ExportManifest");
    if (!file) return new Map();
    if (textureCache?.file === file) return textureCache.map;

    const parsed = parseManifest((await fetchBytes(MANIFEST_BASE + file)).toString("utf8"));
    const rows = Array.isArray(parsed.Manifest) ? (parsed.Manifest as ExportRow[]) : [];
    const map = new Map<string, string>();
    for (const row of rows) {
        if (row.uniqueName && row.textureLocation) map.set(row.uniqueName, row.textureLocation);
    }
    textureCache = { file, map };
    return map;
}

export function buildImageUrl(textureLocation?: string): string {
    if (!textureLocation) return "";
    return `${IMAGE_BASE}${textureLocation.startsWith("/") ? "" : "/"}${textureLocation}`;
}

// ─── Lookup ──────────────────────────────────────────────────────────────────

/**
 * Finds an item in the Public Export by its uniqueName. Accepts the Baro API
 * form ("/Lotus/StoreItems/Types/...") or the export form ("/Lotus/Types/...").
 * Returns null if the item is not in the export or the export can't be read.
 */
export async function lookupPublicExportItem(uniqueName: string): Promise<PublicExportItem | null> {
    const target = normalizeItemType(uniqueName);

    try {
        for (const manifest of ITEM_MANIFESTS) {
            const row = (await getManifestRows(manifest)).find((r) => r.uniqueName === target);
            if (!row || !row.name) continue;

            let textureLocation = row.textureLocation;
            if (!textureLocation) {
                try {
                    textureLocation = (await getTextureMap()).get(target);
                } catch (error) {
                    console.warn(`[Public Export] Could not load icons for "${row.name}":`, error);
                }
            }

            return {
                uniqueName: target,
                name: row.name,
                description: row.description,
                manifest,
                imageUrl: buildImageUrl(textureLocation),
            };
        }
        return null;
    } catch (error) {
        console.warn(`[Public Export] Lookup failed for ${uniqueName}:`, error);
        return null;
    }
}

// ─── Type labels ─────────────────────────────────────────────────────────────

/**
 * Maps an item to the type labels already used in the database (which come from
 * the wiki), so a Public Export item sorts and filters with its peers. Falls
 * back to the manifest when the path says nothing more specific.
 */
export function typeForItem(uniqueName: string, manifest?: string): string {
    const path = uniqueName.toLowerCase();
    if (path.includes("/shipdecos/")) return "Decoration";
    if (path.includes("/avatarimages/")) return "Glyph";
    if (path.includes("/boosters/")) return "Booster";
    if (path.includes("/cosmeticenhancers/")) return "Arcane";
    if (path.includes("/upgrades/mods/")) return "Mod";
    if (path.includes("/somachord") || path.includes("/songs/")) return "Somachord";

    switch (manifest) {
        case "ExportWeapons": return "Weapon";
        case "ExportCustoms": return "Cosmetic";
        case "ExportUpgrades": return "Mod";
        case "ExportFlavour": return "Cosmetic";
        case "ExportGear": return "Consumable";
        case "ExportRelicArcane": return "Void Relic";
        case "ExportWarframes": return "Warframe";
        case "ExportSentinels": return "Companion";
        case "ExportResources": return "Resource";
        default: return "Unknown";
    }
}
