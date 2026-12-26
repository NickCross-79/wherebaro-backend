/**
 * Centralized @wfcd/items utility.
 * All lookups, matching, and name resolution against the wfcd dataset
 * flow through this module, sharing a single lazily-loaded cache.
 */
import Items from "@wfcd/items";
import { MANUAL_UNIQUE_NAME_MAP } from "./itemMappings";

// ─── WfcdItem Interface ──────────────────────────────────────────────────────

export interface WfcdItem {
    name: string;
    uniqueName: string;
    imageName?: string;
    type?: string;
    category?: string;
    description?: string;
    levelStats?: any[]; // Used for mods, can be typed more strictly if needed
}

// ─── Shared Cache ────────────────────────────────────────────────────────────

let wfcdItemsCache: WfcdItem[] | null = null;

/** Returns the lazily-loaded @wfcd/items dataset. */
export function getWfcdItems(): WfcdItem[] {
    if (!wfcdItemsCache) {
        wfcdItemsCache = new Items() as unknown as WfcdItem[];
    }
    return wfcdItemsCache;
}

// ─── Key Extraction ──────────────────────────────────────────────────────────

/**
 * Extracts a comparable key from a uniqueName by stripping the leading
 * "/Lotus/StoreItems/" prefix (for API paths) or "/Lotus/" prefix (for DB paths).
 * This allows API paths and DB paths to be matched against each other.
 *
 * e.g. "/Lotus/StoreItems/Upgrades/Mods/Shotgun/Expert/WeaponClipMaxModExpert"
 *       → "Upgrades/Mods/Shotgun/Expert/WeaponClipMaxModExpert"
 * e.g. "/Lotus/Upgrades/Mods/Shotgun/Expert/WeaponClipMaxModExpert"
 *       → "Upgrades/Mods/Shotgun/Expert/WeaponClipMaxModExpert"
 * e.g. "/Lotus/StoreItems/Types/StoreItems/AvatarImages/AvatarImageDrippy"
 *       → "Types/StoreItems/AvatarImages/AvatarImageDrippy"
 * e.g. "/Lotus/Types/StoreItems/AvatarImages/AvatarImageDrippy"
 *       → "Types/StoreItems/AvatarImages/AvatarImageDrippy"
 */
export function getUniqueNameKey(uniqueName: string): string {
    const storeItemsPrefix = "/Lotus/StoreItems/";
    const idx = uniqueName.indexOf(storeItemsPrefix);
    if (idx !== -1) return uniqueName.slice(idx + storeItemsPrefix.length);
    const lotusPrefix = "/Lotus/";
    const idx2 = uniqueName.indexOf(lotusPrefix);
    if (idx2 !== -1) return uniqueName.slice(idx2 + lotusPrefix.length);
    return uniqueName;
}

/**
 * Looks up a Warframe item by comparing uniqueName keys using the @wfcd/items library.
 */
export function lookupWfcdItem(uniqueName: string): WfcdItem | null {
    const key = getUniqueNameKey(uniqueName);
    return (
        getWfcdItems().find(
            (item) => getUniqueNameKey(item.uniqueName) === key
        ) ?? null
    );
}

// ─── Name Uniqueness ─────────────────────────────────────────────────────────

let wfcdItemsByName: Map<string, WfcdItem[]> | null = null;

function wfcdItemsNamed(name: string): WfcdItem[] {
    if (!wfcdItemsByName) {
        wfcdItemsByName = new Map();
        for (const item of getWfcdItems()) {
            if (!item.name) continue;
            const key = item.name.toLowerCase();
            wfcdItemsByName.set(key, [...(wfcdItemsByName.get(key) ?? []), item]);
        }
    }
    return wfcdItemsByName.get(name.toLowerCase()) ?? [];
}

/** Whether several items share this name, e.g. "Blueprint". */
export function isSharedWfcdName(name: string): boolean {
    return wfcdItemsNamed(name).length > 1;
}

/** The uniqueName of the only item with this name, or null if none or several. */
export function uniqueNameForWfcdName(name: string): string | null {
    const matches = wfcdItemsNamed(name);
    return matches.length === 1 ? matches[0].uniqueName : null;
}

