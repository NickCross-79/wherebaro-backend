/**
 * Type checks for values that arrive in public request bodies.
 *
 * A body is parsed JSON, so any field can be an object. Checking only that it is
 * present let `{"uid": {"$ne": null}}` through, and MongoDB reads that as a
 * query operator: "any uid but null", i.e. someone else's review, like or push
 * token. Every value from a body must pass one of these before it is used in a
 * query or an update.
 */

/** True for a string with at least one character. */
export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

/** True for a string holding a MongoDB ObjectId (24 hex characters). */
export function isObjectIdString(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);
}

/**
 * True when an optional field was left out (missing, null or empty) or is a
 * string. The app sends `pushToken: null` when wishlist alerts are off.
 */
export function isOptionalString(value: unknown): value is string | null | undefined {
    return value === undefined || value === null || typeof value === "string";
}