// ─── Name Resolution (World State) ──────────────────────────────────────────

let nameByUniqueName: Map<string, string> | null = null;

/**
 * Strips the `/StoreItems` segment from a raw world state ItemType path
 * so it matches the @wfcd/items uniqueName format.
 * e.g. "/Lotus/StoreItems/Upgrades/Mods/..." → "/Lotus/Upgrades/Mods/..."
 */
export function normalizeItemType(itemType: string): string {
    return itemType.replace("/StoreItems", "");
}

/**
 * Resolves a raw ItemType to a human-readable name using @wfcd/items.
 * Falls back to the last path segment if no match is found.
 */
export function resolveItemName(itemType: string): string {
    if (!nameByUniqueName) {
        nameByUniqueName = new Map();
        for (const item of getWfcdItems()) {
            if (item.uniqueName && item.name) {
                nameByUniqueName.set(item.uniqueName.toLowerCase(), item.name);
            }
        }
    }

    const normalized = normalizeItemType(itemType).toLowerCase();
    return nameByUniqueName.get(normalized) || itemType.split("/").pop() || itemType;
}

// ─── Fuzzy Name Matching (Backfill) ─────────────────────────────────────────

/**
 * Normalize a name for fuzzy matching:
 * - Strip quantity prefixes like "5 x " or "10 x "
 * - Strip parenthetical suffixes like "(Operator)"
 * - Strip "Blueprint" suffix
 * - Strip "Left " / "Right " prefixes
 * - Replace "Relic" suffix with "Intact" (wfcd stores relics as "Axi A5 Intact")
 * - Lowercase
 */
export function normalizeName(name: string): string {
    let n = name.trim();
    n = n.replace(/^\d+\s*x\s+/i, "");
    n = n.replace(/\s*\([^)]*\)\s*$/, "");
    n = n.replace(/\s+Blueprint$/i, "");
    n = n.replace(/^(Left|Right)\s+/i, "");
    n = n.replace(/\s+Relic$/i, " Intact");
    return n.toLowerCase().trim();
}

/**
 * Builds name lookup maps from the wfcd dataset for use with findWfcdMatch.
 */
export function buildWfcdNameMaps(): {
    wfcdByExactName: Map<string, WfcdItem>;
    wfcdByNormalized: Map<string, WfcdItem>;
    allWfcdItems: WfcdItem[];
} {
    const wfcdByExactName = new Map<string, WfcdItem>();
    const wfcdByNormalized = new Map<string, WfcdItem>();
    const allWfcdItems: WfcdItem[] = [];

    for (const item of getWfcdItems()) {
        if (item.name && item.uniqueName) {
            wfcdByExactName.set(item.name.toLowerCase(), item);
            wfcdByNormalized.set(normalizeName(item.name), item);
            allWfcdItems.push(item);
        }
    }

    return { wfcdByExactName, wfcdByNormalized, allWfcdItems };
}

/**
 * Attempt multiple matching strategies against the wfcd name map.
 * Returns the matched WfcdItem or null.
 */
export function findWfcdMatch(
    dbItemName: string,
    wfcdByExactName: Map<string, WfcdItem>,
    wfcdByNormalized: Map<string, WfcdItem>,
    allWfcdItems: WfcdItem[]
): WfcdItem | null {
    const lower = dbItemName.toLowerCase();

    // Strategy 1: Exact name match (case-insensitive)
    const exact = wfcdByExactName.get(lower);
    if (exact) return exact;

    // Strategy 2: Normalized name match
    const normalized = normalizeName(dbItemName);
    const normMatch = wfcdByNormalized.get(normalized);
    if (normMatch) return normMatch;

    // Strategy 3: Contains match — find wfcd item whose name is contained in DB name
    const containsMatch = allWfcdItems.find(
        (item) => lower.includes(item.name.toLowerCase()) && item.name.length > 3
    );
    if (containsMatch) return containsMatch;

    // Strategy 4: Manual mapping for items not in @wfcd/items
    const manualUniqueName = MANUAL_UNIQUE_NAME_MAP[lower];
    if (manualUniqueName) {
        return { name: dbItemName, uniqueName: manualUniqueName } as WfcdItem;
    }

    return null;
}
